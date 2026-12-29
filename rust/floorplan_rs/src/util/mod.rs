pub mod codec;
pub mod geom;
pub mod hash_json;

pub use codec::*;
pub use geom::*;
pub use hash_json::*;

use rayon::{ThreadPool, ThreadPoolBuilder};
use std::collections::HashMap;
use std::path::Path;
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
                        pos = hash_pos + nl_rel;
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

#[inline]
pub fn count_preceding_backslashes_pub(data: &[u8], idx: usize) -> usize {
    count_preceding_backslashes(data, idx)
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

/// Parse `+ PLACED|FIXED|COVER ( x y ) [orient]` from a DEF COMPONENTS statement.
pub fn parse_comp_placement(s: &[u8]) -> Option<(i64, i64, String)> {
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &s[pos..]) {
        let mut p = pos + rel + 1;
        while p < s.len() && s[p].is_ascii_whitespace() {
            p += 1;
        }
        let kw_start = p;
        while p < s.len() && s[p].is_ascii_alphabetic() {
            p += 1;
        }
        let kw = &s[kw_start..p];
        if eq_ignore_ascii_case(kw, b"PLACED")
            || eq_ignore_ascii_case(kw, b"FIXED")
            || eq_ignore_ascii_case(kw, b"COVER")
        {
            while p < s.len() && s[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < s.len() && s[p] == b'(' {
                p += 1;
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let x_s = p;
                while p < s.len() && !s[p].is_ascii_whitespace() && s[p] != b')' {
                    p += 1;
                }
                let x_val = parse_i64_ascii(&s[x_s..p])?;
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let y_s = p;
                while p < s.len() && !s[p].is_ascii_whitespace() && s[p] != b')' {
                    p += 1;
                }
                let y_val = parse_i64_ascii(&s[y_s..p])?;
                while p < s.len() && s[p] != b')' {
                    p += 1;
                }
                if p < s.len() {
                    p += 1;
                }
                while p < s.len() && s[p].is_ascii_whitespace() {
                    p += 1;
                }
                let o_s = p;
                while p < s.len() && s[p].is_ascii_alphabetic() {
                    p += 1;
                }
                let orient = if p > o_s {
                    String::from_utf8_lossy(&s[o_s..p]).to_ascii_uppercase()
                } else {
                    "N".to_string()
                };
                return Some((x_val, y_val, orient));
            }
        }
        pos = pos + rel + 1;
    }
    None
}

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
                    }
                    i = h + 1;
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

#[inline]
fn advance_def_line_quote(line: &[u8], in_quote: &mut bool) {
    let mut in_comment = false;
    advance_def_lex_state(line, 0, line.len(), 0, in_quote, &mut in_comment);
}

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

pub(crate) fn line_contains_unquoted_kw_ci(line: &[u8], kw_upper: &[u8]) -> bool {
    let clean = strip_def_comments_and_quotes(line);
    clean
        .split(|&b| b.is_ascii_whitespace() || b == b';')
        .filter(|t| !t.is_empty())
        .any(|tok| eq_ignore_ascii_case(tok, kw_upper))
}

/// Quote-, comment-, and PROPERTYDEFINITIONS/BEGINEXT-aware `.def.gz` / `.def` section streamer.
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
    let (mut reader, child_opt) = open_maybe_gz_reader(def_path, 4 * 1024 * 1024)?;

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
                    if let Some(semi) = find_first_safe_def_semicolon(trimmed, 0, trimmed.len(), 0, false, false) {
                        let tail = trim_ascii(&trimmed[semi..]);
                        if !tail.is_empty() {
                            if line_starts_with_end_kw_ci(tail, section_upper) {
                                in_target = false;
                                stopped_early = true;
                                return true;
                            }
                            if line_contains_unquoted_end_kw_ci(tail, section_upper) {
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

    drop(reader);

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
