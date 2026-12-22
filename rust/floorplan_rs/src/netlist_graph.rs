//! High-throughput Rust `DAFPNETL` v2 + Bounded-Depth Overlay decoder and compact CSR `RsNetlistGraph`.
//!
//! Eliminates:
//! 1. Pure-Python `NLC2` chunk decoding, varint/front-coding loops, and serial SHA-256/zlib inflate on OA.
//! 2. Massive 1-2+ GiB Python `_net_drivers`/`_net_loads` 5-tuple lists and 5M Python `str` lists.
//! 3. Multi-million-string pure-Python `search()` and `resolve_object()` linear fallback scans.

use flate2::read::ZlibDecoder;
use memmap2::Mmap;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::Path;

use crate::net_overlay::{check_tombstoned, read_svarint, read_uvarint};
use crate::util::{build_pool, sha256_hex};

const NGSC_MAGIC: &[u8; 8] = b"NGSC0001";
const NGSC_FOOTER: &[u8; 8] = b"NGSCEND1";

const NETLIST_MAGIC: &[u8; 8] = b"DAFPNETL";
const NETLIST_VERSION: u16 = 2;
const NETLIST_ARTIFACT_TYPE_PART: u16 = 2;
const NLC2_MAGIC: &[u8; 4] = b"NLC2";
const NLC2_VERSION: u16 = 2;
const CDC_FLAG_HAS_COORDS: u16 = 1;
const CDC_FLAG_HAS_PIN_OFFSETS: u16 = 2;
const NET_FLAG_CLOCK: u8 = 1;
const NET_FLAG_CONST_SHIFT: u8 = 1;
const MAX_NETLIST_PART_RAW: usize = 128 * 1024 * 1024;

const PIN_DIR_INPUT: u8 = 1;
const PIN_DIR_OUTPUT: u8 = 2;
const PIN_DIR_INOUT: u8 = 3;

const PIN_ROLE_DATA_IN: u8 = 1;
const PIN_ROLE_DATA_OUT: u8 = 2;
const PIN_ROLE_INOUT: u8 = 9;

#[inline]
fn code_to_pin_dir(code: u8) -> &'static str {
    match code {
        1 => "INPUT",
        2 => "OUTPUT",
        3 => "INOUT",
        _ => "UNKNOWN",
    }
}

#[inline]
fn code_to_pin_role(code: u8) -> &'static str {
    match code {
        1 => "DATA_IN",
        2 => "DATA_OUT",
        3 => "CLOCK",
        4 => "SELECT",
        5 => "ENABLE",
        6 => "RESET",
        7 => "SET",
        8 => "TIE",
        9 => "INOUT",
        _ => "UNKNOWN",
    }
}

#[inline]
fn code_to_logic_kind(code: u8) -> &'static str {
    match code {
        1 => "FF",
        2 => "LATCH",
        3 => "ICG",
        4 => "MUX",
        5 => "BUF",
        6 => "INV",
        7 => "AND",
        8 => "NAND",
        9 => "OR",
        10 => "NOR",
        11 => "XOR",
        12 => "XNOR",
        13 => "TIE_HI",
        14 => "TIE_LO",
        15 => "MACRO",
        16 => "COMBO",
        17 => "PORT_IN",
        18 => "PORT_OUT",
        19 => "PORT_INOUT",
        20 => "BUF_CHAIN",
        _ => "UNKNOWN",
    }
}

#[inline]
fn dequant_u16(q: u16, lo: f64, hi: f64) -> f32 {
    if hi <= lo {
        lo as f32
    } else {
        (lo + (q as f64) * (hi - lo) / 65535.0) as f32
    }
}

