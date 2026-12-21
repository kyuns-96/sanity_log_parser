//! High-throughput Rust/Rayon `DAAP1` v1 lossless columnar codec for Area/Power CSV uploads.
//!
//! Supports both Mode 1 (`DAAP_MODE_STANDALONE`: 85/81/61/57-col) and Mode 2 (`DAAP_MODE_POWER_LAYER`:
//! 26-col base-indexed layer) with exact RFC-4180 CSV byte-for-byte round-trip verification.

use flate2::read::ZlibDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::io::Read;

use crate::util::{
    build_pool, encode_front_coded_uvar, gzip_compress_deterministic, push_bytes_prefixed,
    push_svarint, zlib_compress,
};

const DAAP_MAGIC: &[u8; 8] = b"DAAP1\x00\x01\x00";
const DAAP_HEADER_SIZE: usize = 16;
const DAAP_VERSION: u8 = 1;
const DAAP_MODE_STANDALONE: u8 = 1;
const DAAP_MODE_POWER_LAYER: u8 = 2;
const DAAP_CODEC_ZLIB: u8 = 1;

const DAAP_FLAG_BOM: u8 = 1 << 0;
const DAAP_FLAG_CRLF: u8 = 1 << 1;
const DAAP_FLAG_TRAILING_NL: u8 = 1 << 2;

const COL_MODE_CONST: u8 = 0;
const COL_MODE_DENSE: u8 = 1;
const COL_MODE_DELTA_SUM: u8 = 2;

const TAG_BLANK: u8 = 254;
const TAG_RAW_ESCAPE: u8 = 255;
const MAX_FIXED_SCALE: u8 = 15;

const MANT_LIMIT: i128 = 1i128 << 62;

const POW10: [i128; 16] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
    1_000_000_000,
    10_000_000_000,
    100_000_000_000,
    1_000_000_000_000,
    10_000_000_000_000,
    100_000_000_000_000,
    1_000_000_000_000_000,
];

static CORNER_COLS: &[&str] = &["process_label", "voltage_v", "temp_c", "pex"];

static INDEP_POWER_COLS: &[&str] = &[
    "pwr_logic_internal_mw",
    "pwr_logic_switching_mw",
    "pwr_logic_leakage_mw",
    "pwr_sram_internal_mw",
    "pwr_sram_switching_mw",
    "pwr_sram_leakage_mw",
    "pwr_io_internal_mw",
    "pwr_io_switching_mw",
    "pwr_io_leakage_mw",
    "pwr_others_internal_mw",
    "pwr_others_switching_mw",
    "pwr_others_leakage_mw",
];

static DERIVED_POWER_SUMS: &[(&str, &[&str])] = &[
    (
        "pwr_logic_total_mw",
        &["pwr_logic_internal_mw", "pwr_logic_switching_mw", "pwr_logic_leakage_mw"],
    ),
    (
        "pwr_sram_total_mw",
        &["pwr_sram_internal_mw", "pwr_sram_switching_mw", "pwr_sram_leakage_mw"],
    ),
    (
        "pwr_io_total_mw",
        &["pwr_io_internal_mw", "pwr_io_switching_mw", "pwr_io_leakage_mw"],
    ),
    (
        "pwr_others_total_mw",
        &["pwr_others_internal_mw", "pwr_others_switching_mw", "pwr_others_leakage_mw"],
    ),
    (
        "pwr_all_internal_mw",
        &["pwr_logic_internal_mw", "pwr_sram_internal_mw", "pwr_io_internal_mw", "pwr_others_internal_mw"],
    ),
    (
        "pwr_all_switching_mw",
        &["pwr_logic_switching_mw", "pwr_sram_switching_mw", "pwr_io_switching_mw", "pwr_others_switching_mw"],
    ),
    (
        "pwr_all_leakage_mw",
        &["pwr_logic_leakage_mw", "pwr_sram_leakage_mw", "pwr_io_leakage_mw", "pwr_others_leakage_mw"],
    ),
    (
        "pwr_all_total_mw",
        &["pwr_all_internal_mw", "pwr_all_switching_mw", "pwr_all_leakage_mw"],
    ),
];

#[inline]
fn derived_deps(name: &str) -> Option<&'static [&'static str]> {
    for &(k, deps) in DERIVED_POWER_SUMS {
        if k == name {
            return Some(deps);
        }
    }
    None
}

#[inline]
fn is_indep_power(name: &str) -> bool {
    INDEP_POWER_COLS.contains(&name)
}

#[inline]
fn read_uvar(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val = 0u64;
    let mut shift = 0u32;
    let len = data.len();
    loop {
        if *pos >= len {
            return Err("Truncated varint (DAAP1).".to_string());
        }
        let b = data[*pos];
        *pos += 1;
        if shift == 63 && b > 1 {
            return Err("Varint overflow (DAAP1).".to_string());
        }
        val |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift > 63 {
            return Err("Varint overflow (DAAP1).".to_string());
        }
    }
}

#[inline]
fn read_svar(data: &[u8], pos: &mut usize) -> Result<i64, String> {
    let z = read_uvar(data, pos)?;
    Ok(((z >> 1) as i64) ^ (-((z & 1) as i64)))
}

#[inline]
fn read_bytes_slice<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len_u64 = read_uvar(data, pos)?;
    let len = usize::try_from(len_u64).map_err(|_| "Truncated byte slice (DAAP1).".to_string())?;
    if len > data.len().saturating_sub(*pos) {
        return Err("Truncated byte slice (DAAP1).".to_string());
    }
    let end = *pos + len;
    let sl = &data[*pos..end];
    *pos = end;
    Ok(sl)
}

#[inline]
fn decode_front_coded_vec(data: &[u8], count: usize) -> Result<Vec<String>, String> {
    if count > data.len() / 2 {
        return Err("Corrupt front-coded string column (DAAP1).".to_string());
    }
    let mut out = Vec::with_capacity(count);
    let mut pos = 0usize;
    let mut prev: Vec<u8> = Vec::with_capacity(128);
    for _ in 0..count {
        let lcp = usize::try_from(read_uvar(data, &mut pos)?)
            .map_err(|_| "Corrupt front-coded string column (DAAP1).".to_string())?;
        let slen = usize::try_from(read_uvar(data, &mut pos)?)
            .map_err(|_| "Corrupt front-coded string column (DAAP1).".to_string())?;
        if lcp > prev.len() || slen > data.len().saturating_sub(pos) {
            return Err("Corrupt front-coded string column (DAAP1).".to_string());
        }
        prev.truncate(lcp);
        prev.extend_from_slice(&data[pos..pos + slen]);
        pos += slen;
        let s = std::str::from_utf8(&prev)
            .map_err(|_| "Invalid UTF-8 in front-coded string column (DAAP1).".to_string())?
            .to_owned();
        out.push(s);
    }
    if pos != data.len() {
        return Err("Trailing bytes in front-coded string column (DAAP1).".to_string());
    }
    Ok(out)
}

