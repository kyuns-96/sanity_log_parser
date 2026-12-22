use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use flate2::read::MultiGzDecoder;
use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::{Compression, GzBuilder};
use rayon::{ThreadPool, ThreadPoolBuilder};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::{Arc, Mutex};

struct PidPoolCache {
    pid: u32,
    map: Mutex<HashMap<usize, Arc<ThreadPool>>>,
}

static SHARED_POOLS: AtomicPtr<PidPoolCache> = AtomicPtr::new(std::ptr::null_mut());

/// Fork-safe per-PID cached Rayon thread pool.
/// After `fork()`, the child sees a different PID and swaps in a fresh `PidPoolCache` without
/// locking the parent's potentially held `Mutex` or dropping parent `ThreadPool` handles.
pub fn build_pool(num_threads: usize) -> Result<Arc<ThreadPool>, String> {
    let n = num_threads.max(1).min(64);
    let pid = std::process::id();
    let cache: &'static PidPoolCache = loop {
        let cur = SHARED_POOLS.load(Ordering::Acquire);
        if !cur.is_null() {
            // SAFETY: Pointers stored in SHARED_POOLS are leaked &'static PidPoolCache allocations
            // and `pid` is immutable after initialization.
            let cref = unsafe { &*cur };
            if cref.pid == pid {
                break cref;
            }
        }
        let fresh = Box::into_raw(Box::new(PidPoolCache {
            pid,
            map: Mutex::new(HashMap::new()),
        }));
        match SHARED_POOLS.compare_exchange(cur, fresh, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => {
                // Intentionally do NOT free `cur` when non-null (it belonged to a parent PID before fork;
                // dropping its ThreadPools in a forked child can deadlock/UB).
                break unsafe { &*fresh };
            }
            Err(_) => {
                // Lost race against another thread in the same process: free our empty allocation and retry.
                unsafe {
                    drop(Box::from_raw(fresh));
                }
            }
        }
    };
    if let Ok(guard) = cache.map.lock() {
        if let Some(pool) = guard.get(&n) {
            return Ok(Arc::clone(pool));
        }
    }
    let built = Arc::new(
        ThreadPoolBuilder::new()
            .num_threads(n)
            .build()
            .map_err(|e| format!("rayon thread pool error: {e}"))?,
    );
    if let Ok(mut guard) = cache.map.lock() {
        let entry = guard.entry(n).or_insert_with(|| Arc::clone(&built));
        return Ok(Arc::clone(entry));
    }
    Ok(built)
}

