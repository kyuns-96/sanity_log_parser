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
use std::sync::{Arc, Mutex, OnceLock};

static SHARED_POOLS: OnceLock<Mutex<HashMap<(u32, usize), Arc<ThreadPool>>>> = OnceLock::new();

pub fn build_pool(num_threads: usize) -> Result<Arc<ThreadPool>, String> {
    let n = num_threads.max(1).min(64);
    let pid = std::process::id();
    let cache = SHARED_POOLS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(pool) = guard.get(&(pid, n)) {
            return Ok(Arc::clone(pool));
        }
    }
    let built = Arc::new(
        ThreadPoolBuilder::new()
            .num_threads(n)
            .build()
            .map_err(|e| format!("rayon thread pool error: {e}"))?,
    );
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 16 {
            guard.retain(|&(kpid, _), _| kpid == pid);
        }
        let entry = guard.entry((pid, n)).or_insert_with(|| Arc::clone(&built));
        return Ok(Arc::clone(entry));
    }
    Ok(built)
}

#[inline]
pub fn zlib_compress(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

#[inline]
pub fn gzip_compress_deterministic(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let mut enc: GzEncoder<Vec<u8>> = GzBuilder::new()
        .mtime(0)
        .write(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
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
pub fn is_line_indent(data: &[u8], pos: usize, floor: usize) -> bool {
    let mut i = pos;
    while i > floor {
        i -= 1;
        let b = data[i];
        if b == b'\n' {
            return true;
        }
        if b != b' ' && b != b'\t' && b != b'\r' {
            return false;
        }
    }
    true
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
    let u: u64 = if v >= 0 {
        (v as u64) << 1
    } else {
        (((-v) as u64) << 1) - 1
    };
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
                None => {
                    pos = n;
                    break;
                }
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

/// Split byte ranges into semicolon-aligned sub-slices for zero-copy mmap parallel parsing.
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
        while cur < end {
            if end - cur <= target + target / 2 {
                out.push((cur, end));
                break;
            }
            let probe = cur + target;
            match memchr::memchr(b';', &data[probe..end]) {
                Some(rel) => {
                    let cut = probe + rel + 1;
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
    out
}