#[inline]
fn parse_canon_decimal(s: &str) -> Option<(u8, i64)> {
    let b = s.as_bytes();
    if b.is_empty() {
        return None;
    }
    let mut i = 0usize;
    let neg = if b[0] == b'-' {
        i = 1;
        true
    } else {
        false
    };
    if i >= b.len() {
        return None;
    }
    // Integer part: either single '0', or '[1-9][0-9]*'
    let int_start = i;
    if b[i] == b'0' {
        i += 1;
        if i < b.len() && b[i] != b'.' {
            return None;
        }
    } else if b[i] >= b'1' && b[i] <= b'9' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    } else {
        return None;
    }
    let int_end = i;
    let mut scale = 0usize;
    let frac_start: usize;
    if i < b.len() {
        if b[i] != b'.' {
            return None;
        }
        i += 1;
        frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i != b.len() {
            return None;
        }
        scale = i - frac_start;
        if scale == 0 || scale > MAX_FIXED_SCALE as usize {
            return None;
        }
    } else {
        frac_start = i;
    }

    let mut mag: i128 = 0;
    for &ch in &b[int_start..int_end] {
        mag = mag.checked_mul(10)?.checked_add((ch - b'0') as i128)?;
        if mag > MANT_LIMIT {
            return None;
        }
    }
    for &ch in &b[frac_start..b.len()] {
        mag = mag.checked_mul(10)?.checked_add((ch - b'0') as i128)?;
        if mag > MANT_LIMIT {
            return None;
        }
    }
    if neg && mag == 0 {
        return None; // preserve literal "-0" / "-0.00" via raw escape
    }
    let signed = if neg { -mag } else { mag };
    if signed < -MANT_LIMIT || signed > MANT_LIMIT {
        return None;
    }
    Some((scale as u8, signed as i64))
}

#[inline]
fn format_canon_decimal(scale: u8, mantissa: i64, dst: &mut String) {
    use std::fmt::Write;
    if scale == 0 {
        let _ = write!(dst, "{mantissa}");
        return;
    }
    let neg = mantissa < 0;
    let abs_m: u64 = if neg { (-(mantissa as i128)) as u64 } else { mantissa as u64 };
    let mut digits = [0u8; 32];
    let mut n = 0usize;
    let mut v = abs_m;
    if v == 0 {
        digits[0] = b'0';
        n = 1;
    } else {
        while v > 0 {
            digits[n] = b'0' + (v % 10) as u8;
            v /= 10;
            n += 1;
        }
        digits[..n].reverse();
    }
    if neg {
        dst.push('-');
    }
    let sc = scale as usize;
    if n <= sc {
        dst.push('0');
        dst.push('.');
        for _ in 0..(sc - n) {
            dst.push('0');
        }
        dst.push_str(std::str::from_utf8(&digits[..n]).unwrap());
    } else {
        let split = n - sc;
        dst.push_str(std::str::from_utf8(&digits[..split]).unwrap());
        dst.push('.');
        dst.push_str(std::str::from_utf8(&digits[split..n]).unwrap());
    }
}

#[inline]
fn expected_sum_mantissa(row_idx: usize, target_scale: u8, deps: &[(&[u8], &[i64])]) -> Option<i64> {
    let mut total: i128 = 0;
    let ts = target_scale as usize;
    for &(dtags, dmants) in deps {
        let dscale = dtags[row_idx];
        if dscale > MAX_FIXED_SCALE {
            return None;
        }
        let dm = dmants[row_idx] as i128;
        let ds = dscale as usize;
        if ds == ts {
            total += dm;
        } else if ds < ts {
            total += dm * POW10[ts - ds];
        } else {
            let factor = POW10[ds - ts];
            if dm % factor != 0 {
                return None;
            }
            total += dm / factor;
        }
    }
    if total <= -MANT_LIMIT || total >= MANT_LIMIT {
        return None;
    }
    Some(total as i64)
}

// ── Fast RFC-4180 CSV Parser & Renderer ──────────────────────────────────────

fn csv_format_flags(raw: &[u8]) -> u8 {
    let mut flags = 0u8;
    let body = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        flags |= DAAP_FLAG_BOM;
        &raw[3..]
    } else {
        raw
    };
    if let Some(nl) = memchr::memchr(b'\n', body) {
        if nl > 0 && body[nl - 1] == b'\r' {
            flags |= DAAP_FLAG_CRLF;
        }
    }
    if body.ends_with(b"\n") {
        flags |= DAAP_FLAG_TRAILING_NL;
    }
    flags
}