#[inline]
pub fn zlib_compress(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    if level > 9 {
        return Err(format!("Invalid zlib compression level {level} (expected 0..=9)."));
    }
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

#[inline]
pub fn gzip_compress_deterministic(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    if level > 9 {
        return Err(format!("Invalid gzip compression level {level} (expected 0..=9)."));
    }
    let mut enc: GzEncoder<Vec<u8>> = GzBuilder::new()
        .mtime(0)
        .write(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

#[inline]
pub fn zlib_decompress_bounded_strict(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut dec = flate2::Decompress::new(true);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(max_bytes));
    let mut tmp = [0u8; 65536];
    let mut in_pos = 0usize;
    loop {
        let before_in = dec.total_in();
        let before_out = dec.total_out();
        let status = dec
            .decompress(&comp[in_pos..], &mut tmp, flate2::FlushDecompress::None)
            .map_err(|e| format!("Corrupt zlib stream: {e}"))?;
        let consumed = (dec.total_in() - before_in) as usize;
        let produced = (dec.total_out() - before_out) as usize;
        in_pos += consumed;
        if produced > 0 {
            if out.len().saturating_add(produced) > max_bytes {
                return Err("Decompressed zlib stream exceeds size limit.".to_string());
            }
            out.extend_from_slice(&tmp[..produced]);
        }
        match status {
            flate2::Status::StreamEnd => {
                if in_pos != comp.len() {
                    return Err("Trailing bytes after zlib stream.".to_string());
                }
                return Ok(out);
            }
            flate2::Status::Ok => {
                if consumed == 0 && produced == 0 {
                    return Err("Truncated zlib stream.".to_string());
                }
            }
            flate2::Status::BufError => {
                if in_pos >= comp.len() && produced == 0 {
                    return Err("Truncated zlib stream.".to_string());
                }
            }
        }
    }
}

#[inline]
pub fn gzip_decompress_bounded_strict(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut cur = std::io::Cursor::new(comp);
    let mut dec = MultiGzDecoder::new(&mut cur);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(max_bytes));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("Corrupt gzip stream: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err("Decompressed gzip stream exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    let pos = cur.position() as usize;
    if pos != comp.len() {
        return Err("Trailing bytes after gzip stream.".to_string());
    }
    Ok(out)
}

#[inline]
pub fn xz_compress(data: &[u8], preset: u32, dict_size: u32) -> Result<Vec<u8>, String> {
    if preset > 9 {
        return Err(format!("Invalid XZ preset {preset} (expected 0..=9)."));
    }
    let mut opts = lzma_rust2::XzOptions::with_preset(preset);
    if dict_size > 0 {
        opts.lzma_options.dict_size = dict_size.clamp(4096, 64 * 1024 * 1024);
    }
    let mut enc = lzma_rust2::XzWriter::new(Vec::with_capacity(data.len() / 3 + 128), opts)
        .map_err(|e| format!("XZ encoder init failed: {e}"))?;
    enc.write_all(data)
        .map_err(|e| format!("XZ write failed: {e}"))?;
    enc.finish().map_err(|e| format!("XZ finish failed: {e}"))
}

#[inline]
pub fn xz_decompress_bounded(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if comp.is_empty() {
        return Err("Empty XZ stream.".to_string());
    }
    let cur = std::io::Cursor::new(comp);
    // Cap LZMA2 decoder dictionary memory at 256 MiB before allocating
    let mut dec = lzma_rust2::XzReader::new_mem_limit(cur, false, 256 * 1024);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(4)).min(max_bytes));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("Corrupt XZ stream: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err("Decompressed XZ stream exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    let pos = dec.into_inner().position() as usize;
    if pos != comp.len() {
        return Err("Trailing bytes after XZ stream.".to_string());
    }
    Ok(out)
}

pub fn maybe_gunzip_bytes(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if data.len() >= 2 && data[0] == 0x1F && data[1] == 0x8B {
        let mut dec = MultiGzDecoder::new(data);
        let mut out = Vec::with_capacity((data.len() * 3).min(max_bytes));
        let mut buf = [0u8; 65536];
        loop {
            let n = dec.read(&mut buf).map_err(|e| format!("gzip decode error: {e}"))?;
            if n == 0 {
                break;
            }
            if out.len() + n > max_bytes {
                return Err("Decompressed payload exceeds size limit.".to_string());
            }
            out.extend_from_slice(&buf[..n]);
        }
        Ok(out)
    } else {
        if data.len() > max_bytes {
            return Err("Input payload exceeds size limit.".to_string());
        }
        Ok(data.to_vec())
    }
}

pub fn read_file_bytes_maybe_gz(path: &Path) -> Result<Vec<u8>, String> {
    let is_gz = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().ends_with(".gz"))
        .unwrap_or(false);
    if !is_gz {
        return std::fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()));
    }
    // Prefer external C `pigz -dc` or `gzip -dc` for maximum multi-core throughput, fallback to flate2
    for bin in &["pigz", "gzip"] {
        if let Ok(mut child) = Command::new(bin)
            .arg("-dc")
            .arg(path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            let mut out = Vec::new();
            if let Some(mut stdout) = child.stdout.take() {
                if stdout.read_to_end(&mut out).is_ok() {
                    if let Ok(status) = child.wait() {
                        if status.success() {
                            return Ok(out);
                        }
                    }
                }
            }
            let _ = child.wait();
        }
    }
    let f = File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let mut dec = MultiGzDecoder::new(BufReader::with_capacity(1024 * 1024, f));
    let mut out = Vec::new();
    dec.read_to_end(&mut out)
        .map_err(|e| format!("gzip read failed for {}: {e}", path.display()))?;
    Ok(out)
}

#[inline]
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    Digest::update(&mut h, data);
    let d = h.finalize();
    let mut s = String::with_capacity(64);
    for b in d {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

#[inline]
pub fn trim_sep<'a>(mut s: &'a str, sep: &str) -> &'a str {
    if sep.is_empty() {
        return s;
    }
    while let Some(rest) = s.strip_prefix(sep) {
        s = rest;
    }
    while let Some(rest) = s.strip_suffix(sep) {
        s = rest;
    }
    s
}

#[inline]
pub fn pack_dafp_frame(magic: &[u8; 8], fmt_ver: u16, art_type: u16, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + body.len());
    out.extend_from_slice(magic);
    out.extend_from_slice(&fmt_ver.to_le_bytes());
    out.extend_from_slice(&art_type.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    out
}

#[inline]
pub fn inst_hash64(clean_inst: &[u8]) -> i64 {
    i64::from_le_bytes(blake2b_var::<8>(clean_inst))
}

#[inline]
pub fn should_cut_cdc_masked(
    key: &[u8],
    cur_bytes: usize,
    min_bytes: usize,
    target_bytes: usize,
    max_bytes: usize,
    mask_below_target: u64,
    mask_at_target: u64,
) -> bool {
    if cur_bytes >= max_bytes {
        return true;
    }
    if cur_bytes < min_bytes {
        return false;
    }
    let h = u64::from_le_bytes(blake2b_var::<8>(key));
    if cur_bytes < target_bytes {
        (h & mask_below_target) == 0
    } else {
        (h & mask_at_target) == 0
    }
}

#[inline]
pub fn should_cut_cdc_key(
    key: &[u8],
    cur_bytes: usize,
    min_bytes: usize,
    target_bytes: usize,
    max_bytes: usize,
) -> bool {
    should_cut_cdc_masked(key, cur_bytes, min_bytes, target_bytes, max_bytes, 0x3FF, 0xFF)
}