fn zlib_inflate_netlist(comp: &[u8]) -> Result<Vec<u8>, String> {
    let mut dec = ZlibDecoder::new(comp);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(MAX_NETLIST_PART_RAW));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec.read(&mut buf).map_err(|e| format!("DAFPNETL zlib error: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len() + n > MAX_NETLIST_PART_RAW {
            return Err("DAFPNETL part exceeds raw size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

const MAX_NETLIST_TABLE_LEN: usize = 4_000_000;

fn read_interleaved_str_table(data: &[u8], pos: &mut usize) -> Result<Vec<String>, String> {
    let cnt = usize::try_from(read_uvarint(data, pos)?)
        .map_err(|_| "DAFPNETL string table count overflow.".to_string())?;
    if cnt > MAX_NETLIST_TABLE_LEN || cnt > data.len().saturating_sub(*pos) {
        return Err("Corrupt DAFPNETL string table count.".to_string());
    }
    let mut out = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        let l = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Truncated DAFPNETL string table.".to_string())?;
        if l > data.len().saturating_sub(*pos) {
            return Err("Truncated DAFPNETL string table.".to_string());
        }
        let s = std::str::from_utf8(&data[*pos..*pos + l])
            .map_err(|e| format!("Invalid UTF-8 in DAFPNETL string table: {e}"))?
            .to_owned();
        *pos += l;
        out.push(s);
    }
    Ok(out)
}

fn read_front_coded_str_list(data: &[u8], pos: &mut usize, count: usize) -> Result<Vec<String>, String> {
    if count > MAX_NETLIST_TABLE_LEN || count > data.len().saturating_sub(*pos) / 2 {
        return Err("Corrupt front-coded strings in DAFPNETL chunk.".to_string());
    }
    let mut out = Vec::with_capacity(count);
    let mut prev: Vec<u8> = Vec::with_capacity(128);
    for _ in 0..count {
        let lcp = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Corrupt front-coded strings in DAFPNETL chunk.".to_string())?;
        let slen = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Corrupt front-coded strings in DAFPNETL chunk.".to_string())?;
        if lcp > prev.len() || slen > data.len().saturating_sub(*pos) {
            return Err("Corrupt front-coded strings in DAFPNETL chunk.".to_string());
        }
        prev.truncate(lcp);
        prev.extend_from_slice(&data[*pos..*pos + slen]);
        *pos += slen;
        let s = std::str::from_utf8(&prev)
            .map_err(|e| format!("Invalid UTF-8 in DAFPNETL front-coded string: {e}"))?
            .to_owned();
        out.push(s);
    }
    Ok(out)
}

struct DecodedCdcPart {
    has_coords: bool,
    has_pin_offsets: bool,
    local_masters: Vec<String>,
    local_pins: Vec<String>,
    local_insts: Vec<String>,
    inst_master_ids: Vec<u32>,
    inst_logic_kinds: Vec<u8>,
    inst_x_q: Vec<u16>,
    inst_y_q: Vec<u16>,
    // Filtered live nets only
    net_names: Vec<String>,
    net_flags: Vec<u8>,
    net_conn_offsets: Vec<u32>,
    conn_local_inst: Vec<u32>,
    conn_local_pin: Vec<u32>,
    conn_dir_role: Vec<u8>,
    conn_dx_q: Vec<i32>,
    conn_dy_q: Vec<i32>,
    // Bitset of which local_insts are actually referenced by a live net (when overlay tombstone active)
    live_inst_mask: Option<Vec<u8>>,
}

struct CdcPartSpec {
    frame: Vec<u8>,
    expected_sha: String,
    tomb_bitset: Option<Vec<u8>>,
    tomb_offset: usize,
}

fn decode_one_cdc_part(spec: &CdcPartSpec) -> Result<DecodedCdcPart, String> {
    let actual_sha = sha256_hex(&spec.frame);
    if actual_sha != spec.expected_sha {
        let short_sha: String = spec.expected_sha.chars().take(12).collect();
        return Err(format!("Checksum mismatch for netlist part {short_sha}."));
    }
    if spec.frame.len() < 16 {
        return Err("Netlist pack frame is truncated.".to_string());
    }
    if &spec.frame[0..8] != NETLIST_MAGIC {
        return Err("Invalid netlist pack magic header.".to_string());
    }
    let fver = u16::from_le_bytes([spec.frame[8], spec.frame[9]]);
    let atype = u16::from_le_bytes([spec.frame[10], spec.frame[11]]);
    let blen = u32::from_le_bytes([spec.frame[12], spec.frame[13], spec.frame[14], spec.frame[15]]) as usize;
    if fver != NETLIST_VERSION || atype != NETLIST_ARTIFACT_TYPE_PART || 16 + blen != spec.frame.len() {
        return Err("Invalid DAFPNETL part frame header.".to_string());
    }
    let raw = zlib_inflate_netlist(&spec.frame[16..])?;
    if raw.len() < 20 || &raw[0..4] != NLC2_MAGIC {
        return Err("Invalid DAFPNETL CDC chunk body header.".to_string());
    }
    let cver = u16::from_le_bytes([raw[4], raw[5]]);
    if cver != NLC2_VERSION {
        return Err(format!("Unsupported NLC2 chunk version {cver}."));
    }
    let cflags = u16::from_le_bytes([raw[6], raw[7]]);
    let net_count = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize;
    let inst_count = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]) as usize;
    let conn_count = u32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]) as usize;
    if net_count > raw.len() || inst_count > raw.len() || conn_count > raw.len() {
        return Err("Corrupt DAFPNETL chunk header counts.".to_string());
    }
    let has_coords = (cflags & CDC_FLAG_HAS_COORDS) != 0;
    let has_pin_offsets = (cflags & CDC_FLAG_HAS_PIN_OFFSETS) != 0;
    let mut pos = 20usize;

    let local_masters = read_interleaved_str_table(&raw, &mut pos)?;
    let local_pins = read_interleaved_str_table(&raw, &mut pos)?;
    let local_insts = read_front_coded_str_list(&raw, &mut pos, inst_count)?;
    let mut inst_master_ids = Vec::with_capacity(inst_count);
    for _ in 0..inst_count {
        inst_master_ids.push(read_uvarint(&raw, &mut pos)? as u32);
    }
    if inst_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL instance logic kinds.".to_string());
    }
    let inst_logic_kinds = raw[pos..pos + inst_count].to_vec();
    pos += inst_count;

    let mut inst_x_q = Vec::new();
    let mut inst_y_q = Vec::new();
    if has_coords {
        let coord_bytes = inst_count
            .checked_mul(4)
            .ok_or_else(|| "Truncated DAFPNETL instance coordinates.".to_string())?;
        if coord_bytes > raw.len().saturating_sub(pos) {
            return Err("Truncated DAFPNETL instance coordinates.".to_string());
        }
        inst_x_q.reserve(inst_count);
        for i in 0..inst_count {
            let o = pos + i * 2;
            inst_x_q.push(u16::from_le_bytes([raw[o], raw[o + 1]]));
        }
        pos += inst_count * 2;
        inst_y_q.reserve(inst_count);
        for i in 0..inst_count {
            let o = pos + i * 2;
            inst_y_q.push(u16::from_le_bytes([raw[o], raw[o + 1]]));
        }
        pos += inst_count * 2;
    }

    let raw_net_names = read_front_coded_str_list(&raw, &mut pos, net_count)?;
    if net_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL net flags.".to_string());
    }
    let raw_net_flags = &raw[pos..pos + net_count];
    pos += net_count;

    let mut net_conn_counts = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        let c = usize::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection count overflow.".to_string())?;
        net_conn_counts.push(c);
    }
    let mut conn_inst_deltas = Vec::with_capacity(conn_count);
    for _ in 0..conn_count {
        let d = usize::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection instance delta overflow.".to_string())?;
        conn_inst_deltas.push(d);
    }
    let mut conn_pin_ids = Vec::with_capacity(conn_count);
    for _ in 0..conn_count {
        let pid = u32::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection pin index out of range.".to_string())?;
        if (pid as usize) >= local_pins.len() {
            return Err("DAFPNETL connection pin index out of range.".to_string());
        }
        conn_pin_ids.push(pid);
    }
    if conn_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL connection dir/roles.".to_string());
    }
    let raw_dir_roles = &raw[pos..pos + conn_count];
    pos += conn_count;

    let mut raw_dx_q: Vec<i32> = Vec::new();
    let mut raw_dy_q: Vec<i32> = Vec::new();
    if has_pin_offsets {
        raw_dx_q.reserve(conn_count);
        for _ in 0..conn_count {
            raw_dx_q.push(read_svarint(&raw, &mut pos)? as i32);
        }
        raw_dy_q.reserve(conn_count);
        for _ in 0..conn_count {
            raw_dy_q.push(read_svarint(&raw, &mut pos)? as i32);
        }
    }

    let tomb = spec.tomb_bitset.as_deref();
    let has_tomb = tomb.is_some();
    let mut live_inst_mask = if has_tomb { Some(vec![0u8; inst_count]) } else { None };
    let mut net_names = Vec::with_capacity(net_count);
    let mut net_flags = Vec::with_capacity(net_count);
    let mut net_conn_offsets = Vec::with_capacity(net_count + 1);
    net_conn_offsets.push(0u32);
    let mut conn_local_inst = Vec::with_capacity(conn_count);
    let mut conn_local_pin = Vec::with_capacity(conn_count);
    let mut conn_dir_role = Vec::with_capacity(conn_count);
    let mut conn_dx_q = if has_pin_offsets { Vec::with_capacity(conn_count) } else { Vec::new() };
    let mut conn_dy_q = if has_pin_offsets { Vec::with_capacity(conn_count) } else { Vec::new() };

    let mut cursor = 0usize;
    for (ni, nname) in raw_net_names.into_iter().enumerate() {
        let ccnt = net_conn_counts[ni];
        if ccnt > conn_count.saturating_sub(cursor) {
            return Err("DAFPNETL connection count overflow.".to_string());
        }
        if check_tombstoned(tomb, spec.tomb_offset + ni) {
            cursor += ccnt;
            continue;
        }
        net_names.push(nname);
        net_flags.push(raw_net_flags[ni]);
        let mut acc = 0usize;
        for k in 0..ccnt {
            let ci = cursor + k;
            acc = acc
                .checked_add(conn_inst_deltas[ci])
                .ok_or_else(|| "DAFPNETL connection instance index out of range.".to_string())?;
            if acc >= inst_count {
                return Err("DAFPNETL connection instance index out of range.".to_string());
            }
            if let Some(ref mut lim) = live_inst_mask {
                lim[acc] = 1;
            }
            conn_local_inst.push(acc as u32);
            conn_local_pin.push(conn_pin_ids[ci]);
            conn_dir_role.push(raw_dir_roles[ci]);
            if has_pin_offsets {
                conn_dx_q.push(raw_dx_q[ci]);
                conn_dy_q.push(raw_dy_q[ci]);
            }
        }
        net_conn_offsets.push(conn_local_inst.len() as u32);
        cursor += ccnt;
    }
    if cursor != conn_count {
        return Err("DAFPNETL connection count sum mismatch.".to_string());
    }

    Ok(DecodedCdcPart {
        has_coords,
        has_pin_offsets,
        local_masters,
        local_pins,
        local_insts,
        inst_master_ids,
        inst_logic_kinds,
        inst_x_q,
        inst_y_q,
        net_names,
        net_flags,
        net_conn_offsets,
        conn_local_inst,
        conn_local_pin,
        conn_dir_role,
        conn_dx_q,
        conn_dy_q,
        live_inst_mask,
    })
}