/// Parse UTF-8 CSV bytes into `(header, columns)` with RFC-4180 strict quoting.
fn parse_csv_columns_rs(raw: &[u8]) -> Result<(Vec<String>, Vec<Vec<String>>), String> {
    let body = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &raw[3..]
    } else {
        raw
    };
    let text = std::str::from_utf8(body).map_err(|_| "Invalid UTF-8 CSV.".to_string())?;
    let b = text.as_bytes();
    let n = b.len();
    let mut pos = 0usize;

    let read_row = |pos: &mut usize, out: &mut Vec<String>| -> Result<bool, String> {
        out.clear();
        if *pos >= n {
            return Ok(false);
        }
        loop {
            if *pos < n && b[*pos] == b'"' {
                *pos += 1;
                let mut cell = String::new();
                let mut closed = false;
                while *pos < n {
                    if b[*pos] == b'"' {
                        *pos += 1;
                        if *pos < n && b[*pos] == b'"' {
                            cell.push('"');
                            *pos += 1;
                        } else {
                            closed = true;
                            break;
                        }
                    } else {
                        let s = *pos;
                        while *pos < n && b[*pos] != b'"' {
                            *pos += 1;
                        }
                        cell.push_str(&text[s..*pos]);
                    }
                }
                if !closed {
                    return Err("Unclosed CSV quote.".to_string());
                }
                out.push(cell);
                if *pos < n {
                    match b[*pos] {
                        b',' => {
                            *pos += 1;
                            continue;
                        }
                        b'\r' => {
                            *pos += 1;
                            if *pos < n && b[*pos] == b'\n' {
                                *pos += 1;
                            }
                            return Ok(true);
                        }
                        b'\n' => {
                            *pos += 1;
                            return Ok(true);
                        }
                        _ => return Err("Invalid character after closing CSV quote.".to_string()),
                    }
                } else {
                    return Ok(true);
                }
            } else {
                let s = *pos;
                while *pos < n {
                    let ch = b[*pos];
                    if ch == b',' || ch == b'\n' || ch == b'\r' {
                        break;
                    }
                    *pos += 1;
                }
                out.push(text[s..*pos].to_owned());
                if *pos < n {
                    match b[*pos] {
                        b',' => {
                            *pos += 1;
                            continue;
                        }
                        b'\r' => {
                            *pos += 1;
                            if *pos < n && b[*pos] == b'\n' {
                                *pos += 1;
                            }
                            return Ok(true);
                        }
                        b'\n' => {
                            *pos += 1;
                            return Ok(true);
                        }
                        _ => unreachable!(),
                    }
                } else {
                    return Ok(true);
                }
            }
        }
    };

    let mut row_buf: Vec<String> = Vec::with_capacity(96);
    if !read_row(&mut pos, &mut row_buf)? {
        return Err("Empty CSV.".to_string());
    }
    let header = row_buf.clone();
    let ncols = header.len();
    if ncols == 0 {
        return Err("Empty CSV header.".to_string());
    }
    let mut cols: Vec<Vec<String>> = (0..ncols).map(|_| Vec::new()).collect();
    while read_row(&mut pos, &mut row_buf)? {
        if row_buf.len() != ncols {
            return Err("Ragged CSV row.".to_string());
        }
        for (ci, val) in row_buf.drain(..).enumerate() {
            cols[ci].push(val);
        }
    }
    Ok((header, cols))
}

fn extract_base_hier_and_levels_rs(base_csv: &[u8]) -> Result<(Vec<String>, Vec<String>), String> {
    let (header, mut cols) = parse_csv_columns_rs(base_csv)?;
    let h_idx = header
        .iter()
        .position(|h| h == "hier_name")
        .ok_or_else(|| "Missing hier_name in base CSV.".to_string())?;
    let l_idx = header
        .iter()
        .position(|h| h == "level")
        .ok_or_else(|| "Missing level in base CSV.".to_string())?;
    let hiers = std::mem::take(&mut cols[h_idx]);
    let levels = std::mem::take(&mut cols[l_idx]);
    Ok((hiers, levels))
}

#[inline]
fn write_csv_field(out: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    let needs_quote = b.iter().any(|&c| c == b',' || c == b'"' || c == b'\n' || c == b'\r');
    if !needs_quote {
        out.extend_from_slice(b);
    } else {
        out.push(b'"');
        for &c in b {
            if c == b'"' {
                out.push(b'"');
                out.push(b'"');
            } else {
                out.push(c);
            }
        }
        out.push(b'"');
    }
}

