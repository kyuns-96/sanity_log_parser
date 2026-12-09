use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use rayon::{ThreadPool, ThreadPoolBuilder};
use std::io::Write;

pub fn build_pool(num_threads: usize) -> Result<ThreadPool, String> {
    let n = num_threads.max(1).min(64);
    ThreadPoolBuilder::new()
        .num_threads(n)
        .build()
        .map_err(|e| format!("rayon thread pool error: {e}"))
}

#[inline]
pub fn zlib_compress(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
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
pub fn f32_round5(v: f64) -> f64 {
    let f = round5(v) as f32;
    round5(f as f64)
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