/// Simple case-insensitive fnmatch glob matcher (`*`, `?`, `[...]`) matching Python `fnmatchcase(s.lower(), pat)`.
fn glob_match_ascii_lower(text_low: &[u8], pat_low: &[u8]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text_low.len();
    let plen = pat_low.len();

    while ti < tlen {
        if pi < plen && pat_low[pi] == b'*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat_low[pi] == b'?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat_low[pi] == b'[' {
            // Find closing `]` (Python fnmatch only negates `[!...]`, NOT `[^...]`)
            let mut j = pi + 1;
            let negate = j < plen && pat_low[j] == b'!';
            if negate {
                j += 1;
            }
            if j < plen && pat_low[j] == b']' {
                j += 1;
            }
            while j < plen && pat_low[j] != b']' {
                j += 1;
            }
            if j >= plen {
                // Literal '['
                if text_low[ti] == b'[' {
                    ti += 1;
                    pi += 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            } else {
                let ch = text_low[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat_low[k + 1] == b'-' {
                        if ch >= pat_low[k] && ch <= pat_low[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat_low[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if negate {
                    matched = !matched;
                }
                if matched {
                    ti += 1;
                    pi = j + 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            }
        } else if pi < plen && text_low[ti] == pat_low[pi] {
            ti += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < plen && pat_low[pi] == b'*' {
        pi += 1;
    }
    pi == plen
}

fn glob_match_chars(text_low: &[char], pat_low: &[char]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text_low.len();
    let plen = pat_low.len();

    while ti < tlen {
        if pi < plen && pat_low[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat_low[pi] == '?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat_low[pi] == '[' {
            let mut j = pi + 1;
            let negate = j < plen && pat_low[j] == '!';
            if negate {
                j += 1;
            }
            if j < plen && pat_low[j] == ']' {
                j += 1;
            }
            while j < plen && pat_low[j] != ']' {
                j += 1;
            }
            if j >= plen {
                if text_low[ti] == '[' {
                    ti += 1;
                    pi += 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            } else {
                let ch = text_low[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat_low[k + 1] == '-' {
                        if ch >= pat_low[k] && ch <= pat_low[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat_low[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if negate {
                    matched = !matched;
                }
                if matched {
                    ti += 1;
                    pi = j + 1;
                } else if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            }
        } else if pi < plen && text_low[ti] == pat_low[pi] {
            ti += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < plen && pat_low[pi] == '*' {
        pi += 1;
    }
    pi == plen
}

#[inline]
fn match_ci(name: &str, pat_low: &str, pat_chars: Option<&[char]>, use_glob: bool) -> bool {
    if name.is_ascii() && pat_low.is_ascii() {
        let low = name.to_ascii_lowercase();
        if use_glob {
            glob_match_ascii_lower(low.as_bytes(), pat_low.as_bytes())
        } else {
            low.contains(pat_low)
        }
    } else {
        let low = name.to_lowercase();
        if use_glob {
            let tchars: Vec<char> = low.chars().collect();
            if let Some(pchars) = pat_chars {
                glob_match_chars(&tchars, pchars)
            } else {
                let pchars: Vec<char> = pat_low.chars().collect();
                glob_match_chars(&tchars, &pchars)
            }
        } else {
            low.contains(pat_low)
        }
    }
}

fn write_u64_le<W: Write>(w: &mut W, v: u64) -> Result<(), String> {
    w.write_all(&v.to_le_bytes()).map_err(|e| format!("NGSC write error: {e}"))
}

fn write_str_vec<W: Write>(w: &mut W, items: &[String]) -> Result<(), String> {
    let total_bytes: u64 = items.iter().map(|s| s.len() as u64).sum();
    write_u64_le(w, items.len() as u64)?;
    write_u64_le(w, total_bytes)?;
    let mut off = 0u64;
    write_u64_le(w, 0)?;
    for s in items {
        off += s.len() as u64;
        write_u64_le(w, off)?;
    }
    for s in items {
        w.write_all(s.as_bytes()).map_err(|e| format!("NGSC write error: {e}"))?;
    }
    Ok(())
}

fn write_u8_vec<W: Write>(w: &mut W, items: &[u8]) -> Result<(), String> {
    write_u64_le(w, items.len() as u64)?;
    w.write_all(items).map_err(|e| format!("NGSC write error: {e}"))
}

fn write_i8_vec<W: Write>(w: &mut W, items: &[i8]) -> Result<(), String> {
    write_u64_le(w, items.len() as u64)?;
    let mut buf = [0u8; 4096];
    for chunk in items.chunks(4096) {
        for (i, &v) in chunk.iter().enumerate() {
            buf[i] = v as u8;
        }
        w.write_all(&buf[..chunk.len()]).map_err(|e| format!("NGSC write error: {e}"))?;
    }
    Ok(())
}

fn write_u32_vec<W: Write>(w: &mut W, items: &[u32]) -> Result<(), String> {
    write_u64_le(w, items.len() as u64)?;
    let mut buf = [0u8; 16384];
    for chunk in items.chunks(4096) {
        for (i, &v) in chunk.iter().enumerate() {
            buf[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        w.write_all(&buf[..chunk.len() * 4]).map_err(|e| format!("NGSC write error: {e}"))?;
    }
    Ok(())
}

fn write_f32_vec<W: Write>(w: &mut W, items: &[f32]) -> Result<(), String> {
    write_u64_le(w, items.len() as u64)?;
    let mut buf = [0u8; 16384];
    for chunk in items.chunks(4096) {
        for (i, &v) in chunk.iter().enumerate() {
            buf[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        w.write_all(&buf[..chunk.len() * 4]).map_err(|e| format!("NGSC write error: {e}"))?;
    }
    Ok(())
}

#[inline]
fn read_u64_le(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    if 8 > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC snapshot header/count.".to_string());
    }
    let v = u64::from_le_bytes(data[*pos..*pos + 8].try_into().unwrap());
    *pos += 8;
    Ok(v)
}

fn read_str_vec(data: &[u8], pos: &mut usize) -> Result<Vec<String>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC string count overflow.".to_string())?;
    let total_bytes =
        usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC string blob overflow.".to_string())?;
    let off_bytes = (cnt + 1)
        .checked_mul(8)
        .ok_or_else(|| "NGSC string offset table overflow.".to_string())?;
    if off_bytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC string offsets.".to_string());
    }
    let off_slice = &data[*pos..*pos + off_bytes];
    *pos += off_bytes;
    if total_bytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC string blob.".to_string());
    }
    let blob = std::str::from_utf8(&data[*pos..*pos + total_bytes])
        .map_err(|e| format!("Invalid UTF-8 in NGSC string blob: {e}"))?;
    *pos += total_bytes;

    let mut offsets = Vec::with_capacity(cnt + 1);
    for ch in off_slice.chunks_exact(8) {
        let o = usize::try_from(u64::from_le_bytes(ch.try_into().unwrap()))
            .map_err(|_| "NGSC string offset overflow.".to_string())?;
        if o > total_bytes {
            return Err("NGSC string offset out of bounds.".to_string());
        }
        offsets.push(o);
    }
    for i in 0..cnt {
        if offsets[i] > offsets[i + 1] || !blob.is_char_boundary(offsets[i]) {
            return Err("Corrupt NGSC string boundary.".to_string());
        }
    }
    if cnt >= 64_000 {
        let out: Vec<String> = (0..cnt)
            .into_par_iter()
            .map(|i| blob[offsets[i]..offsets[i + 1]].to_owned())
            .collect();
        Ok(out)
    } else {
        let mut out = Vec::with_capacity(cnt);
        for i in 0..cnt {
            out.push(blob[offsets[i]..offsets[i + 1]].to_owned());
        }
        Ok(out)
    }
}

fn read_u8_vec(data: &[u8], pos: &mut usize) -> Result<Vec<u8>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC u8 count overflow.".to_string())?;
    if cnt > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC u8 vector.".to_string());
    }
    let out = data[*pos..*pos + cnt].to_vec();
    *pos += cnt;
    Ok(out)
}

fn read_i8_vec(data: &[u8], pos: &mut usize) -> Result<Vec<i8>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC i8 count overflow.".to_string())?;
    if cnt > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC i8 vector.".to_string());
    }
    let out: Vec<i8> = data[*pos..*pos + cnt].iter().map(|&b| b as i8).collect();
    *pos += cnt;
    Ok(out)
}

fn read_u32_vec(data: &[u8], pos: &mut usize) -> Result<Vec<u32>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC u32 count overflow.".to_string())?;
    let nbytes = cnt.checked_mul(4).ok_or_else(|| "NGSC u32 byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC u32 vector.".to_string());
    }
    let out: Vec<u32> = data[*pos..*pos + nbytes]
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    *pos += nbytes;
    Ok(out)
}

fn read_f32_vec(data: &[u8], pos: &mut usize) -> Result<Vec<f32>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?).map_err(|_| "NGSC f32 count overflow.".to_string())?;
    let nbytes = cnt.checked_mul(4).ok_or_else(|| "NGSC f32 byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC f32 vector.".to_string());
    }
    let out: Vec<f32> = data[*pos..*pos + nbytes]
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    *pos += nbytes;
    Ok(out)
}

/// Compact Rust CSR graph decoded directly from `DAFPNETL` v2 single-layer or overlay parts.
#[pyclass]
pub struct RsNetlistGraph {
    masters: Vec<String>,
    pin_names: Vec<String>,
    hierarchies: Vec<String>,
    inst_names: Vec<String>,
    net_names: Vec<String>,
    sorted_net_prefix_len: usize,
    extra_net_index: FxHashMap<String, usize>,
    port_names: Vec<String>,
    port_dirs: Vec<u8>,
    port_nets: Vec<u32>,
    port_x_um: Vec<f32>,
    port_y_um: Vec<f32>,
    inst_master_ids: Vec<u32>,
    inst_logic_kinds: Vec<u8>,
    inst_hier_ids: Vec<u32>,
    inst_x_um: Vec<f32>,
    inst_y_um: Vec<f32>,
    has_coords: bool,
    // CSR: inst -> pins
    inst_pin_offsets: Vec<u32>,
    inst_pin_name_ids: Vec<u32>,
    inst_pin_dir_roles: Vec<u8>,
    inst_pin_net_ids: Vec<u32>,
    // Net metadata
    net_const_vals: Vec<i8>,
    net_is_clock: Vec<u8>,
    // Compact CSR: net -> drivers & net -> loads
    // node_tagged: bit 31 = is_port, bits 0..30 = node_id (port_id or inst_id)
    net_drv_offsets: Vec<u32>,
    net_drv_node: Vec<u32>,
    net_drv_pin_id: Vec<u32>,
    net_drv_dir_role: Vec<u8>,
    net_ld_offsets: Vec<u32>,
    net_ld_node: Vec<u32>,
    net_ld_pin_id: Vec<u32>,
    net_ld_dir_role: Vec<u8>,
    // Pin offsets (sparse, macro pins)
    pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)>,
    port_index: FxHashMap<String, u32>,
    pin_name_to_id: FxHashMap<String, u32>,
}

#[pymethods]
impl RsNetlistGraph {
    /// Decode single-layer or bounded-depth overlay `DAFPNETL` v2 CDC parts in Rayon parallel into compact CSR.
    #[staticmethod]
    #[pyo3(signature = (cdc_part_specs, orphan_rows, ports, die_bbox_um, has_coords, is_overlay, num_threads))]
    fn decode_from_parts_rs(
        py: Python<'_>,
        cdc_part_specs: &Bound<'_, PyList>,
        orphan_rows: Vec<(String, String, u8, f32, f32)>,
        ports: Vec<(String, u8, String, f32, f32)>,
        die_bbox_um: Option<(f64, f64, f64, f64)>,
        has_coords: bool,
        is_overlay: bool,
        num_threads: usize,
    ) -> PyResult<Self> {
        let mut specs: Vec<CdcPartSpec> = Vec::with_capacity(cdc_part_specs.len());
        for item in cdc_part_specs.iter() {
            let fb: Py<PyBytes> = item.get_item(0)?.extract()?;
            let expected_sha: String = item.get_item(1)?.extract()?;
            let tomb_bitset: Option<Vec<u8>> = item
                .get_item(2)?
                .extract::<Option<Py<PyBytes>>>()?
                .map(|b| b.as_bytes(py).to_vec());
            let tomb_offset: usize = item.get_item(3)?.extract()?;
            let _is_top: bool = item.get_item(4)?.extract()?;
            specs.push(CdcPartSpec {
                frame: fb.as_bytes(py).to_vec(),
                expected_sha,
                tomb_bitset,
                tomb_offset,
            });
        }

        let built = py
            .allow_threads(|| -> Result<RsNetlistGraph, String> {
                let (x0, y0, x1, y1) = die_bbox_um.unwrap_or((0.0, 0.0, 1.0, 1.0));
                let scale_x = (x1 - x0).max(1e-6) / 65535.0;
                let scale_y = (y1 - y0).max(1e-6) / 65535.0;

                let eff = if num_threads == 0 {
                    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
                } else {
                    num_threads.clamp(1, 32)
                };
                let pool = if eff > 1 { Some(build_pool(eff)?) } else { None };
                let mut decoded_parts: Vec<DecodedCdcPart> = if specs.len() <= 1 || pool.is_none() {
                    specs.iter().map(decode_one_cdc_part).collect::<Result<Vec<_>, _>>()?
                } else {
                    pool.as_ref()
                        .unwrap()
                        .install(|| specs.par_iter().map(decode_one_cdc_part).collect::<Result<Vec<_>, _>>())?
                };

                // 1. Canonical sorted masters FIRST (tiny table ~1k entries -> avoids cloning 2M+ master strings!)
                let mut master_set: FxHashMap<String, u32> = FxHashMap::default();
                master_set.insert(String::new(), 0);
                for ch in &decoded_parts {
                    for m in &ch.local_masters {
                        if !master_set.contains_key(m) {
                            master_set.insert(m.clone(), 0);
                        }
                    }
                }
                for (_, mname, _, _, _) in &orphan_rows {
                    if !master_set.contains_key(mname) {
                        master_set.insert(mname.clone(), 0);
                    }
                }
                let mut masters: Vec<String> = master_set.into_keys().collect();
                masters.sort_unstable();
                let mut master_to_id: FxHashMap<&str, u32> = FxHashMap::default();
                master_to_id.reserve(masters.len());
                for (i, m) in masters.iter().enumerate() {
                    master_to_id.insert(m.as_str(), i as u32);
                }
                let empty_master_id = master_to_id[""];
                let part_master_maps: Vec<Vec<u32>> = decoded_parts
                    .iter()
                    .map(|ch| {
                        ch.local_masters
                            .iter()
                            .map(|m| master_to_id.get(m.as_str()).copied().unwrap_or(empty_master_id))
                            .collect()
                    })
                    .collect();

                // 2. Collect unique live instances across all parts & orphans with pre-reserved capacity & u32 master_id
                let est_insts: usize = decoded_parts.iter().map(|c| c.local_insts.len()).sum::<usize>() + orphan_rows.len();
                let mut inst_info: FxHashMap<String, (u32, u8, f32, f32)> = FxHashMap::default();
                inst_info.reserve(est_insts);
                for (pi, ch) in decoded_parts.iter().enumerate() {
                    let mmap = &part_master_maps[pi];
                    for (li, iname) in ch.local_insts.iter().enumerate() {
                        if let Some(ref lim) = ch.live_inst_mask {
                            if lim[li] == 0 {
                                continue;
                            }
                        }
                        if !inst_info.contains_key(iname) || is_overlay {
                            let lmid = ch.inst_master_ids[li] as usize;
                            let gmid = mmap.get(lmid).copied().unwrap_or(empty_master_id);
                            let lk = ch.inst_logic_kinds[li];
                            let (ix, iy) = if ch.has_coords {
                                (dequant_u16(ch.inst_x_q[li], x0, x1), dequant_u16(ch.inst_y_q[li], y0, y1))
                            } else {
                                (x0 as f32, y0 as f32)
                            };
                            inst_info.insert(iname.clone(), (gmid, lk, ix, iy));
                        }
                    }
                }
                for (iname, mname, lk, ix, iy) in orphan_rows {
                    let gmid = master_to_id.get(mname.as_str()).copied().unwrap_or(empty_master_id);
                    inst_info.entry(iname).or_insert((gmid, lk, ix, iy));
                }
                drop(master_to_id);
                drop(part_master_maps);

                // Move entries out (ZERO inst_name clones!) and sort in parallel
                let mut inst_entries: Vec<(String, (u32, u8, f32, f32))> = inst_info.into_iter().collect();
                if let Some(ref p) = pool {
                    p.install(|| inst_entries.par_sort_unstable_by(|a, b| a.0.cmp(&b.0)));
                } else {
                    inst_entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                }
                let n_insts = inst_entries.len();

                let mut inst_names: Vec<String> = Vec::with_capacity(n_insts);
                let mut inst_master_ids: Vec<u32> = Vec::with_capacity(n_insts);
                let mut inst_logic_kinds: Vec<u8> = Vec::with_capacity(n_insts);
                let mut inst_x_um: Vec<f32> = Vec::with_capacity(if has_coords { n_insts } else { 0 });
                let mut inst_y_um: Vec<f32> = Vec::with_capacity(if has_coords { n_insts } else { 0 });
                let mut hier_set: FxHashMap<String, u32> = FxHashMap::default();
                for (nm, (gmid, lk, ix, iy)) in inst_entries {
                    let h = match nm.rfind('/') {
                        Some(p) => &nm[..p],
                        None => "",
                    };
                    if !hier_set.contains_key(h) {
                        hier_set.insert(h.to_owned(), 0);
                    }
                    inst_names.push(nm);
                    inst_master_ids.push(gmid);
                    inst_logic_kinds.push(lk);
                    if has_coords {
                        inst_x_um.push(ix);
                        inst_y_um.push(iy);
                    }
                }

                let mut hierarchies: Vec<String> = hier_set.into_keys().collect();
                hierarchies.sort_unstable();
                let mut hier_to_id: FxHashMap<&str, u32> = FxHashMap::default();
                hier_to_id.reserve(hierarchies.len());
                for (i, h) in hierarchies.iter().enumerate() {
                    hier_to_id.insert(h.as_str(), i as u32);
                }
                let inst_hier_ids: Vec<u32> = if let Some(ref p) = pool {
                    p.install(|| {
                        inst_names
                            .par_iter()
                            .map(|nm| {
                                let h = match nm.rfind('/') {
                                    Some(pos) => &nm[..pos],
                                    None => "",
                                };
                                hier_to_id[h]
                            })
                            .collect()
                    })
                } else {
                    inst_names
                        .iter()
                        .map(|nm| {
                            let h = match nm.rfind('/') {
                                Some(pos) => &nm[..pos],
                                None => "",
                            };
                            hier_to_id[h]
                        })
                        .collect()
                };
                drop(hier_to_id);

                // 3. Collect all live nets (borrowed zero-clone inst_to_id + Rayon parallel part_inst_maps!)
                let mut pin_names: Vec<String> = vec![String::new()];
                let mut pin_name_to_id: FxHashMap<String, u32> = FxHashMap::default();
                pin_name_to_id.insert(String::new(), 0);

                let mut part_pin_maps: Vec<Vec<u32>> = Vec::with_capacity(decoded_parts.len());
                let mut total_nets = 0usize;
                for ch in &decoded_parts {
                    total_nets += ch.net_names.len();
                    let mut pmap = Vec::with_capacity(ch.local_pins.len());
                    for pnm in &ch.local_pins {
                        let gpid = if let Some(&id) = pin_name_to_id.get(pnm) {
                            id
                        } else {
                            let id = pin_names.len() as u32;
                            pin_names.push(pnm.clone());
                            pin_name_to_id.insert(pnm.clone(), id);
                            id
                        };
                        pmap.push(gpid);
                    }
                    part_pin_maps.push(pmap);
                }

                // Borrowed `&str` map references `inst_names` directly (ZERO String clones!) and is Sync for Rayon
                let part_inst_maps: Vec<Vec<u32>> = {
                    let mut inst_to_id_ref: FxHashMap<&str, u32> = FxHashMap::default();
                    inst_to_id_ref.reserve(n_insts);
                    for (i, nm) in inst_names.iter().enumerate() {
                        inst_to_id_ref.insert(nm.as_str(), i as u32);
                    }
                    if let Some(ref p) = pool {
                        p.install(|| {
                            decoded_parts
                                .par_iter()
                                .map(|ch| {
                                    ch.local_insts
                                        .iter()
                                        .map(|iname| inst_to_id_ref.get(iname.as_str()).copied().unwrap_or(u32::MAX))
                                        .collect()
                                })
                                .collect()
                        })
                    } else {
                        decoded_parts
                            .iter()
                            .map(|ch| {
                                ch.local_insts
                                    .iter()
                                    .map(|iname| inst_to_id_ref.get(iname.as_str()).copied().unwrap_or(u32::MAX))
                                    .collect()
                            })
                            .collect()
                    }
                };

                // Order of (part_idx, local_net_idx) — parallel sort for overlays!
                let mut net_order: Vec<(usize, usize)> = Vec::with_capacity(total_nets);
                for (pi, ch) in decoded_parts.iter().enumerate() {
                    for ni in 0..ch.net_names.len() {
                        net_order.push((pi, ni));
                    }
                }
                if is_overlay {
                    if let Some(ref p) = pool {
                        p.install(|| {
                            net_order.par_sort_unstable_by(|&(pa, na), &(pb, nb)| {
                                decoded_parts[pa].net_names[na].cmp(&decoded_parts[pb].net_names[nb])
                            });
                        });
                    } else {
                        net_order.sort_unstable_by(|&(pa, na), &(pb, nb)| {
                            decoded_parts[pa].net_names[na].cmp(&decoded_parts[pb].net_names[nb])
                        });
                    }
                }

                let mut net_names: Vec<String> = Vec::with_capacity(total_nets + ports.len());
                let mut net_const_vals: Vec<i8> = Vec::with_capacity(total_nets + ports.len());
                let mut net_is_clock: Vec<u8> = Vec::with_capacity(total_nets + ports.len());

                // Pass A: count pins per inst & total conns
                let mut inst_pin_counts: Vec<u32> = vec![0u32; n_insts];
                let mut total_conns = 0usize;
                for &(pi, ni) in &net_order {
                    let ch = &decoded_parts[pi];
                    let cs = ch.net_conn_offsets[ni] as usize;
                    let ce = ch.net_conn_offsets[ni + 1] as usize;
                    total_conns += ce - cs;
                    let imap = &part_inst_maps[pi];
                    for ci in cs..ce {
                        let giid = imap[ch.conn_local_inst[ci] as usize] as usize;
                        if giid < n_insts {
                            inst_pin_counts[giid] += 1;
                        }
                    }
                }

                let mut inst_pin_offsets: Vec<u32> = Vec::with_capacity(n_insts + 1);
                let mut acc = 0u32;
                inst_pin_offsets.push(0);
                for &c in &inst_pin_counts {
                    acc += c;
                    inst_pin_offsets.push(acc);
                }
                let mut inst_pin_cursor = inst_pin_offsets[..n_insts].to_vec();
                let mut inst_pin_name_ids = vec![0u32; total_conns];
                let mut inst_pin_dir_roles = vec![0u8; total_conns];
                let mut inst_pin_net_ids = vec![0u32; total_conns];
                let mut pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)> = FxHashMap::default();

                // Populate net_names (MOVED, zero String clones!), inst CSR, and pin offsets
                for &(pi, ni) in &net_order {
                    let ch = &mut decoded_parts[pi];
                    let gnid = net_names.len() as u32;
                    let nname = std::mem::take(&mut ch.net_names[ni]);
                    net_names.push(nname);
                    let nf = ch.net_flags[ni];
                    net_is_clock.push(if (nf & NET_FLAG_CLOCK) != 0 { 1 } else { 0 });
                    let cbits = (nf >> NET_FLAG_CONST_SHIFT) & 0x3;
                    net_const_vals.push(if cbits == 1 { 0 } else if cbits == 2 { 1 } else { -1 });

                    let cs = ch.net_conn_offsets[ni] as usize;
                    let ce = ch.net_conn_offsets[ni + 1] as usize;
                    let imap = &part_inst_maps[pi];
                    let pmap = &part_pin_maps[pi];
                    for ci in cs..ce {
                        let giid = imap[ch.conn_local_inst[ci] as usize];
                        let gpid = pmap[ch.conn_local_pin[ci] as usize];
                        let dr = ch.conn_dir_role[ci];
                        if (giid as usize) < n_insts {
                            let dst = inst_pin_cursor[giid as usize] as usize;
                            inst_pin_cursor[giid as usize] += 1;
                            inst_pin_name_ids[dst] = gpid;
                            inst_pin_dir_roles[dst] = dr;
                            inst_pin_net_ids[dst] = gnid;
                            if ch.has_pin_offsets {
                                let dxq = ch.conn_dx_q[ci];
                                let dyq = ch.conn_dy_q[ci];
                                if dxq != 0 || dyq != 0 {
                                    pin_offsets_um.insert(
                                        (giid, gpid),
                                        ((dxq as f64 * scale_x) as f32, (dyq as f64 * scale_y) as f32),
                                    );
                                }
                            }
                        }
                    }
                }
                drop(decoded_parts);
                drop(part_pin_maps);
                drop(part_inst_maps);
                drop(net_order);

                // 4. Ports — use O(log N) binary_search on sorted net_names (eliminates giant net_to_id HashMap!)
                let sorted_net_prefix_len = net_names.len();
                let mut extra_net_index: FxHashMap<String, usize> = FxHashMap::default();
                let mut port_names: Vec<String> = Vec::with_capacity(ports.len());
                let mut port_dirs: Vec<u8> = Vec::with_capacity(ports.len());
                let mut port_nets: Vec<u32> = Vec::with_capacity(ports.len());
                let mut port_x_um: Vec<f32> = Vec::with_capacity(if has_coords { ports.len() } else { 0 });
                let mut port_y_um: Vec<f32> = Vec::with_capacity(if has_coords { ports.len() } else { 0 });
                let mut port_index: FxHashMap<String, u32> = FxHashMap::default();

                for (pname, pdir_code, pnet, px, py_u) in ports {
                    let pnid = if let Ok(idx) = net_names[..sorted_net_prefix_len]
                        .binary_search_by(|s| s.as_str().cmp(pnet.as_str()))
                    {
                        idx as u32
                    } else if let Some(&idx) = extra_net_index.get(&pnet) {
                        idx as u32
                    } else {
                        let id = net_names.len() as u32;
                        extra_net_index.insert(pnet.clone(), id as usize);
                        net_names.push(pnet);
                        net_const_vals.push(-1);
                        net_is_clock.push(0);
                        id
                    };
                    let pid = port_names.len() as u32;
                    port_index.insert(pname.clone(), pid);
                    port_names.push(pname);
                    port_dirs.push(pdir_code);
                    port_nets.push(pnid);
                    if has_coords {
                        port_x_um.push(px);
                        port_y_um.push(py_u);
                    }
                }

                // 5. Build compact CSR net -> drivers and net -> loads (ports first, then insts in iid order — exact Python order!)
                let n_nets = net_names.len();
                let mut drv_counts = vec![0u32; n_nets];
                let mut ld_counts = vec![0u32; n_nets];

                for (pid, &pdir) in port_dirs.iter().enumerate() {
                    let nid = port_nets[pid] as usize;
                    if nid < n_nets {
                        if pdir == PIN_DIR_INPUT {
                            drv_counts[nid] += 1;
                        } else if pdir == PIN_DIR_OUTPUT {
                            ld_counts[nid] += 1;
                        } else {
                            drv_counts[nid] += 1;
                            ld_counts[nid] += 1;
                        }
                    }
                }
                for iid in 0..n_insts {
                    let s = inst_pin_offsets[iid] as usize;
                    let e = inst_pin_offsets[iid + 1] as usize;
                    for k in s..e {
                        let nid = inst_pin_net_ids[k] as usize;
                        if nid >= n_nets {
                            continue;
                        }
                        let pdir = (inst_pin_dir_roles[k] >> 4) & 0xF;
                        if pdir == PIN_DIR_OUTPUT {
                            drv_counts[nid] += 1;
                        } else if pdir == PIN_DIR_INOUT {
                            drv_counts[nid] += 1;
                            ld_counts[nid] += 1;
                        } else {
                            ld_counts[nid] += 1;
                        }
                    }
                }

                let mut net_drv_offsets = Vec::with_capacity(n_nets + 1);
                let mut d_acc = 0u32;
                net_drv_offsets.push(0);
                for &c in &drv_counts {
                    d_acc += c;
                    net_drv_offsets.push(d_acc);
                }
                let mut net_ld_offsets = Vec::with_capacity(n_nets + 1);
                let mut l_acc = 0u32;
                net_ld_offsets.push(0);
                for &c in &ld_counts {
                    l_acc += c;
                    net_ld_offsets.push(l_acc);
                }

                let mut drv_cur = net_drv_offsets[..n_nets].to_vec();
                let mut ld_cur = net_ld_offsets[..n_nets].to_vec();
                let mut net_drv_node = vec![0u32; d_acc as usize];
                let mut net_drv_pin_id = vec![0u32; d_acc as usize];
                let mut net_drv_dir_role = vec![0u8; d_acc as usize];
                let mut net_ld_node = vec![0u32; l_acc as usize];
                let mut net_ld_pin_id = vec![0u32; l_acc as usize];
                let mut net_ld_dir_role = vec![0u8; l_acc as usize];

                // Port pin_id is stored as `pid` (interpreted via `port_names[pid]` when is_port bit is set!)
                for (pid, &pdir) in port_dirs.iter().enumerate() {
                    let nid = port_nets[pid] as usize;
                    if nid >= n_nets {
                        continue;
                    }
                    let tagged = (pid as u32) | 0x8000_0000;
                    if pdir == PIN_DIR_INPUT {
                        let o = drv_cur[nid] as usize;
                        drv_cur[nid] += 1;
                        net_drv_node[o] = tagged;
                        net_drv_pin_id[o] = pid as u32;
                        net_drv_dir_role[o] = (PIN_DIR_OUTPUT << 4) | PIN_ROLE_DATA_OUT;
                    } else if pdir == PIN_DIR_OUTPUT {
                        let o = ld_cur[nid] as usize;
                        ld_cur[nid] += 1;
                        net_ld_node[o] = tagged;
                        net_ld_pin_id[o] = pid as u32;
                        net_ld_dir_role[o] = (PIN_DIR_INPUT << 4) | PIN_ROLE_DATA_IN;
                    } else {
                        let od = drv_cur[nid] as usize;
                        drv_cur[nid] += 1;
                        net_drv_node[od] = tagged;
                        net_drv_pin_id[od] = pid as u32;
                        net_drv_dir_role[od] = (PIN_DIR_INOUT << 4) | PIN_ROLE_INOUT;
                        let ol = ld_cur[nid] as usize;
                        ld_cur[nid] += 1;
                        net_ld_node[ol] = tagged;
                        net_ld_pin_id[ol] = pid as u32;
                        net_ld_dir_role[ol] = (PIN_DIR_INOUT << 4) | PIN_ROLE_INOUT;
                    }
                }

                for iid in 0..n_insts {
                    let s = inst_pin_offsets[iid] as usize;
                    let e = inst_pin_offsets[iid + 1] as usize;
                    for k in s..e {
                        let nid = inst_pin_net_ids[k] as usize;
                        if nid >= n_nets {
                            continue;
                        }
                        let pid = inst_pin_name_ids[k];
                        let dr = inst_pin_dir_roles[k];
                        let pdir = (dr >> 4) & 0xF;
                        if pdir == PIN_DIR_OUTPUT {
                            let o = drv_cur[nid] as usize;
                            drv_cur[nid] += 1;
                            net_drv_node[o] = iid as u32;
                            net_drv_pin_id[o] = pid;
                            net_drv_dir_role[o] = dr;
                        } else if pdir == PIN_DIR_INOUT {
                            let od = drv_cur[nid] as usize;
                            drv_cur[nid] += 1;
                            net_drv_node[od] = iid as u32;
                            net_drv_pin_id[od] = pid;
                            net_drv_dir_role[od] = dr;
                            let ol = ld_cur[nid] as usize;
                            ld_cur[nid] += 1;
                            net_ld_node[ol] = iid as u32;
                            net_ld_pin_id[ol] = pid;
                            net_ld_dir_role[ol] = dr;
                        } else {
                            let o = ld_cur[nid] as usize;
                            ld_cur[nid] += 1;
                            net_ld_node[o] = iid as u32;
                            net_ld_pin_id[o] = pid;
                            net_ld_dir_role[o] = dr;
                        }
                    }
                }

                Ok(RsNetlistGraph {
                    masters,
                    pin_names,
                    hierarchies,
                    inst_names,
                    net_names,
                    sorted_net_prefix_len,
                    extra_net_index,
                    port_names,
                    port_dirs,
                    port_nets,
                    port_x_um,
                    port_y_um,
                    inst_master_ids,
                    inst_logic_kinds,
                    inst_hier_ids,
                    inst_x_um,
                    inst_y_um,
                    has_coords,
                    inst_pin_offsets,
                    inst_pin_name_ids,
                    inst_pin_dir_roles,
                    inst_pin_net_ids,
                    net_const_vals,
                    net_is_clock,
                    net_drv_offsets,
                    net_drv_node,
                    net_drv_pin_id,
                    net_drv_dir_role,
                    net_ld_offsets,
                    net_ld_node,
                    net_ld_pin_id,
                    net_ld_dir_role,
                    pin_offsets_um,
                    port_index,
                    pin_name_to_id,
                })
            })
            .map_err(PyValueError::new_err)?;
        Ok(built)
    }

    fn n_insts(&self) -> usize { self.inst_names.len() }
    fn n_nets(&self) -> usize { self.net_names.len() }
    fn n_ports(&self) -> usize { self.port_names.len() }
    fn has_coords_flag(&self) -> bool { self.has_coords }

    fn masters_list(&self) -> Vec<String> { self.masters.clone() }
    fn pin_names_list(&self) -> Vec<String> { self.pin_names.clone() }
    fn hierarchies_list(&self) -> Vec<String> { self.hierarchies.clone() }
    fn port_names_list(&self) -> Vec<String> { self.port_names.clone() }
    fn port_dirs_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> { PyBytes::new(py, &self.port_dirs).unbind() }
    fn port_nets_u32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_nets.len() * 4);
        for &v in &self.port_nets { out.extend_from_slice(&v.to_le_bytes()); }
        PyBytes::new(py, &out).unbind()
    }
    fn port_x_f32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_x_um.len() * 4);
        for &v in &self.port_x_um { out.extend_from_slice(&v.to_le_bytes()); }
        PyBytes::new(py, &out).unbind()
    }
    fn port_y_f32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_y_um.len() * 4);
        for &v in &self.port_y_um { out.extend_from_slice(&v.to_le_bytes()); }
        PyBytes::new(py, &out).unbind()
    }

    fn inst_name(&self, idx: usize) -> PyResult<String> {
        self.inst_names.get(idx).cloned().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn net_name(&self, idx: usize) -> PyResult<String> {
        self.net_names.get(idx).cloned().ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn inst_master(&self, idx: usize) -> PyResult<String> {
        let mid = *self.inst_master_ids.get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))? as usize;
        Ok(self.masters[mid].clone())
    }
    fn inst_logic_kind(&self, idx: usize) -> PyResult<&'static str> {
        let lk = *self.inst_logic_kinds.get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))?;
        Ok(code_to_logic_kind(lk))
    }
    fn inst_logic_kind_code(&self, idx: usize) -> PyResult<u8> {
        self.inst_logic_kinds.get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_hier(&self, idx: usize) -> PyResult<String> {
        let hid = *self.inst_hier_ids.get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))? as usize;
        Ok(self.hierarchies[hid].clone())
    }
    fn inst_x(&self, idx: usize) -> PyResult<f32> {
        self.inst_x_um.get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_y(&self, idx: usize) -> PyResult<f32> {
        self.inst_y_um.get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn net_const(&self, idx: usize) -> PyResult<i8> {
        self.net_const_vals.get(idx).copied().ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn net_is_clock_val(&self, idx: usize) -> PyResult<u8> {
        self.net_is_clock.get(idx).copied().ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn inst_pin_offset_um(&self, inst_id: u32, pin_name: &str) -> (f64, f64) {
        if self.pin_offsets_um.is_empty() || pin_name.is_empty() {
            return (0.0, 0.0);
        }
        let Some(&pid) = self.pin_name_to_id.get(pin_name) else {
            return (0.0, 0.0);
        };
        match self.pin_offsets_um.get(&(inst_id, pid)) {
            Some(&(dx, dy)) => (dx as f64, dy as f64),
            None => (0.0, 0.0),
        }
    }

    fn find_inst_id(&self, name: &str) -> Option<usize> {
        self.inst_names.binary_search_by(|s| s.as_str().cmp(name)).ok()
    }
    fn find_net_id(&self, name: &str) -> Option<usize> {
        if let Ok(idx) = self.net_names[..self.sorted_net_prefix_len]
            .binary_search_by(|s| s.as_str().cmp(name))
        {
            return Some(idx);
        }
        self.extra_net_index.get(name).copied()
    }
    fn find_port_id(&self, name: &str) -> Option<usize> {
        self.port_index.get(name).map(|&id| id as usize)
    }

    /// Returns `[(pin_name, direction_str, role_str, net_id), ...]`.
    fn inst_pins_raw(&self, inst_id: usize) -> PyResult<Vec<(String, &'static str, &'static str, u32)>> {
        if inst_id >= self.inst_names.len() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        let s = self.inst_pin_offsets[inst_id] as usize;
        let e = self.inst_pin_offsets[inst_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let dr = self.inst_pin_dir_roles[k];
            out.push((
                self.pin_names[self.inst_pin_name_ids[k] as usize].clone(),
                code_to_pin_dir((dr >> 4) & 0xF),
                code_to_pin_role(dr & 0xF),
                self.inst_pin_net_ids[k],
            ));
        }
        Ok(out)
    }

    /// Returns `[(is_port, node_id, pin_name, direction_str, role_str), ...]`.
    fn net_drivers_raw(&self, net_id: usize) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_names.len() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let s = self.net_drv_offsets[net_id] as usize;
        let e = self.net_drv_offsets[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = self.net_drv_node[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = self.net_drv_pin_id[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = self.net_drv_dir_role[k];
            out.push((is_port, nid, pname, code_to_pin_dir((dr >> 4) & 0xF), code_to_pin_role(dr & 0xF)));
        }
        Ok(out)
    }

    fn net_loads_raw(&self, net_id: usize) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_names.len() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let s = self.net_ld_offsets[net_id] as usize;
        let e = self.net_ld_offsets[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = self.net_ld_node[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = self.net_ld_pin_id[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = self.net_ld_dir_role[k];
            out.push((is_port, nid, pname, code_to_pin_dir((dr >> 4) & 0xF), code_to_pin_role(dr & 0xF)));
        }
        Ok(out)
    }

    fn net_driver_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_names.len() {
            0
        } else {
            (self.net_drv_offsets[net_id + 1] - self.net_drv_offsets[net_id]) as usize
        }
    }

    fn net_load_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_names.len() {
            0
        } else {
            (self.net_ld_offsets[net_id + 1] - self.net_ld_offsets[net_id]) as usize
        }
    }

    fn net_has_clock_load(&self, net_id: usize) -> bool {
        if net_id >= self.net_names.len() {
            return false;
        }
        if self.net_is_clock[net_id] != 0 {
            return true;
        }
        let s = self.net_ld_offsets[net_id] as usize;
        let e = self.net_ld_offsets[net_id + 1] as usize;
        for k in s..e {
            if (self.net_ld_dir_role[k] & 0xF) == 3 {
                return true;
            }
        }
        false
    }

    /// Native GIL-free Rust search matching `NetlistGraph.search()` semantics 100%.
    fn search<'py>(&self, py: Python<'py>, query: &str, kind: &str, limit: usize) -> PyResult<Py<PyList>> {
        let q = query.trim();
        if q.is_empty() || limit == 0 {
            return Ok(PyList::empty(py).unbind());
        }
        let use_glob = q.contains('*') || q.contains('?') || q.contains('[');
        let low = q.to_lowercase();
        let pat_chars: Option<Vec<char>> = if use_glob && !low.is_ascii() {
            Some(low.chars().collect())
        } else {
            None
        };
        let kind_s = kind.to_string();

        enum Hit {
            Port(String, &'static str),
            Inst(String, String, &'static str),
            Net(String, usize, usize),
        }

        let hits = py.allow_threads(|| {
            let mut out: Vec<Hit> = Vec::with_capacity(limit.min(256));
            let pchars_ref = pat_chars.as_deref();
            if kind_s == "all" || kind_s == "port" {
                for (pid, pname) in self.port_names.iter().enumerate() {
                    if match_ci(pname, &low, pchars_ref, use_glob) {
                        out.push(Hit::Port(pname.clone(), code_to_pin_dir(self.port_dirs[pid])));
                        if out.len() >= limit {
                            return out;
                        }
                    }
                }
            }
            if kind_s == "all" || kind_s == "instance" {
                for (iid, iname) in self.inst_names.iter().enumerate() {
                    if match_ci(iname, &low, pchars_ref, use_glob) {
                        let m = self.masters[self.inst_master_ids[iid] as usize].clone();
                        let lk = code_to_logic_kind(self.inst_logic_kinds[iid]);
                        out.push(Hit::Inst(iname.clone(), m, lk));
                        if out.len() >= limit {
                            return out;
                        }
                    }
                }
            }
            if kind_s == "all" || kind_s == "net" {
                for (nid, nname) in self.net_names.iter().enumerate() {
                    if nname.starts_with("__CONST_") {
                        continue;
                    }
                    if match_ci(nname, &low, pchars_ref, use_glob) {
                        let fanout = (self.net_ld_offsets[nid + 1] - self.net_ld_offsets[nid]) as usize;
                        let drvs = (self.net_drv_offsets[nid + 1] - self.net_drv_offsets[nid]) as usize;
                        out.push(Hit::Net(nname.clone(), fanout, drvs));
                        if out.len() >= limit {
                            return out;
                        }
                    }
                }
            }
            out
        });

        let py_out = PyList::empty(py);
        for h in hits {
            let d = PyDict::new(py);
            match h {
                Hit::Port(nm, dir) => {
                    d.set_item("kind", "port")?;
                    d.set_item("name", nm)?;
                    d.set_item("direction", dir)?;
                }
                Hit::Inst(nm, master, lk) => {
                    d.set_item("kind", "instance")?;
                    d.set_item("name", nm)?;
                    d.set_item("master", master)?;
                    d.set_item("logic_kind", lk)?;
                }
                Hit::Net(nm, fanout, drvs) => {
                    d.set_item("kind", "net")?;
                    d.set_item("name", nm)?;
                    d.set_item("fanout", fanout)?;
                    d.set_item("driver_count", drvs)?;
                }
            }
            py_out.append(d)?;
        }
        Ok(py_out.unbind())
    }

    /// Native GIL-free fallback suffix/case-insensitive search for `NetlistGraph.resolve_object()`.
    /// Returns `Option<(kind, node_id, pin_name, canonical_name)>`.
    fn resolve_object_fallback(
        &self,
        py: Python<'_>,
        q: &str,
    ) -> Option<(String, usize, String, String)> {
        let q_owned = q.to_string();
        py.allow_threads(|| {
            let low = q_owned.to_ascii_lowercase();
            if let Some(sl) = q_owned.rfind('/') {
                let inst_part = &q_owned[..sl];
                let pin_part_low = q_owned[sl + 1..].to_ascii_lowercase();
                let inst_part_low = inst_part.to_ascii_lowercase();
                let suffix = format!("/{inst_part}");
                for (iid, name) in self.inst_names.iter().enumerate() {
                    if name.ends_with(&suffix) || name.to_ascii_lowercase() == inst_part_low {
                        let s = self.inst_pin_offsets[iid] as usize;
                        let e = self.inst_pin_offsets[iid + 1] as usize;
                        for k in s..e {
                            let pnm = &self.pin_names[self.inst_pin_name_ids[k] as usize];
                            if pnm.to_ascii_lowercase() == pin_part_low {
                                return Some((
                                    "pin".to_string(),
                                    iid,
                                    pnm.clone(),
                                    format!("{name}/{pnm}"),
                                ));
                            }
                        }
                        return Some(("instance".to_string(), iid, String::new(), name.clone()));
                    }
                }
            }
            for (iid, name) in self.inst_names.iter().enumerate() {
                if name.to_ascii_lowercase().ends_with(&low) {
                    return Some(("instance".to_string(), iid, String::new(), name.clone()));
                }
            }
            for (nid, name) in self.net_names.iter().enumerate() {
                if name.to_ascii_lowercase().ends_with(&low) {
                    return Some(("net".to_string(), nid, String::new(), name.clone()));
                }
            }
            None
        })
    }

    /// Native GIL-free paginated pin search for high-pin Macros/SRAMs (10,000+ pins in < 1ms).
    /// Returns `(total_pin_count, filtered_count, Vec<(pin_name, dir, role, net_name, driver_count, fanout_count)>)`.
    fn list_instance_pins_rs(
        &self,
        py: Python<'_>,
        inst_id: usize,
        query: &str,
        direction: &str,
        offset: usize,
        limit: usize,
    ) -> PyResult<(usize, usize, Vec<(String, &'static str, &'static str, String, usize, usize)>)> {
        if inst_id >= self.inst_names.len() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        let q_low = query.trim().to_ascii_lowercase();
        let want_dir_code: u8 = match direction {
            "INPUT" => PIN_DIR_INPUT,
            "OUTPUT" => PIN_DIR_OUTPUT,
            "INOUT" => PIN_DIR_INOUT,
            _ => 0,
        };
        let lim = limit.clamp(1, 200);
        let res = py.allow_threads(|| {
            let s = self.inst_pin_offsets[inst_id] as usize;
            let e = self.inst_pin_offsets[inst_id + 1] as usize;
            let total_pins = e - s;
            let mut matched: Vec<usize> = Vec::with_capacity(if q_low.is_empty() { total_pins } else { total_pins.min(256) });
            for k in s..e {
                let dr = self.inst_pin_dir_roles[k];
                let pdir_code = (dr >> 4) & 0xF;
                if want_dir_code != 0 && pdir_code != want_dir_code {
                    continue;
                }
                if !q_low.is_empty() {
                    let pnm = &self.pin_names[self.inst_pin_name_ids[k] as usize];
                    if !pnm.to_ascii_lowercase().contains(&q_low) {
                        let nnm = &self.net_names[self.inst_pin_net_ids[k] as usize];
                        if !nnm.to_ascii_lowercase().contains(&q_low) {
                            continue;
                        }
                    }
                }
                matched.push(k);
            }
            matched.sort_unstable_by(|&a, &b| {
                self.pin_names[self.inst_pin_name_ids[a] as usize]
                    .cmp(&self.pin_names[self.inst_pin_name_ids[b] as usize])
            });
            let filtered_count = matched.len();
            let page_end = (offset.saturating_add(lim)).min(filtered_count);
            let mut out = Vec::with_capacity(page_end.saturating_sub(offset));
            if offset < page_end {
                for &k in &matched[offset..page_end] {
                    let dr = self.inst_pin_dir_roles[k];
                    let nid = self.inst_pin_net_ids[k] as usize;
                    let drv_cnt = (self.net_drv_offsets[nid + 1] - self.net_drv_offsets[nid]) as usize;
                    let fo_cnt = (self.net_ld_offsets[nid + 1] - self.net_ld_offsets[nid]) as usize;
                    out.push((
                        self.pin_names[self.inst_pin_name_ids[k] as usize].clone(),
                        code_to_pin_dir((dr >> 4) & 0xF),
                        code_to_pin_role(dr & 0xF),
                        self.net_names[nid].clone(),
                        drv_cnt,
                        fo_cnt,
                    ));
                }
            }
            (total_pins, filtered_count, out)
        });
        Ok(res)
    }

    /// Atomically serialize this pre-built CSR graph to local disk (`NGSC0001`) for instant cross-worker cold starts.
    fn save_snapshot_rs(&self, py: Python<'_>, path: &str) -> PyResult<u64> {
        let path_owned = path.to_string();
        let written = py
            .allow_threads(|| -> Result<u64, String> {
                let dst = Path::new(&path_owned);
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("NGSC mkdir error: {e}"))?;
                }
                let pid = std::process::id();
                let tid = format!("{:?}", std::thread::current().id())
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .collect::<String>();
                let tmp_path = format!("{path_owned}.tmp.{pid}.{tid}");
                let write_res = (|| -> Result<u64, String> {
                    let file = File::create(&tmp_path).map_err(|e| format!("NGSC create error: {e}"))?;
                    let mut w = BufWriter::with_capacity(1024 * 1024, file);
                    w.write_all(NGSC_MAGIC).map_err(|e| format!("NGSC write error: {e}"))?;
                    w.write_all(&[if self.has_coords { 1u8 } else { 0u8 }])
                        .map_err(|e| format!("NGSC write error: {e}"))?;
                    write_u64_le(&mut w, self.sorted_net_prefix_len as u64)?;
                    write_str_vec(&mut w, &self.masters)?;
                    write_str_vec(&mut w, &self.pin_names)?;
                    write_str_vec(&mut w, &self.hierarchies)?;
                    write_str_vec(&mut w, &self.inst_names)?;
                    write_str_vec(&mut w, &self.net_names)?;
                    write_str_vec(&mut w, &self.port_names)?;
                    write_u8_vec(&mut w, &self.port_dirs)?;
                    write_u32_vec(&mut w, &self.port_nets)?;
                    write_f32_vec(&mut w, &self.port_x_um)?;
                    write_f32_vec(&mut w, &self.port_y_um)?;
                    write_u32_vec(&mut w, &self.inst_master_ids)?;
                    write_u8_vec(&mut w, &self.inst_logic_kinds)?;
                    write_u32_vec(&mut w, &self.inst_hier_ids)?;
                    write_f32_vec(&mut w, &self.inst_x_um)?;
                    write_f32_vec(&mut w, &self.inst_y_um)?;
                    write_u32_vec(&mut w, &self.inst_pin_offsets)?;
                    write_u32_vec(&mut w, &self.inst_pin_name_ids)?;
                    write_u8_vec(&mut w, &self.inst_pin_dir_roles)?;
                    write_u32_vec(&mut w, &self.inst_pin_net_ids)?;
                    write_i8_vec(&mut w, &self.net_const_vals)?;
                    write_u8_vec(&mut w, &self.net_is_clock)?;
                    write_u32_vec(&mut w, &self.net_drv_offsets)?;
                    write_u32_vec(&mut w, &self.net_drv_node)?;
                    write_u32_vec(&mut w, &self.net_drv_pin_id)?;
                    write_u8_vec(&mut w, &self.net_drv_dir_role)?;
                    write_u32_vec(&mut w, &self.net_ld_offsets)?;
                    write_u32_vec(&mut w, &self.net_ld_node)?;
                    write_u32_vec(&mut w, &self.net_ld_pin_id)?;
                    write_u8_vec(&mut w, &self.net_ld_dir_role)?;
                    write_u64_le(&mut w, self.pin_offsets_um.len() as u64)?;
                    let mut po_buf = [0u8; 16];
                    for (&(iid, pid_k), &(dx, dy)) in &self.pin_offsets_um {
                        po_buf[0..4].copy_from_slice(&iid.to_le_bytes());
                        po_buf[4..8].copy_from_slice(&pid_k.to_le_bytes());
                        po_buf[8..12].copy_from_slice(&dx.to_le_bytes());
                        po_buf[12..16].copy_from_slice(&dy.to_le_bytes());
                        w.write_all(&po_buf).map_err(|e| format!("NGSC write error: {e}"))?;
                    }
                    w.write_all(NGSC_FOOTER).map_err(|e| format!("NGSC write error: {e}"))?;
                    w.flush().map_err(|e| format!("NGSC flush error: {e}"))?;
                    let sz = fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
                    Ok(sz)
                })();
                match write_res {
                    Ok(sz) => {
                        fs::rename(&tmp_path, dst).map_err(|e| {
                            let _ = fs::remove_file(&tmp_path);
                            format!("NGSC rename error: {e}")
                        })?;
                        Ok(sz)
                    }
                    Err(err) => {
                        let _ = fs::remove_file(&tmp_path);
                        Err(err)
                    }
                }
            })
            .map_err(PyValueError::new_err)?;
        Ok(written)
    }

    /// Load a pre-built `NGSC0001` snapshot directly via `mmap` (zero DB/zlib/HashMap/sort overhead).
    #[staticmethod]
    fn load_snapshot_rs(py: Python<'_>, path: &str) -> PyResult<Self> {
        let path_owned = path.to_string();
        let loaded = py
            .allow_threads(|| -> Result<RsNetlistGraph, String> {
                let file = File::open(&path_owned).map_err(|e| format!("NGSC open error: {e}"))?;
                let mmap = unsafe { Mmap::map(&file).map_err(|e| format!("NGSC mmap error: {e}"))? };
                let data: &[u8] = &mmap;
                if data.len() < 25 || &data[0..8] != NGSC_MAGIC {
                    return Err("Invalid NGSC snapshot magic.".to_string());
                }
                if &data[data.len() - 8..] != NGSC_FOOTER {
                    return Err("Truncated or corrupt NGSC snapshot footer.".to_string());
                }
                let payload = &data[..data.len() - 8];
                let mut pos = 8usize;
                let has_coords = payload[pos] != 0;
                pos += 1;
                let sorted_net_prefix_len = usize::try_from(read_u64_le(payload, &mut pos)?)
                    .map_err(|_| "NGSC sorted_net_prefix_len overflow.".to_string())?;
                let masters = read_str_vec(payload, &mut pos)?;
                let pin_names = read_str_vec(payload, &mut pos)?;
                let hierarchies = read_str_vec(payload, &mut pos)?;
                let inst_names = read_str_vec(payload, &mut pos)?;
                let net_names = read_str_vec(payload, &mut pos)?;
                let port_names = read_str_vec(payload, &mut pos)?;
                let port_dirs = read_u8_vec(payload, &mut pos)?;
                let port_nets = read_u32_vec(payload, &mut pos)?;
                let port_x_um = read_f32_vec(payload, &mut pos)?;
                let port_y_um = read_f32_vec(payload, &mut pos)?;
                let inst_master_ids = read_u32_vec(payload, &mut pos)?;
                let inst_logic_kinds = read_u8_vec(payload, &mut pos)?;
                let inst_hier_ids = read_u32_vec(payload, &mut pos)?;
                let inst_x_um = read_f32_vec(payload, &mut pos)?;
                let inst_y_um = read_f32_vec(payload, &mut pos)?;
                let inst_pin_offsets = read_u32_vec(payload, &mut pos)?;
                let inst_pin_name_ids = read_u32_vec(payload, &mut pos)?;
                let inst_pin_dir_roles = read_u8_vec(payload, &mut pos)?;
                let inst_pin_net_ids = read_u32_vec(payload, &mut pos)?;
                let net_const_vals = read_i8_vec(payload, &mut pos)?;
                let net_is_clock = read_u8_vec(payload, &mut pos)?;
                let net_drv_offsets = read_u32_vec(payload, &mut pos)?;
                let net_drv_node = read_u32_vec(payload, &mut pos)?;
                let net_drv_pin_id = read_u32_vec(payload, &mut pos)?;
                let net_drv_dir_role = read_u8_vec(payload, &mut pos)?;
                let net_ld_offsets = read_u32_vec(payload, &mut pos)?;
                let net_ld_node = read_u32_vec(payload, &mut pos)?;
                let net_ld_pin_id = read_u32_vec(payload, &mut pos)?;
                let net_ld_dir_role = read_u8_vec(payload, &mut pos)?;

                let po_cnt = usize::try_from(read_u64_le(payload, &mut pos)?)
                    .map_err(|_| "NGSC pin_offsets count overflow.".to_string())?;
                let po_bytes = po_cnt
                    .checked_mul(16)
                    .ok_or_else(|| "NGSC pin_offsets byte overflow.".to_string())?;
                if po_bytes > payload.len().saturating_sub(pos) {
                    return Err("Truncated NGSC pin_offsets.".to_string());
                }
                let mut pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)> = FxHashMap::default();
                pin_offsets_um.reserve(po_cnt);
                for ch in payload[pos..pos + po_bytes].chunks_exact(16) {
                    let iid = u32::from_le_bytes(ch[0..4].try_into().unwrap());
                    let pid_k = u32::from_le_bytes(ch[4..8].try_into().unwrap());
                    let dx = f32::from_le_bytes(ch[8..12].try_into().unwrap());
                    let dy = f32::from_le_bytes(ch[12..16].try_into().unwrap());
                    pin_offsets_um.insert((iid, pid_k), (dx, dy));
                }
                pos += po_bytes;
                if pos != payload.len() || sorted_net_prefix_len > net_names.len() {
                    return Err("Corrupt NGSC snapshot trailing bytes or bounds.".to_string());
                }

                let mut extra_net_index: FxHashMap<String, usize> = FxHashMap::default();
                for (i, nm) in net_names.iter().enumerate().skip(sorted_net_prefix_len) {
                    extra_net_index.insert(nm.clone(), i);
                }
                let mut port_index: FxHashMap<String, u32> = FxHashMap::default();
                port_index.reserve(port_names.len());
                for (i, nm) in port_names.iter().enumerate() {
                    port_index.insert(nm.clone(), i as u32);
                }
                let mut pin_name_to_id: FxHashMap<String, u32> = FxHashMap::default();
                pin_name_to_id.reserve(pin_names.len());
                for (i, nm) in pin_names.iter().enumerate() {
                    pin_name_to_id.insert(nm.clone(), i as u32);
                }

                Ok(RsNetlistGraph {
                    masters,
                    pin_names,
                    hierarchies,
                    inst_names,
                    net_names,
                    sorted_net_prefix_len,
                    extra_net_index,
                    port_names,
                    port_dirs,
                    port_nets,
                    port_x_um,
                    port_y_um,
                    inst_master_ids,
                    inst_logic_kinds,
                    inst_hier_ids,
                    inst_x_um,
                    inst_y_um,
                    has_coords,
                    inst_pin_offsets,
                    inst_pin_name_ids,
                    inst_pin_dir_roles,
                    inst_pin_net_ids,
                    net_const_vals,
                    net_is_clock,
                    net_drv_offsets,
                    net_drv_node,
                    net_drv_pin_id,
                    net_drv_dir_role,
                    net_ld_offsets,
                    net_ld_node,
                    net_ld_pin_id,
                    net_ld_dir_role,
                    pin_offsets_um,
                    port_index,
                    pin_name_to_id,
                })
            })
            .map_err(PyValueError::new_err)?;
        Ok(loaded)
    }
}