fn render_csv_bytes_rs(header: &[String], cols: &[Vec<String>], flags: u8) -> Vec<u8> {
    let eol: &[u8] = if (flags & DAAP_FLAG_CRLF) != 0 {
        b"\r\n"
    } else {
        b"\n"
    };
    let row_count = cols.first().map(|c| c.len()).unwrap_or(0);
    let mut out: Vec<u8> = Vec::with_capacity(row_count.saturating_mul(header.len().saturating_mul(6)) + 256);
    if (flags & DAAP_FLAG_BOM) != 0 {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    for (ci, h) in header.iter().enumerate() {
        if ci > 0 {
            out.push(b',');
        }
        write_csv_field(&mut out, h);
    }
    out.extend_from_slice(eol);
    let ncols = cols.len();
    for r in 0..row_count {
        for ci in 0..ncols {
            if ci > 0 {
                out.push(b',');
            }
            write_csv_field(&mut out, &cols[ci][r]);
        }
        out.extend_from_slice(eol);
    }
    if (flags & DAAP_FLAG_TRAILING_NL) == 0 && out.ends_with(eol) {
        let new_len = out.len() - eol.len();
        out.truncate(new_len);
    }
    out
}

// ── Numeric Column Encode / Decode ───────────────────────────────────────────

fn encode_numeric_column_rs(
    values: &[String],
    deps: Option<&[(&[u8], &[i64])]>,
    need_parsed: bool,
) -> (Vec<u8>, Vec<u8>, Vec<i64>) {
    let n = values.len();
    let first = values.first().map(|s| s.as_str()).unwrap_or("");
    if n == 0 || values.iter().all(|v| v.as_str() == first) {
        let mut buf = Vec::with_capacity(1 + 4 + first.len());
        buf.push(COL_MODE_CONST);
        push_bytes_prefixed(&mut buf, first.as_bytes());
        if !need_parsed || n == 0 {
            return (buf, Vec::new(), Vec::new());
        }
        if first.is_empty() {
            return (buf, vec![TAG_BLANK; n], vec![0i64; n]);
        }
        if let Some((sc, mt)) = parse_canon_decimal(first) {
            return (buf, vec![sc; n], vec![mt; n]);
        }
        return (buf, vec![TAG_RAW_ESCAPE; n], vec![0i64; n]);
    }

    let mut tags = vec![0u8; n];
    let mut mants = if need_parsed { vec![0i64; n] } else { Vec::new() };
    let mut mant_stream = Vec::with_capacity(n * 2);
    let mut esc_stream = Vec::new();
    let use_delta = deps.is_some();

    for (i, s) in values.iter().enumerate() {
        if s.is_empty() {
            tags[i] = TAG_BLANK;
            continue;
        }
        let Some((scale, mant)) = parse_canon_decimal(s) else {
            tags[i] = TAG_RAW_ESCAPE;
            push_bytes_prefixed(&mut esc_stream, s.as_bytes());
            continue;
        };
        tags[i] = scale;
        if need_parsed {
            mants[i] = mant;
        }
        if let Some(d_slice) = deps {
            let delta = match expected_sum_mantissa(i, scale, d_slice) {
                Some(exp) => mant.checked_sub(exp).unwrap_or(mant),
                None => mant,
            };
            push_svarint(&mut mant_stream, delta);
        } else {
            push_svarint(&mut mant_stream, mant);
        }
    }

    let mut buf = Vec::with_capacity(1 + 16 + tags.len() + mant_stream.len() + esc_stream.len());
    buf.push(if use_delta { COL_MODE_DELTA_SUM } else { COL_MODE_DENSE });
    push_bytes_prefixed(&mut buf, &tags);
    push_bytes_prefixed(&mut buf, &mant_stream);
    push_bytes_prefixed(&mut buf, &esc_stream);
    (buf, if need_parsed { tags } else { Vec::new() }, mants)
}

fn decode_numeric_column_rs(
    data: &[u8],
    pos: &mut usize,
    row_count: usize,
    deps: Option<&[(&[u8], &[i64])]>,
    need_parsed: bool,
) -> Result<(Vec<String>, Vec<u8>, Vec<i64>), String> {
    if *pos >= data.len() {
        return Err("Truncated DAAP1 column header.".to_string());
    }
    let mode = data[*pos];
    *pos += 1;
    if mode == COL_MODE_CONST {
        let vb = read_bytes_slice(data, pos)?;
        let vs = std::str::from_utf8(vb)
            .map_err(|_| "Invalid UTF-8 in DAAP1 const column.".to_string())?
            .to_owned();
        let out = vec![vs.clone(); row_count];
        if !need_parsed {
            return Ok((out, Vec::new(), Vec::new()));
        }
        if vs.is_empty() {
            return Ok((out, vec![TAG_BLANK; row_count], vec![0i64; row_count]));
        }
        if let Some((sc, mt)) = parse_canon_decimal(&vs) {
            return Ok((out, vec![sc; row_count], vec![mt; row_count]));
        }
        return Ok((out, vec![TAG_RAW_ESCAPE; row_count], vec![0i64; row_count]));
    }
    if mode != COL_MODE_DENSE && mode != COL_MODE_DELTA_SUM {
        return Err("Unknown DAAP1 column mode.".to_string());
    }
    if mode == COL_MODE_DELTA_SUM && deps.is_none() {
        return Err("Missing dependency columns for DAAP1 delta-sum column.".to_string());
    }

    let tags_b = read_bytes_slice(data, pos)?;
    if tags_b.len() != row_count {
        return Err("DAAP1 column tag length mismatch.".to_string());
    }
    let mant_b = read_bytes_slice(data, pos)?;
    let esc_b = read_bytes_slice(data, pos)?;

    let mut mpos = 0usize;
    let mut epos = 0usize;
    let mut out: Vec<String> = Vec::with_capacity(row_count);
    let mut mants = if need_parsed { vec![0i64; row_count] } else { Vec::new() };
    let mut tmp = String::with_capacity(32);

    for i in 0..row_count {
        let tag = tags_b[i];
        if tag == TAG_BLANK {
            out.push(String::new());
            continue;
        }
        if tag == TAG_RAW_ESCAPE {
            let rb = read_bytes_slice(esc_b, &mut epos)?;
            let rs = std::str::from_utf8(rb)
                .map_err(|_| "Invalid UTF-8 in DAAP1 escape stream.".to_string())?
                .to_owned();
            out.push(rs);
            continue;
        }
        if tag > MAX_FIXED_SCALE {
            return Err("Invalid DAAP1 scale tag.".to_string());
        }
        let val = read_svar(mant_b, &mut mpos)?;
        let mant = if mode == COL_MODE_DELTA_SUM {
            match expected_sum_mantissa(i, tag, deps.unwrap()) {
                Some(exp) => exp
                    .checked_add(val)
                    .ok_or_else(|| "DAAP1 delta-sum overflow.".to_string())?,
                None => val,
            }
        } else {
            val
        };
        if need_parsed {
            mants[i] = mant;
        }
        tmp.clear();
        format_canon_decimal(tag, mant, &mut tmp);
        out.push(tmp.clone());
    }

    if mpos != mant_b.len() || epos != esc_b.len() {
        return Err("Trailing bytes in DAAP1 column stream.".to_string());
    }
    Ok((out, if need_parsed { tags_b.to_vec() } else { Vec::new() }, mants))
}

// ── Minimal Deterministic JSON Encoder & Parser for DAAP1 Meta ───────────────

fn push_json_str(out: &mut String, s: &str) {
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

fn push_json_str_list(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(out, s);
    }
    out.push(']');
}

fn build_meta_json(
    headers: &[String],
    row_count: usize,
    corner: Option<&[String]>,
    same_order: Option<bool>,
    enc_order: &[String],
) -> Vec<u8> {
    use std::fmt::Write;
    let mut s = String::with_capacity(2048);
    s.push_str("{\"headers\":");
    push_json_str_list(&mut s, headers);
    let _ = write!(&mut s, ",\"row_count\":{row_count},\"corner\":");
    if let Some(c) = corner {
        push_json_str_list(&mut s, c);
    } else {
        s.push_str("null");
    }
    if let Some(so) = same_order {
        let _ = write!(&mut s, ",\"same_order\":{}", if so { "true" } else { "false" });
    }
    s.push_str(",\"enc_order\":");
    push_json_str_list(&mut s, enc_order);
    s.push('}');
    s.into_bytes()
}

struct DaapMeta {
    headers: Vec<String>,
    row_count: usize,
    corner: Option<Vec<String>>,
    same_order: bool,
    enc_order: Vec<String>,
}

fn parse_meta_json(raw: &[u8]) -> Result<DaapMeta, String> {
    let text = std::str::from_utf8(raw).map_err(|_| "Corrupt DAAP1 metadata UTF-8.".to_string())?;
    let b = text.as_bytes();
    let n = b.len();
    let mut pos = 0usize;

    let skip_ws = |p: &mut usize| {
        while *p < n && matches!(b[*p], b' ' | b'\t' | b'\r' | b'\n') {
            *p += 1;
        }
    };
    let parse_str = |p: &mut usize| -> Result<String, String> {
        skip_ws(p);
        if *p >= n || b[*p] != b'"' {
            return Err("Expected JSON string in DAAP1 meta.".to_string());
        }
        *p += 1;
        let mut out = String::new();
        while *p < n {
            let c = b[*p];
            if c == b'"' {
                *p += 1;
                return Ok(out);
            }
            if c == b'\\' {
                *p += 1;
                if *p >= n {
                    return Err("Truncated JSON escape.".to_string());
                }
                match b[*p] {
                    b'"' => { out.push('"'); *p += 1; }
                    b'\\' => { out.push('\\'); *p += 1; }
                    b'/' => { out.push('/'); *p += 1; }
                    b'b' => { out.push('\x08'); *p += 1; }
                    b'f' => { out.push('\x0C'); *p += 1; }
                    b'n' => { out.push('\n'); *p += 1; }
                    b'r' => { out.push('\r'); *p += 1; }
                    b't' => { out.push('\t'); *p += 1; }
                    b'u' => {
                        *p += 1;
                        if *p + 4 > n {
                            return Err("Truncated \\u escape.".to_string());
                        }
                        let hex = std::str::from_utf8(&b[*p..*p + 4]).map_err(|_| "Invalid \\u".to_string())?;
                        let code = u32::from_str_radix(hex, 16).map_err(|_| "Invalid \\u hex".to_string())?;
                        *p += 4;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if *p + 6 > n || b[*p] != b'\\' || b[*p + 1] != b'u' {
                                return Err("Unpaired high surrogate in \\u escape.".to_string());
                            }
                            let hex2 = std::str::from_utf8(&b[*p + 2..*p + 6])
                                .map_err(|_| "Invalid \\u low surrogate".to_string())?;
                            let low = u32::from_str_radix(hex2, 16)
                                .map_err(|_| "Invalid \\u low surrogate hex".to_string())?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("Invalid low surrogate in \\u escape.".to_string());
                            }
                            *p += 6;
                            let scalar = 0x10000 + (((code - 0xD800) << 10) | (low - 0xDC00));
                            let ch = char::from_u32(scalar)
                                .ok_or_else(|| "Invalid surrogate scalar.".to_string())?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err("Unpaired low surrogate in \\u escape.".to_string());
                        } else {
                            let ch = char::from_u32(code)
                                .ok_or_else(|| "Invalid Unicode scalar in \\u escape.".to_string())?;
                            out.push(ch);
                        }
                    }
                    _ => return Err("Unsupported JSON escape.".to_string()),
                }
            } else {
                let s = *p;
                while *p < n && b[*p] != b'"' && b[*p] != b'\\' {
                    *p += 1;
                }
                out.push_str(&text[s..*p]);
            }
        }
        Err("Unterminated JSON string.".to_string())
    };
    let parse_str_array = |p: &mut usize| -> Result<Vec<String>, String> {
        skip_ws(p);
        if *p >= n || b[*p] != b'[' {
            return Err("Expected '[' in DAAP1 meta.".to_string());
        }
        *p += 1;
        let mut out = Vec::new();
        loop {
            skip_ws(p);
            if *p >= n {
                return Err("Unterminated JSON array.".to_string());
            }
            if b[*p] == b']' {
                *p += 1;
                return Ok(out);
            }
            out.push(parse_str(p)?);
            skip_ws(p);
            if *p < n && b[*p] == b',' {
                *p += 1;
                continue;
            }
            if *p < n && b[*p] == b']' {
                *p += 1;
                return Ok(out);
            }
            return Err("Expected ',' or ']' in JSON array.".to_string());
        }
    };

    skip_ws(&mut pos);
    if pos >= n || b[pos] != b'{' {
        return Err("Expected '{' in DAAP1 meta.".to_string());
    }
    pos += 1;
    let mut headers: Option<Vec<String>> = None;
    let mut row_count: Option<usize> = None;
    let mut corner: Option<Vec<String>> = None;
    let mut same_order = true;
    let mut enc_order: Option<Vec<String>> = None;

    loop {
        skip_ws(&mut pos);
        if pos >= n {
            return Err("Unterminated DAAP1 meta object.".to_string());
        }
        if b[pos] == b'}' {
            pos += 1;
            break;
        }
        let key = parse_str(&mut pos)?;
        skip_ws(&mut pos);
        if pos >= n || b[pos] != b':' {
            return Err("Expected ':' in DAAP1 meta.".to_string());
        }
        pos += 1;
        skip_ws(&mut pos);
        match key.as_str() {
            "headers" => headers = Some(parse_str_array(&mut pos)?),
            "enc_order" => enc_order = Some(parse_str_array(&mut pos)?),
            "corner" => {
                if pos + 4 <= n && &b[pos..pos + 4] == b"null" {
                    pos += 4;
                    corner = None;
                } else {
                    corner = Some(parse_str_array(&mut pos)?);
                }
            }
            "row_count" => {
                let s = pos;
                while pos < n && b[pos].is_ascii_digit() {
                    pos += 1;
                }
                let rc = text[s..pos]
                    .parse::<usize>()
                    .map_err(|_| "Invalid row_count in DAAP1 meta.".to_string())?;
                row_count = Some(rc);
            }
            "same_order" => {
                if pos + 4 <= n && &b[pos..pos + 4] == b"true" {
                    pos += 4;
                    same_order = true;
                } else if pos + 5 <= n && &b[pos..pos + 5] == b"false" {
                    pos += 5;
                    same_order = false;
                } else {
                    return Err("Invalid same_order bool in DAAP1 meta.".to_string());
                }
            }
            _ => return Err(format!("Unexpected key in DAAP1 meta: {key}")),
        }
        skip_ws(&mut pos);
        if pos < n && b[pos] == b',' {
            pos += 1;
            continue;
        }
        if pos < n && b[pos] == b'}' {
            pos += 1;
            break;
        }
        return Err("Expected ',' or '}' in DAAP1 meta.".to_string());
    }
    skip_ws(&mut pos);
    if pos != n {
        return Err("Trailing bytes in DAAP1 meta JSON.".to_string());
    }

    Ok(DaapMeta {
        headers: headers.ok_or_else(|| "Missing headers in DAAP1 meta.".to_string())?,
        row_count: row_count.ok_or_else(|| "Missing row_count in DAAP1 meta.".to_string())?,
        corner,
        same_order,
        enc_order: enc_order.ok_or_else(|| "Missing enc_order in DAAP1 meta.".to_string())?,
    })
}