#[inline]
pub fn should_cut_cdc_item(
    key: &[u8],
    cur_items: usize,
    min_items: usize,
    target_items: usize,
    max_items: usize,
) -> bool {
    if cur_items >= max_items {
        return true;
    }
    if cur_items < min_items {
        return false;
    }
    let h = u64::from_le_bytes(blake2b_var::<8>(key));
    let span = target_items.saturating_sub(min_items).max(1) as u128;
    let denom = if cur_items < target_items { 4 * span } else { span };
    let thresh = ((u64::MAX as u128) / denom).min(u64::MAX as u128) as u64;
    h < thresh
}

#[inline]
pub fn quantize_coord_u16(val: f64, lo: f64, hi: f64) -> u16 {
    let span = hi - lo;
    if span <= 1e-9 {
        return 0;
    }
    let t = ((val - lo) / span).clamp(0.0, 1.0);
    (t * 65535.0).round() as u16
}

#[inline]
pub fn hilbert_16(mut x: i32, mut y: i32) -> u16 {
    let mut d = 0i32;
    let mut s = 8i32;
    while s > 0 {
        let rx = if (x & s) != 0 { 1 } else { 0 };
        let ry = if (y & s) != 0 { 1 } else { 0 };
        d += s * s * ((3 * rx) ^ ry);
        if ry == 0 {
            if rx == 1 {
                x = 15 - x;
                y = 15 - y;
            }
            std::mem::swap(&mut x, &mut y);
        }
        s >>= 1;
    }
    d as u16
}

