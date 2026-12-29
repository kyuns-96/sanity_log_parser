use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use rayon::prelude::*;
use sha2::{Digest, Sha256};

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX_LOWER[(b >> 4) as usize]);
        out.push(HEX_LOWER[(b & 0x0F) as usize]);
    }
    // SAFETY: strictly ASCII hex digits.
    unsafe { String::from_utf8_unchecked(out) }
}

pub fn decode_hex_bytes(hex: &str) -> Result<Vec<u8>, String> {
    let b = hex.as_bytes();
    if b.len() % 2 != 0 {
        return Err("Invalid hex length".to_string());
    }
    let mut out = Vec::with_capacity(b.len() / 2);
    let nib = |c: u8| -> Result<u8, String> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err("Invalid hex digit".to_string()),
        }
    };
    for pair in b.chunks_exact(2) {
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Ok(out)
}

#[inline]
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    Digest::update(&mut h, data);
    h.finalize().into()
}

#[inline]
pub fn sha256_hex_digest(d: [u8; 32], prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 64);
    out.push_str(prefix);
    let mut hex_buf = [0u8; 64];
    for (i, &b) in d.iter().enumerate() {
        hex_buf[i * 2] = HEX_LOWER[(b >> 4) as usize];
        hex_buf[i * 2 + 1] = HEX_LOWER[(b & 0x0F) as usize];
    }
    // SAFETY: hex_buf contains strictly ASCII hex digits.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&hex_buf) });
    out
}

#[inline]
pub fn sha256_hex(data: &[u8]) -> String {
    sha256_hex_digest(sha256_bytes(data), "")
}

#[inline]
pub fn sha256_hex_prefixed(data: &[u8], prefix: &str) -> String {
    sha256_hex_digest(sha256_bytes(data), prefix)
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

/// Python-exact canonical UTF-8 JSON string escaper (`ensure_ascii=False`, `separators=(',',':')`)
/// appending directly to a `Vec<u8>`.
#[inline]
pub fn push_py_json_str(out: &mut Vec<u8>, s: &str) {
    out.push(b'"');
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
        }
        if let Some(e) = esc {
            out.extend_from_slice(e);
        } else {
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX_LOWER[(b >> 4) as usize],
                HEX_LOWER[(b & 0x0F) as usize],
            ]);
        }
        start = i + 1;
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
    out.push(b'"');
}

/// UTF-8 JSON string escaper appending to a `String`.
#[inline]
pub fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[inline]
pub fn push_json_str_list(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(out, s);
    }
    out.push(']');
}

/// Pre-hash `["<exec_id>","<unit_key>","<fid>",` into a reusable `Sha256` midstate.
pub fn build_sanity_record_id_hasher(exec_id: &str, unit_key: &str, fid: &str) -> Sha256 {
    let mut prefix = Vec::with_capacity(exec_id.len() + unit_key.len() + fid.len() + 16);
    prefix.push(b'[');
    push_py_json_str(&mut prefix, exec_id);
    prefix.push(b',');
    push_py_json_str(&mut prefix, unit_key);
    prefix.push(b',');
    push_py_json_str(&mut prefix, fid);
    prefix.push(b',');
    let mut h = Sha256::new();
    Digest::update(&mut h, &prefix);
    h
}

/// Finalize `"r-" + sha256(canonical_json([exec_id, unit_key, fid, idx]))` from pre-hashed midstate.
#[inline]
pub fn finish_sanity_record_id(base: &Sha256, idx: i64) -> String {
    let mut buf = [0u8; 24];
    let neg = idx < 0;
    let mut pos = buf.len();
    pos -= 1;
    buf[pos] = b']';
    if idx == 0 {
        pos -= 1;
        buf[pos] = b'0';
    } else {
        let mut mag: u64 = if neg {
            idx.unsigned_abs()
        } else {
            idx as u64
        };
        while mag > 0 {
            pos -= 1;
            buf[pos] = b'0' + (mag % 10) as u8;
            mag /= 10;
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
    }
    let mut h = base.clone();
    Digest::update(&mut h, &buf[pos..]);
    let d: [u8; 32] = h.finalize().into();
    sha256_hex_digest(d, "r-")
}

/// Parallel derivation of `count` consecutive Sanity `r-` record IDs starting at `start_idx`.
pub fn derive_sanity_record_ids_range_par(
    exec_id: &str,
    unit_key: &str,
    fid: &str,
    start_idx: i64,
    count: usize,
) -> Vec<String> {
    if count == 0 {
        return Vec::new();
    }
    let base = build_sanity_record_id_hasher(exec_id, unit_key, fid);
    if count < 256 {
        return (0..count)
            .map(|i| finish_sanity_record_id(&base, start_idx + (i as i64)))
            .collect();
    }
    (0..count)
        .into_par_iter()
        .map(|i| finish_sanity_record_id(&base, start_idx + (i as i64)))
        .collect()
}