fn column_encode_order(header: &[String], skip: &FxHashSet<&str>) -> Vec<String> {
    let hset: FxHashSet<&str> = header
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !skip.contains(s))
        .collect();
    let mut ordered = Vec::with_capacity(hset.len());
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    for &nm in INDEP_POWER_COLS {
        if hset.contains(nm) && seen.insert(nm) {
            ordered.push(nm.to_string());
        }
    }
    for h in header {
        let nm = h.as_str();
        if hset.contains(nm) && derived_deps(nm).is_none() && seen.insert(nm) {
            ordered.push(nm.to_string());
        }
    }
    for &(nm, _) in DERIVED_POWER_SUMS {
        if hset.contains(nm) && seen.insert(nm) {
            ordered.push(nm.to_string());
        }
    }
    ordered
}

fn decode_daap_internal(
    data: &[u8],
    max_uncompressed: usize,
    base_csv: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    if data.len() < DAAP_HEADER_SIZE || &data[0..8] != DAAP_MAGIC {
        return Err("Invalid DAAP1 magic header.".to_string());
    }
    let version = data[8];
    let mode = data[9];
    let codec = data[10];
    let flags = data[11];
    let declared_len = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
    if version != DAAP_VERSION || (mode != DAAP_MODE_STANDALONE && mode != DAAP_MODE_POWER_LAYER) {
        return Err("Unsupported DAAP1 format version or mode.".to_string());
    }
    if declared_len > max_uncompressed {
        return Err("FILE_TOO_LARGE".to_string());
    }
    if codec != DAAP_CODEC_ZLIB {
        return Err("FALLBACK_CODEC".to_string());
    }

    let body_limit = (max_uncompressed.saturating_mul(2).saturating_add(1_048_576)).min(512 * 1024 * 1024);
    let mut dec = ZlibDecoder::new(&data[DAAP_HEADER_SIZE..]);
    let mut raw_body = Vec::with_capacity(declared_len.min(body_limit));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("Corrupt DAAP1 zlib stream: {e}"))?;
        if n == 0 {
            break;
        }
        if raw_body.len() + n > body_limit {
            return Err("DAAP1 body exceeds decompression limit.".to_string());
        }
        raw_body.extend_from_slice(&buf[..n]);
    }
    if (dec.total_in() as usize) != data.len() - DAAP_HEADER_SIZE {
        return Err("Trailing bytes after DAAP1 zlib stream.".to_string());
    }
    if raw_body.len() < 4 {
        return Err("Truncated DAAP1 metadata length.".to_string());
    }
    let meta_len = u32::from_le_bytes([raw_body[0], raw_body[1], raw_body[2], raw_body[3]]) as usize;
    let mut pos = 4usize;
    if meta_len > raw_body.len().saturating_sub(pos) {
        return Err("Truncated DAAP1 metadata.".to_string());
    }
    let meta = parse_meta_json(&raw_body[pos..pos + meta_len])?;
    pos += meta_len;

    let row_count = meta.row_count;
    if row_count > declared_len {
        return Err("DAAP1 row_count exceeds declared CSV length.".to_string());
    }
    let mut col_map: FxHashMap<String, Vec<String>> = FxHashMap::default();
    if mode == DAAP_MODE_STANDALONE {
        let fc_bytes = read_bytes_slice(&raw_body, &mut pos)?;
        col_map.insert("hier_name".to_string(), decode_front_coded_vec(fc_bytes, row_count)?);
    } else {
        let base_b = base_csv.ok_or_else(|| "STORED_MISMATCH:Area base upload is required to decode a DAAP1 power-layer pack.".to_string())?;
        let (base_hiers, base_levels) = extract_base_hier_and_levels_rs(base_b)?;
        if base_hiers.len() != row_count {
            return Err("STORED_MISMATCH:Area base row count mismatch for DAAP1 power-layer pack.".to_string());
        }
        if meta.same_order {
            col_map.insert("hier_name".to_string(), base_hiers);
            col_map.insert("level".to_string(), base_levels);
        } else {
            let perm_b = read_bytes_slice(&raw_body, &mut pos)?;
            let mut ppos = 0usize;
            let mut cur: i64 = 0;
            let mut hiers = Vec::with_capacity(row_count);
            let mut levels = Vec::with_capacity(row_count);
            for _ in 0..row_count {
                cur += read_svar(perm_b, &mut ppos)?;
                if cur < 0 || (cur as usize) >= row_count {
                    return Err("Out-of-bounds DAAP1 row permutation.".to_string());
                }
                let ui = cur as usize;
                hiers.push(base_hiers[ui].clone());
                levels.push(base_levels[ui].clone());
            }
            if ppos != perm_b.len() {
                return Err("Trailing bytes in DAAP1 permutation stream.".to_string());
            }
            col_map.insert("hier_name".to_string(), hiers);
            col_map.insert("level".to_string(), levels);
        }
    }

    if let Some(ref corner) = meta.corner {
        if corner.len() != CORNER_COLS.len() {
            return Err("Corrupt DAAP1 corner header.".to_string());
        }
        for (ci, &cname) in CORNER_COLS.iter().enumerate() {
            col_map.insert(cname.to_string(), vec![corner[ci].clone(); row_count]);
        }
    }

    let mut parsed_cache: FxHashMap<String, (Vec<u8>, Vec<i64>)> = FxHashMap::default();
    for cname in &meta.enc_order {
        let deps_names = derived_deps(cname.as_str());
        let deps_refs: Option<Vec<(&[u8], &[i64])>> = deps_names.and_then(|dnames| {
            let mut v = Vec::with_capacity(dnames.len());
            for &dn in dnames {
                let entry = parsed_cache.get(dn)?;
                v.push((entry.0.as_slice(), entry.1.as_slice()));
            }
            Some(v)
        });
        let need_p = is_indep_power(cname.as_str()) || deps_names.is_some();
        let (col_vals, tags, mants) = decode_numeric_column_rs(
            &raw_body,
            &mut pos,
            row_count,
            deps_refs.as_deref(),
            need_p,
        )?;
        col_map.insert(cname.clone(), col_vals);
        if need_p {
            parsed_cache.insert(cname.clone(), (tags, mants));
        }
    }

    if pos != raw_body.len() {
        return Err("Trailing bytes in DAAP1 payload.".to_string());
    }

    let mut ordered_cols: Vec<Vec<String>> = Vec::with_capacity(meta.headers.len());
    for h in &meta.headers {
        let col = col_map
            .remove(h)
            .ok_or_else(|| format!("Missing column {h} in DAAP1 payload."))?;
        ordered_cols.push(col);
    }
    let csv_bytes = render_csv_bytes_rs(&meta.headers, &ordered_cols, flags);
    if csv_bytes.len() != declared_len {
        return Err("Decoded DAAP1 CSV byte length mismatch.".to_string());
    }
    Ok(csv_bytes)
}