#[inline]
pub fn push_uvarint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push(((v & 0x7F) as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

#[inline]
pub fn push_svarint(out: &mut Vec<u8>, v: i64) {
    let u: u64 = ((v << 1) ^ (v >> 63)) as u64;
    push_uvarint(out, u);
}

#[inline]
pub fn push_bytes_prefixed(out: &mut Vec<u8>, data: &[u8]) {
    push_uvarint(out, data.len() as u64);
    out.extend_from_slice(data);
}

pub fn encode_str_table(out: &mut Vec<u8>, items: &[String]) {
    push_uvarint(out, items.len() as u64);
    if items.is_empty() {
        return;
    }
    for s in items {
        push_uvarint(out, s.len() as u64);
    }
    for s in items {
        out.extend_from_slice(s.as_bytes());
    }
}

/// String table layout for DAFPNETL v2: uvarint(count), then [uvarint(len), utf8_bytes]...
pub fn encode_str_table_interleaved(out: &mut Vec<u8>, items: &[String]) {
    push_uvarint(out, items.len() as u64);
    for s in items {
        let b = s.as_bytes();
        push_uvarint(out, b.len() as u64);
        out.extend_from_slice(b);
    }
}

/// Front-coded string stream (uvarint lcp, uvarint slen, suffix bytes) for DAFPNETL / DATIM1 / DAAP1.
pub fn encode_front_coded_uvar(out: &mut Vec<u8>, items: &[&[u8]]) {
    let mut prev: &[u8] = &[];
    for &cur in items {
        let lim = prev.len().min(cur.len());
        let mut p = 0usize;
        while p < lim && prev[p] == cur[p] {
            p += 1;
        }
        let suf = &cur[p..];
        push_uvarint(out, p as u64);
        push_uvarint(out, suf.len() as u64);
        out.extend_from_slice(suf);
        prev = cur;
    }
}

#[inline]
pub fn blake2b_var<const N: usize>(data: &[u8]) -> [u8; N] {
    let mut hasher = Blake2bVar::new(N).expect("valid blake2b digest size");
    hasher.update(data);
    let mut out = [0u8; N];
    hasher.finalize_variable(&mut out).expect("blake2b finalize");
    out
}

#[inline]
pub fn gcd_u64(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

#[inline]
pub fn round5(v: f64) -> f64 {
    (v * 100_000.0).round() / 100_000.0
}

#[inline]
pub fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

#[inline]
pub fn round3(v: f64) -> f64 {
    (v * 1_000.0).round() / 1_000.0
}

#[inline]
pub fn f32_round5(v: f64) -> f64 {
    let f = round5(v) as f32;
    round5(f as f64)
}

#[inline]
pub fn unescape_def_bytes(raw: &[u8]) -> Vec<u8> {
    if memchr::memchr(b'\\', raw).is_none() {
        raw.to_vec()
    } else {
        let mut clean = Vec::with_capacity(raw.len());
        for &b in raw {
            if b != b'\\' {
                clean.push(b);
            }
        }
        clean
    }
}

#[inline]
pub fn unescape_def_name_str(raw: &[u8]) -> String {
    if memchr::memchr(b'\\', raw).is_none() {
        String::from_utf8_lossy(raw).trim().to_string()
    } else {
        let mut clean = Vec::with_capacity(raw.len());
        for &b in raw {
            if b != b'\\' {
                clean.push(b);
            }
        }
        String::from_utf8_lossy(&clean).trim().to_string()
    }
}

/// Fast comment stripper: removes `#...` until `\n` (preserving `\n`).
pub fn strip_hash_comments(data: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    if memchr::memchr(b'#', data).is_none() {
        return std::borrow::Cow::Borrowed(data);
    }
    let mut out = Vec::with_capacity(data.len());
    let mut pos = 0usize;
    while pos < data.len() {
        match memchr::memchr(b'#', &data[pos..]) {
            Some(rel) => {
                out.extend_from_slice(&data[pos..pos + rel]);
                let hash_pos = pos + rel;
                match memchr::memchr(b'\n', &data[hash_pos..]) {
                    Some(nl_rel) => {
                        pos = hash_pos + nl_rel; // keep the '\n'
                    }
                    None => break,
                }
            }
            None => {
                out.extend_from_slice(&data[pos..]);
                break;
            }
        }
    }
    std::borrow::Cow::Owned(out)
}

#[inline]
fn count_preceding_backslashes(data: &[u8], idx: usize) -> usize {
    let mut cnt = 0usize;
    let mut k = idx;
    while k > 0 && data[k - 1] == b'\\' {
        cnt += 1;
        k -= 1;
    }
    cnt
}

/// Strip unescaped DEF `#...` comments (at start-of-buffer or preceded by ASCII whitespace, outside
/// quotes) and mask `"..."` quoted string interiors to `""` in O(N) via SIMD `memchr`.
/// Returns `Cow::Borrowed(data)` with zero allocation when no real comments or quotes exist.
pub fn strip_def_comments_and_quotes(data: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    let mut next_q = memchr::memchr(b'"', data);
    let mut next_h = memchr::memchr(b'#', data);
    if next_q.is_none() && next_h.is_none() {
        return std::borrow::Cow::Borrowed(data);
    }
    let n = data.len();
    let mut out: Option<Vec<u8>> = None;
    let mut pos = 0usize;
    loop {
        if let Some(q) = next_q {
            if q < pos {
                next_q = memchr::memchr(b'"', &data[pos..]).map(|r| pos + r);
            }
        }
        if let Some(h) = next_h {
            if h < pos {
                next_h = memchr::memchr(b'#', &data[pos..]).map(|r| pos + r);
            }
        }
        let take_hash = match (next_h, next_q) {
            (None, None) => {
                if let Some(ref mut buf) = out {
                    if pos < n {
                        buf.extend_from_slice(&data[pos..]);
                    }
                }
                break;
            }
            (Some(h), None) => Some(h),
            (Some(h), Some(q)) if h < q => Some(h),
            _ => None,
        };
        if let Some(h) = take_hash {
            if h > 0 && !data[h - 1].is_ascii_whitespace() {
                next_h = memchr::memchr(b'#', &data[h + 1..]).map(|r| h + 1 + r);
                continue;
            }
            let buf = out.get_or_insert_with(|| Vec::with_capacity(n));
            if h > pos {
                buf.extend_from_slice(&data[pos..h]);
            }
            match memchr::memchr(b'\n', &data[h + 1..]) {
                Some(rel) => pos = h + 1 + rel,
                None => break,
            }
        } else if let Some(q) = next_q {
            if (count_preceding_backslashes(data, q) & 1) == 1 {
                next_q = memchr::memchr(b'"', &data[q + 1..]).map(|r| q + 1 + r);
                continue;
            }
            let buf = out.get_or_insert_with(|| Vec::with_capacity(n));
            if q > pos {
                buf.extend_from_slice(&data[pos..q]);
            }
            buf.extend_from_slice(b"\"\"");
            let mut scan = q + 1;
            loop {
                match memchr::memchr(b'"', &data[scan..]) {
                    Some(rel) => {
                        let end_q = scan + rel;
                        if (count_preceding_backslashes(data, end_q) & 1) == 1 {
                            scan = end_q + 1;
                            continue;
                        }
                        pos = end_q + 1;
                        break;
                    }
                    None => {
                        pos = n;
                        break;
                    }
                }
            }
            if pos >= n {
                break;
            }
        }
    }
    match out {
        Some(buf) => std::borrow::Cow::Owned(buf),
        None => std::borrow::Cow::Borrowed(data),
    }
}

#[inline]
pub fn parse_orient_code_b(ob: &[u8]) -> u8 {
    if ob.is_empty() {
        return 0;
    }
    match ob[0] {
        b'N' | b'n' => 0,
        b'S' | b's' => 1,
        b'E' | b'e' => 2,
        b'W' | b'w' => 3,
        b'F' | b'f' if ob.len() >= 2 => match ob[1] {
            b'N' | b'n' => 4,
            b'S' | b's' => 5,
            b'E' | b'e' => 6,
            b'W' | b'w' => 7,
            _ => 0,
        },
        _ => 0,
    }
}

#[inline]
pub fn trim_ascii(s: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = s.len();
    while start < end && s[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && s[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &s[start..end]
}

#[inline]
pub fn eq_ignore_ascii_case(a: &[u8], upper_lit: &[u8]) -> bool {
    a.len() == upper_lit.len()
        && a.iter()
            .zip(upper_lit.iter())
            .all(|(&x, &y)| x.to_ascii_uppercase() == y)
}

#[inline]
pub fn parse_i64_ascii(b: &[u8]) -> Option<i64> {
    if b.is_empty() {
        return None;
    }
    let (neg, digits) = match b[0] {
        b'-' => (true, &b[1..]),
        b'+' => (false, &b[1..]),
        _ => (false, b),
    };
    if digits.is_empty() {
        return None;
    }
    let mut acc: i64 = 0;
    for &c in digits {
        if !c.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add((c - b'0') as i64)?;
    }
    Some(if neg { -acc } else { acc })
}

#[inline]
pub fn parse_f64_ascii(b: &[u8]) -> Option<f64> {
    let s = std::str::from_utf8(trim_ascii(b)).ok()?;
    s.parse::<f64>().ok()
}

#[inline]
pub fn count_preceding_backslashes_pub(data: &[u8], idx: usize) -> usize {
    count_preceding_backslashes(data, idx)
}

/// Update DEF `(in_quote, in_comment)` lexer state across `data[from..to]`.
/// `floor` is the start of the lexical section so `#` at `floor` counts as a line-start comment.
fn advance_def_lex_state(
    data: &[u8],
    from: usize,
    to: usize,
    floor: usize,
    in_quote: &mut bool,
    in_comment: &mut bool,
) {
    let mut i = from;
    while i < to {
        if *in_comment {
            match memchr::memchr(b'\n', &data[i..to]) {
                Some(rel) => {
                    *in_comment = false;
                    i += rel + 1;
                }
                None => return,
            }
        } else if *in_quote {
            match memchr::memchr(b'"', &data[i..to]) {
                Some(rel) => {
                    let q = i + rel;
                    if (count_preceding_backslashes(data, q) & 1) == 0 {
                        *in_quote = false;
                    }
                    i = q + 1;
                }
                None => return,
            }
        } else {
            let nq = memchr::memchr(b'"', &data[i..to]).map(|r| i + r);
            let nh = memchr::memchr(b'#', &data[i..to]).map(|r| i + r);
            match (nh, nq) {
                (None, None) => return,
                (Some(h), None) => {
                    if h == floor || data[h - 1].is_ascii_whitespace() {
                        *in_comment = true;
                        i = h + 1;
                    } else {
                        i = h + 1;
                    }
                }
                (None, Some(q)) => {
                    if (count_preceding_backslashes(data, q) & 1) == 0 {
                        *in_quote = true;
                    }
                    i = q + 1;
                }
                (Some(h), Some(q)) => {
                    if h < q {
                        if h == floor || data[h - 1].is_ascii_whitespace() {
                            *in_comment = true;
                        }
                        i = h + 1;
                    } else {
                        if (count_preceding_backslashes(data, q) & 1) == 0 {
                            *in_quote = true;
                        }
                        i = q + 1;
                    }
                }
            }
        }
    }
}

/// Find the first DEF statement-ending `;` in `data[from..end]` that is outside quotes,
/// outside `#` comments, and not escaped by an odd number of backslashes.
/// Returns `Some(semi_pos + 1)` (with quote & comment state guaranteed false at the cut).
pub(crate) fn find_first_safe_def_semicolon(
    data: &[u8],
    from: usize,
    end: usize,
    floor: usize,
    mut in_quote: bool,
    mut in_comment: bool,
) -> Option<usize> {
    let mut i = from;
    while i < end {
        if in_comment {
            match memchr::memchr(b'\n', &data[i..end]) {
                Some(rel) => {
                    in_comment = false;
                    i += rel + 1;
                }
                None => return None,
            }
        } else if in_quote {
            match memchr::memchr(b'"', &data[i..end]) {
                Some(rel) => {
                    let q = i + rel;
                    if (count_preceding_backslashes(data, q) & 1) == 0 {
                        in_quote = false;
                    }
                    i = q + 1;
                }
                None => return None,
            }
        } else {
            let ns = memchr::memchr(b';', &data[i..end]).map(|r| i + r);
            let nq = memchr::memchr(b'"', &data[i..end]).map(|r| i + r);
            let nh = memchr::memchr(b'#', &data[i..end]).map(|r| i + r);
            let mut next_ev = end;
            let mut kind = 0u8; // 1 = ';', 2 = '"', 3 = '#'
            if let Some(p) = ns {
                if p < next_ev {
                    next_ev = p;
                    kind = 1;
                }
            }
            if let Some(p) = nq {
                if p < next_ev {
                    next_ev = p;
                    kind = 2;
                }
            }
            if let Some(p) = nh {
                if p < next_ev {
                    next_ev = p;
                    kind = 3;
                }
            }
            match kind {
                0 => return None,
                1 => {
                    if (count_preceding_backslashes(data, next_ev) & 1) == 0 {
                        return Some(next_ev + 1);
                    }
                    i = next_ev + 1;
                }
                2 => {
                    if (count_preceding_backslashes(data, next_ev) & 1) == 0 {
                        in_quote = true;
                    }
                    i = next_ev + 1;
                }
                _ => {
                    if next_ev == floor || data[next_ev - 1].is_ascii_whitespace() {
                        in_comment = true;
                    }
                    i = next_ev + 1;
                }
            }
        }
    }
    None
}

/// Find the last safe statement-ending `;` (`semi + 1`) in `data` starting from clean lexer state.
pub fn find_last_safe_def_semicolon(data: &[u8]) -> Option<usize> {
    if memchr::memchr(b'"', data).is_none() && memchr::memchr(b'#', data).is_none() {
        let mut end = data.len();
        while let Some(pos) = memchr::memrchr(b';', &data[..end]) {
            if (count_preceding_backslashes(data, pos) & 1) == 0 {
                return Some(pos + 1);
            }
            end = pos;
        }
        return None;
    }
    let mut in_quote = false;
    let mut in_comment = false;
    let mut i = 0usize;
    let end = data.len();
    let mut last_cut: Option<usize> = None;
    while i < end {
        if in_comment {
            match memchr::memchr(b'\n', &data[i..end]) {
                Some(rel) => {
                    in_comment = false;
                    i += rel + 1;
                }
                None => break,
            }
        } else if in_quote {
            match memchr::memchr(b'"', &data[i..end]) {
                Some(rel) => {
                    let q = i + rel;
                    if (count_preceding_backslashes(data, q) & 1) == 0 {
                        in_quote = false;
                    }
                    i = q + 1;
                }
                None => break,
            }
        } else {
            let ns = memchr::memchr(b';', &data[i..end]).map(|r| i + r);
            let nq = memchr::memchr(b'"', &data[i..end]).map(|r| i + r);
            let nh = memchr::memchr(b'#', &data[i..end]).map(|r| i + r);
            let mut next_ev = end;
            let mut kind = 0u8;
            if let Some(p) = ns {
                if p < next_ev {
                    next_ev = p;
                    kind = 1;
                }
            }
            if let Some(p) = nq {
                if p < next_ev {
                    next_ev = p;
                    kind = 2;
                }
            }
            if let Some(p) = nh {
                if p < next_ev {
                    next_ev = p;
                    kind = 3;
                }
            }
            match kind {
                0 => break,
                1 => {
                    if (count_preceding_backslashes(data, next_ev) & 1) == 0 {
                        last_cut = Some(next_ev + 1);
                    }
                    i = next_ev + 1;
                }
                2 => {
                    if (count_preceding_backslashes(data, next_ev) & 1) == 0 {
                        in_quote = true;
                    }
                    i = next_ev + 1;
                }
                _ => {
                    if next_ev == 0 || data[next_ev - 1].is_ascii_whitespace() {
                        in_comment = true;
                    }
                    i = next_ev + 1;
                }
            }
        }
    }
    last_cut
}

/// Split byte ranges into quote-, comment-, and escape-safe semicolon-aligned sub-slices
/// for zero-copy mmap parallel parsing.
pub fn split_mmap_semicolon_ranges(
    data: &[u8],
    ranges: &[(usize, usize)],
    n_slices: usize,
    min_slice_bytes: usize,
) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let total: usize = ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
    if total == 0 {
        return out;
    }
    let target = (total / n_slices.max(1)).max(min_slice_bytes.max(1));
    for &(r_start, r_end) in ranges {
        let end = r_end.min(data.len());
        let mut cur = r_start.min(end);
        let floor = cur;
        let has_quotes_or_comments =
            memchr::memchr(b'"', &data[cur..end]).is_some() || memchr::memchr(b'#', &data[cur..end]).is_some();
        while cur < end {
            if end - cur <= target + target / 2 {
                out.push((cur, end));
                break;
            }
            let probe = cur + target;
            if !has_quotes_or_comments {
                let mut p = probe;
                let mut found: Option<usize> = None;
                while let Some(rel) = memchr::memchr(b';', &data[p..end]) {
                    let semi = p + rel;
                    if (count_preceding_backslashes(data, semi) & 1) == 0 {
                        found = Some(semi + 1);
                        break;
                    }
                    p = semi + 1;
                }
                match found {
                    Some(cut) => {
                        out.push((cur, cut));
                        cur = cut;
                    }
                    None => {
                        out.push((cur, end));
                        break;
                    }
                }
            } else {
                let mut in_q = false;
                let mut in_c = false;
                advance_def_lex_state(data, cur, probe, floor, &mut in_q, &mut in_c);
                match find_first_safe_def_semicolon(data, probe, end, floor, in_q, in_c) {
                    Some(cut) => {
                        out.push((cur, cut));
                        cur = cut;
                    }
                    None => {
                        out.push((cur, end));
                        break;
                    }
                }
            }
        }
    }
    out
}

#[inline]
fn line_starts_with_kw_ci(trimmed: &[u8], kw_upper: &[u8]) -> Option<usize> {
    if trimmed.len() < kw_upper.len() {
        return None;
    }
    if !eq_ignore_ascii_case(&trimmed[..kw_upper.len()], kw_upper) {
        return None;
    }
    if trimmed.len() == kw_upper.len() {
        return Some(kw_upper.len());
    }
    let next = trimmed[kw_upper.len()];
    if next.is_ascii_whitespace() || next == b';' || next == b'#' {
        Some(kw_upper.len())
    } else {
        None
    }
}

#[inline]
fn line_starts_with_end_kw_ci(trimmed: &[u8], kw_upper: &[u8]) -> bool {
    let Some(after_end) = line_starts_with_kw_ci(trimmed, b"END") else {
        return false;
    };
    let rest = trim_ascii(&trimmed[after_end..]);
    if rest.is_empty() {
        return false;
    }
    line_starts_with_kw_ci(rest, kw_upper).is_some()
}

/// Update `in_quote` state across a single DEF line (respecting whitespace-preceded `#` comments
/// outside quotes and `\"` backslash escapes).
#[inline]
fn advance_def_line_quote(line: &[u8], in_quote: &mut bool) {
    let mut in_comment = false;
    advance_def_lex_state(line, 0, line.len(), 0, in_quote, &mut in_comment);
}

/// Check if an unquoted DEF line contains `END <KW>` as a standalone keyword pair (handling
/// single-line sections like `PROPERTYDEFINITIONS END PROPERTYDEFINITIONS` or `NETS 0 ; END NETS`).
pub(crate) fn line_contains_unquoted_end_kw_ci(line: &[u8], kw_upper: &[u8]) -> bool {
    let clean = strip_def_comments_and_quotes(line);
    let mut toks = clean
        .split(|&b| b.is_ascii_whitespace() || b == b';')
        .filter(|t| !t.is_empty());
    let mut prev_end = false;
    while let Some(tok) = toks.next() {
        if prev_end && eq_ignore_ascii_case(tok, kw_upper) {
            return true;
        }
        prev_end = eq_ignore_ascii_case(tok, b"END");
    }
    false
}

/// Check if an unquoted DEF line contains standalone `ENDEXT` (for single-line `BEGINEXT ... ENDEXT`).
pub(crate) fn line_contains_unquoted_kw_ci(line: &[u8], kw_upper: &[u8]) -> bool {
    let clean = strip_def_comments_and_quotes(line);
    clean
        .split(|&b| b.is_ascii_whitespace() || b == b';')
        .filter(|t| !t.is_empty())
        .any(|tok| eq_ignore_ascii_case(tok, kw_upper))
}

/// Quote-, comment-, and PROPERTYDEFINITIONS/BEGINEXT-aware `.def.gz` / `.def` section streamer.
/// Properly reaps external `pigz`/`gzip` child processes, checks exit status on premature EOF,
/// flushes trailing buffered statements at EOF, and cuts chunks strictly at safe unquoted `;`.
pub fn stream_def_gz_section_chunks<F>(
    def_path: &Path,
    section_upper: &[u8],
    chunk_bytes: usize,
    mut on_chunk: F,
) -> Result<(), String>
where
    F: FnMut(&[u8]) -> Result<(), String>,
{
    if !def_path.is_file() {
        return Err(format!("DEF file not found: {}", def_path.display()));
    }
    let is_gz = def_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().ends_with(".gz"))
        .unwrap_or(false);

    let mut child_opt: Option<std::process::Child> = None;
    let mut reader: Box<dyn Read> = if is_gz {
        let mut spawned: Option<std::process::Child> = None;
        for bin in &["pigz", "gzip"] {
            if let Ok(ch) = Command::new(bin)
                .arg("-dc")
                .arg(def_path)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                spawned = Some(ch);
                break;
            }
        }
        if let Some(mut ch) = spawned {
            if let Some(stdout) = ch.stdout.take() {
                child_opt = Some(ch);
                Box::new(BufReader::with_capacity(4 * 1024 * 1024, stdout))
            } else {
                let _ = ch.kill();
                let _ = ch.wait();
                let f = File::open(def_path).map_err(|e| format!("failed to open DEF: {e}"))?;
                Box::new(BufReader::with_capacity(
                    1024 * 1024,
                    MultiGzDecoder::new(BufReader::with_capacity(1024 * 1024, f)),
                ))
            }
        } else {
            let f = File::open(def_path).map_err(|e| format!("failed to open DEF: {e}"))?;
            Box::new(BufReader::with_capacity(
                1024 * 1024,
                MultiGzDecoder::new(BufReader::with_capacity(1024 * 1024, f)),
            ))
        }
    } else {
        let f = File::open(def_path).map_err(|e| format!("failed to open DEF: {e}"))?;
        Box::new(BufReader::with_capacity(4 * 1024 * 1024, f))
    };

    let flush_threshold = chunk_bytes.max(64 * 1024);
    let mut raw_buf = vec![0u8; 2 * 1024 * 1024];
    let mut line_carry: Vec<u8> = Vec::with_capacity(4096);
    let mut acc: Vec<u8> = Vec::with_capacity(flush_threshold + 65536);

    let mut in_quote = false;
    let mut skip_propdef = false;
    let mut skip_beginext = false;
    let mut in_target = false;
    let mut stopped_early = false;
    let mut cb_err: Option<String> = None;

    let mut process_line = |line: &[u8]| -> bool {
        let line_started_in_quote = in_quote;
        let trimmed = trim_ascii(line);

        if !in_target {
            if !line_started_in_quote && !trimmed.is_empty() && trimmed[0] != b'#' {
                if skip_propdef {
                    if line_starts_with_end_kw_ci(trimmed, b"PROPERTYDEFINITIONS") {
                        skip_propdef = false;
                        advance_def_line_quote(line, &mut in_quote);
                        return false;
                    }
                } else if skip_beginext {
                    if line_starts_with_kw_ci(trimmed, b"ENDEXT").is_some() {
                        skip_beginext = false;
                        advance_def_line_quote(line, &mut in_quote);
                        return false;
                    }
                } else if line_starts_with_kw_ci(trimmed, b"PROPERTYDEFINITIONS").is_some() {
                    if !line_contains_unquoted_end_kw_ci(trimmed, b"PROPERTYDEFINITIONS") {
                        skip_propdef = true;
                    }
                    advance_def_line_quote(line, &mut in_quote);
                    return false;
                } else if line_starts_with_kw_ci(trimmed, b"BEGINEXT").is_some() {
                    if !line_contains_unquoted_kw_ci(trimmed, b"ENDEXT") {
                        skip_beginext = true;
                    }
                    advance_def_line_quote(line, &mut in_quote);
                    return false;
                } else if line_starts_with_kw_ci(trimmed, section_upper).is_some() {
                    in_target = true;
                    // Capture any inline statements after `<SECTION> <count> ;` on the same line
                    if let Some(semi) = find_first_safe_def_semicolon(trimmed, 0, trimmed.len(), 0, false, false) {
                        let tail = trim_ascii(&trimmed[semi..]);
                        if !tail.is_empty() {
                            if line_starts_with_end_kw_ci(tail, section_upper) {
                                in_target = false;
                                stopped_early = true;
                                return true;
                            }
                            if line_contains_unquoted_end_kw_ci(tail, section_upper) {
                                // Strip trailing `END <SECTION>` on single-line section
                                let upper_tail: Vec<u8> = tail.iter().map(|b| b.to_ascii_uppercase()).collect();
                                let end_needle = [b"END ", section_upper].concat();
                                if let Some(ep) = memchr::memmem::find(&upper_tail, &end_needle) {
                                    let body = trim_ascii(&tail[..ep]);
                                    if !body.is_empty() {
                                        acc.extend_from_slice(body);
                                        acc.push(b'\n');
                                    }
                                }
                                in_target = false;
                                stopped_early = true;
                                return true;
                            }
                            acc.extend_from_slice(tail);
                            acc.push(b'\n');
                        }
                    }
                    advance_def_line_quote(line, &mut in_quote);
                    return false;
                }
            }
            advance_def_line_quote(line, &mut in_quote);
            return false;
        }

        // Inside target section
        if !line_started_in_quote && line_starts_with_end_kw_ci(trimmed, section_upper) {
            in_target = false;
            stopped_early = true;
            return true;
        }
        acc.extend_from_slice(line);
        advance_def_line_quote(line, &mut in_quote);

        if acc.len() >= flush_threshold && !in_quote {
            if let Some(cut) = find_last_safe_def_semicolon(&acc) {
                if let Err(e) = on_chunk(&acc[..cut]) {
                    cb_err = Some(e);
                    stopped_early = true;
                    return true;
                }
                acc.drain(..cut);
            }
        }
        false
    };

    let mut read_err: Option<String> = None;
    let mut stop_now = false;
    loop {
        let nr = match reader.read(&mut raw_buf) {
            Ok(n) => n,
            Err(e) => {
                read_err = Some(format!("DEF read error: {e}"));
                break;
            }
        };
        if nr == 0 {
            if !line_carry.is_empty() {
                let _ = process_line(&line_carry);
                line_carry.clear();
            }
            break;
        }
        let chunk = &raw_buf[..nr];
        let mut pos = 0usize;
        while pos < nr {
            match memchr::memchr(b'\n', &chunk[pos..nr]) {
                Some(rel) => {
                    let line_end = pos + rel + 1;
                    let stop = if line_carry.is_empty() {
                        process_line(&chunk[pos..line_end])
                    } else {
                        line_carry.extend_from_slice(&chunk[pos..line_end]);
                        let s = process_line(&line_carry);
                        line_carry.clear();
                        s
                    };
                    pos = line_end;
                    if stop {
                        stop_now = true;
                        break;
                    }
                }
                None => {
                    line_carry.extend_from_slice(&chunk[pos..nr]);
                    break;
                }
            }
        }
        if stop_now {
            break;
        }
    }

    // Drop reader BEFORE waiting on child so stdout pipe closes cleanly
    drop(reader);

    // Reap child process and surface decompress errors when EOF occurred without `END <SECTION>`
    let mut child_err: Option<String> = None;
    if let Some(mut ch) = child_opt {
        if stopped_early && cb_err.is_none() {
            let _ = ch.kill();
            let _ = ch.wait();
        } else if cb_err.is_some() || read_err.is_some() {
            let _ = ch.kill();
            let _ = ch.wait();
        } else {
            match ch.wait() {
                Ok(status) if status.success() => {}
                Ok(status) => {
                    child_err = Some(format!(
                        "gzip decompression failed for {} (exit status: {status})",
                        def_path.display()
                    ));
                }
                Err(e) => {
                    child_err = Some(format!("failed waiting on gzip process: {e}"));
                }
            }
        }
    }

    if let Some(e) = cb_err {
        return Err(e);
    }
    if let Some(e) = read_err {
        return Err(e);
    }
    if let Some(e) = child_err {
        return Err(e);
    }
    if !acc.is_empty() {
        on_chunk(&acc)?;
    }
    Ok(())
}