fn encode_columns_parallel(
    enc_order: &[String],
    col_by_name: &FxHashMap<String, Vec<String>>,
    num_threads: usize,
) -> Result<Vec<u8>, String> {
    let eff = if num_threads == 0 {
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
    } else {
        num_threads.clamp(1, 32)
    };
    let pool = build_pool(eff)?;

    // Split into Stage 1 (independent columns, all parallel!) and Stage 2 (derived sum columns in dep order)
    let mut stage1_idxs: Vec<usize> = Vec::new();
    let mut stage2_idxs: Vec<usize> = Vec::new();
    for (idx, cname) in enc_order.iter().enumerate() {
        if derived_deps(cname.as_str()).is_some() {
            stage2_idxs.push(idx);
        } else {
            stage1_idxs.push(idx);
        }
    }

    let stage1_out: Vec<(usize, Vec<u8>, Vec<u8>, Vec<i64>)> = pool.install(|| {
        stage1_idxs
            .par_iter()
            .map(|&idx| {
                let cname = &enc_order[idx];
                let need_p = is_indep_power(cname.as_str());
                let (cb, tags, mants) = encode_numeric_column_rs(&col_by_name[cname], None, need_p);
                (idx, cb, tags, mants)
            })
            .collect()
    });

    let mut encoded_cols: Vec<Vec<u8>> = vec![Vec::new(); enc_order.len()];
    let mut parsed_cache: FxHashMap<String, (Vec<u8>, Vec<i64>)> = FxHashMap::default();
    for (idx, cb, tags, mants) in stage1_out {
        encoded_cols[idx] = cb;
        let cname = &enc_order[idx];
        if is_indep_power(cname.as_str()) {
            parsed_cache.insert(cname.clone(), (tags, mants));
        }
    }

    // Stage 2: derived columns (only 8 columns, fast; sequential so pwr_all_total_mw sees pwr_all_*_mw)
    for idx in stage2_idxs {
        let cname = &enc_order[idx];
        let deps_refs: Option<Vec<(&[u8], &[i64])>> = derived_deps(cname.as_str()).and_then(|dnames| {
            let mut v = Vec::with_capacity(dnames.len());
            for &dn in dnames {
                let entry = parsed_cache.get(dn)?;
                v.push((entry.0.as_slice(), entry.1.as_slice()));
            }
            Some(v)
        });
        let (cb, tags, mants) = encode_numeric_column_rs(&col_by_name[cname], deps_refs.as_deref(), true);
        encoded_cols[idx] = cb;
        parsed_cache.insert(cname.clone(), (tags, mants));
    }

    let tot_len: usize = encoded_cols.iter().map(|c| c.len()).sum();
    let mut out = Vec::with_capacity(tot_len);
    for c in encoded_cols {
        out.extend_from_slice(&c);
    }
    Ok(out)
}

#[pyfunction]
#[pyo3(signature = (original_csv_bytes, gzip_fallback = None, num_threads = 0))]
pub fn encode_daap_standalone_rs<'py>(
    py: Python<'py>,
    original_csv_bytes: &[u8],
    gzip_fallback: Option<&[u8]>,
    num_threads: usize,
) -> PyResult<Py<PyBytes>> {
    let orig = original_csv_bytes.to_vec();
    let gz_in = gzip_fallback.map(|b| b.to_vec());

    let out = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let gz = match gz_in {
                Some(g) => g,
                None => gzip_compress_deterministic(&orig, 6)?,
            };
            if orig.len() < 512 || orig.len() > u32::MAX as usize {
                return Ok(gz);
            }
            let flags = csv_format_flags(&orig);
            let Ok((header, cols)) = parse_csv_columns_rs(&orig) else {
                return Ok(gz);
            };
            let row_count = cols.first().map(|c| c.len()).unwrap_or(0);
            if row_count == 0 {
                return Ok(gz);
            }
            let mut col_by_name: FxHashMap<String, Vec<String>> = FxHashMap::default();
            for (h, c) in header.iter().zip(cols.into_iter()) {
                col_by_name.insert(h.clone(), c);
            }
            if !col_by_name.contains_key("hier_name") {
                return Ok(gz);
            }

            let mut skip_cols: FxHashSet<&str> = FxHashSet::default();
            skip_cols.insert("hier_name");
            let mut const_corner: Option<Vec<String>> = None;
            if CORNER_COLS.iter().all(|&c| col_by_name.contains_key(c)) {
                let c0: Vec<String> = CORNER_COLS.iter().map(|&c| col_by_name[c][0].clone()).collect();
                let all_const = CORNER_COLS
                    .iter()
                    .enumerate()
                    .all(|(ci, &c)| col_by_name[c].iter().all(|v| v == &c0[ci]));
                if all_const {
                    const_corner = Some(c0);
                    for &c in CORNER_COLS {
                        skip_cols.insert(c);
                    }
                }
            }

            let enc_order = column_encode_order(&header, &skip_cols);
            let meta_b = build_meta_json(&header, row_count, const_corner.as_deref(), None, &enc_order);

            let mut raw_body = Vec::with_capacity(orig.len() / 2);
            raw_body.extend_from_slice(&(meta_b.len() as u32).to_le_bytes());
            raw_body.extend_from_slice(&meta_b);

            let hier_slices: Vec<&[u8]> = col_by_name["hier_name"].iter().map(|s| s.as_bytes()).collect();
            let mut fc_buf = Vec::with_capacity(row_count * 16);
            encode_front_coded_uvar(&mut fc_buf, &hier_slices);
            push_bytes_prefixed(&mut raw_body, &fc_buf);

            let cols_buf = encode_columns_parallel(&enc_order, &col_by_name, num_threads)?;
            raw_body.extend_from_slice(&cols_buf);

            let comp_body = zlib_compress(&raw_body, 6)?;
            let mut framed = Vec::with_capacity(DAAP_HEADER_SIZE + comp_body.len());
            framed.extend_from_slice(DAAP_MAGIC);
            framed.push(DAAP_VERSION);
            framed.push(DAAP_MODE_STANDALONE);
            framed.push(DAAP_CODEC_ZLIB);
            framed.push(flags);
            framed.extend_from_slice(&(orig.len() as u32).to_le_bytes());
            framed.extend_from_slice(&comp_body);

            if framed.len() >= gz.len() {
                return Ok(gz);
            }
            // Exact in-Rust byte-for-byte round-trip verification (guarantees sha256 invariance)
            match decode_daap_internal(&framed, orig.len() + 64, None) {
                Ok(rt) if rt == orig => Ok(framed),
                _ => Ok(gz),
            }
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
#[pyo3(signature = (power_csv_bytes, base_csv_bytes, gzip_fallback = None, num_threads = 0))]
pub fn encode_daap_power_layer_rs<'py>(
    py: Python<'py>,
    power_csv_bytes: &[u8],
    base_csv_bytes: &[u8],
    gzip_fallback: Option<&[u8]>,
    num_threads: usize,
) -> PyResult<Py<PyBytes>> {
    let pwr = power_csv_bytes.to_vec();
    let base = base_csv_bytes.to_vec();
    let gz_in = gzip_fallback.map(|b| b.to_vec());

    let out = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let gz = match gz_in {
                Some(g) => g,
                None => gzip_compress_deterministic(&pwr, 6)?,
            };
            if pwr.len() < 512 || pwr.len() > u32::MAX as usize {
                return Ok(gz);
            }
            let flags = csv_format_flags(&pwr);
            let Ok((header, cols)) = parse_csv_columns_rs(&pwr) else {
                return Ok(gz);
            };
            let row_count = cols.first().map(|c| c.len()).unwrap_or(0);
            if row_count == 0 {
                return Ok(gz);
            }
            let mut col_by_name: FxHashMap<String, Vec<String>> = FxHashMap::default();
            for (h, c) in header.iter().zip(cols.into_iter()) {
                col_by_name.insert(h.clone(), c);
            }
            if !col_by_name.contains_key("hier_name") || !col_by_name.contains_key("level") {
                return Ok(gz);
            }
            let Ok((base_hiers, base_levels)) = extract_base_hier_and_levels_rs(&base) else {
                return Ok(gz);
            };
            if base_hiers.len() != row_count {
                return Ok(gz);
            }
            let pwr_hiers = &col_by_name["hier_name"];
            let pwr_levels = &col_by_name["level"];
            let same_order = pwr_hiers == &base_hiers && pwr_levels == &base_levels;
            let mut perm_stream: Vec<u8> = Vec::new();
            if !same_order {
                let mut base_idx: FxHashMap<&str, usize> = FxHashMap::default();
                base_idx.reserve(row_count);
                for (i, p) in base_hiers.iter().enumerate() {
                    base_idx.insert(p.as_str(), i);
                }
                let mut prev_i: i64 = 0;
                for r in 0..row_count {
                    let Some(&bidx) = base_idx.get(pwr_hiers[r].as_str()) else {
                        return Ok(gz);
                    };
                    if base_levels[bidx] != pwr_levels[r] {
                        return Ok(gz);
                    }
                    push_svarint(&mut perm_stream, (bidx as i64) - prev_i);
                    prev_i = bidx as i64;
                }
            }

            let mut skip_cols: FxHashSet<&str> = FxHashSet::default();
            skip_cols.insert("hier_name");
            skip_cols.insert("level");
            let mut const_corner: Option<Vec<String>> = None;
            if CORNER_COLS.iter().all(|&c| col_by_name.contains_key(c)) {
                let c0: Vec<String> = CORNER_COLS.iter().map(|&c| col_by_name[c][0].clone()).collect();
                let all_const = CORNER_COLS
                    .iter()
                    .enumerate()
                    .all(|(ci, &c)| col_by_name[c].iter().all(|v| v == &c0[ci]));
                if all_const {
                    const_corner = Some(c0);
                    for &c in CORNER_COLS {
                        skip_cols.insert(c);
                    }
                }
            }

            let enc_order = column_encode_order(&header, &skip_cols);
            let meta_b = build_meta_json(&header, row_count, const_corner.as_deref(), Some(same_order), &enc_order);

            let mut raw_body = Vec::with_capacity(pwr.len() / 2);
            raw_body.extend_from_slice(&(meta_b.len() as u32).to_le_bytes());
            raw_body.extend_from_slice(&meta_b);
            if !same_order {
                push_bytes_prefixed(&mut raw_body, &perm_stream);
            }

            let cols_buf = encode_columns_parallel(&enc_order, &col_by_name, num_threads)?;
            raw_body.extend_from_slice(&cols_buf);

            let comp_body = zlib_compress(&raw_body, 6)?;
            let mut framed = Vec::with_capacity(DAAP_HEADER_SIZE + comp_body.len());
            framed.extend_from_slice(DAAP_MAGIC);
            framed.push(DAAP_VERSION);
            framed.push(DAAP_MODE_POWER_LAYER);
            framed.push(DAAP_CODEC_ZLIB);
            framed.push(flags);
            framed.extend_from_slice(&(pwr.len() as u32).to_le_bytes());
            framed.extend_from_slice(&comp_body);

            if framed.len() >= gz.len() {
                return Ok(gz);
            }
            match decode_daap_internal(&framed, pwr.len() + 64, Some(&base)) {
                Ok(rt) if rt == pwr => Ok(framed),
                _ => Ok(gz),
            }
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

#[pyfunction]
#[pyo3(signature = (data, max_uncompressed_bytes, base_csv_bytes = None))]
pub fn decode_daap_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    max_uncompressed_bytes: usize,
    base_csv_bytes: Option<&[u8]>,
) -> PyResult<Py<PyBytes>> {
    let owned = data.to_vec();
    let base_owned = base_csv_bytes.map(|b| b.to_vec());
    let decoded = py
        .allow_threads(|| decode_daap_internal(&owned, max_uncompressed_bytes, base_owned.as_deref()))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &decoded).unbind())
}
