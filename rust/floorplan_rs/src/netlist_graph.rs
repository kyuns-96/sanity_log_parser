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
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::Path;
use std::time::Instant;

use crate::net_overlay::{check_tombstoned, read_svarint, read_uvarint};
use crate::util::{build_pool, sha256_hex};

const NGSC_MAGIC: &[u8; 8] = b"NGSC0002";
const NGSC_FOOTER: &[u8; 8] = b"NGSCEND2";

#[cfg(not(target_endian = "little"))]
compile_error!("NGSC0002 zero-copy mmap requires a little-endian target.");

#[cfg(all(target_os = "linux", target_env = "gnu"))]
extern "C" {
    fn malloc_trim(pad: usize) -> i32;
}

#[inline]
pub(crate) fn maybe_malloc_trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        let _ = malloc_trim(0);
    }
}

/// Explicitly return unused glibc heap arena memory back to the OS (Linux GNU only; no-op elsewhere).
#[pyfunction]
pub fn malloc_trim_rs() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        malloc_trim(0) != 0
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
    }
}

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
pub(crate) fn code_to_pin_dir(code: u8) -> &'static str {
    match code {
        1 => "INPUT",
        2 => "OUTPUT",
        3 => "INOUT",
        _ => "UNKNOWN",
    }
}

#[inline]
pub(crate) fn code_to_pin_role(code: u8) -> &'static str {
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
pub(crate) fn code_to_logic_kind(code: u8) -> &'static str {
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

struct FlatStrPool32 {
    offsets: Vec<u32>,
    data: Vec<u8>,
}

impl FlatStrPool32 {
    fn with_capacity(count: usize, bytes: usize) -> Self {
        let mut offsets = Vec::with_capacity(count + 1);
        offsets.push(0);
        Self {
            offsets,
            data: Vec::with_capacity(bytes),
        }
    }

    #[inline]
    fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[inline]
    fn push_bytes(&mut self, b: &[u8]) -> Result<(), String> {
        let end = self
            .data
            .len()
            .checked_add(b.len())
            .ok_or_else(|| "DAFPNETL chunk string pool overflow.".to_string())?;
        if end > u32::MAX as usize {
            return Err("DAFPNETL chunk string pool exceeds 4 GiB.".to_string());
        }
        self.data.extend_from_slice(b);
        self.offsets.push(end as u32);
        Ok(())
    }

    #[inline]
    fn get_bytes(&self, i: usize) -> &[u8] {
        let s = self.offsets[i] as usize;
        let e = self.offsets[i + 1] as usize;
        &self.data[s..e]
    }

    #[inline]
    fn get_str(&self, i: usize) -> &str {
        let b = self.get_bytes(i);
        // All entries were UTF-8 validated when inserted
        std::str::from_utf8(b).unwrap_or("")
    }

    fn clear_and_free(&mut self) {
        self.offsets = Vec::new();
        self.data = Vec::new();
    }
}

fn read_front_coded_str_pool32(data: &[u8], pos: &mut usize, count: usize) -> Result<FlatStrPool32, String> {
    if count > MAX_NETLIST_TABLE_LEN || count > data.len().saturating_sub(*pos) / 2 {
        return Err("Corrupt front-coded strings in DAFPNETL chunk.".to_string());
    }
    let mut pool = FlatStrPool32::with_capacity(count, count.saturating_mul(48).min(MAX_NETLIST_PART_RAW));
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
        std::str::from_utf8(&prev)
            .map_err(|e| format!("Invalid UTF-8 in DAFPNETL front-coded string: {e}"))?;
        pool.push_bytes(&prev)?;
    }
    Ok(pool)
}

struct DecodedCdcPart {
    has_coords: bool,
    has_pin_offsets: bool,
    local_masters: Vec<String>,
    local_pins: Vec<String>,
    local_insts: FlatStrPool32,
    inst_master_ids: Vec<u32>,
    inst_logic_kinds: Vec<u8>,
    inst_x_q: Vec<u16>,
    inst_y_q: Vec<u16>,
    // Filtered live nets only
    net_names: FlatStrPool32,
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

fn decode_one_cdc_part(spec: CdcPartSpec) -> Result<DecodedCdcPart, String> {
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
    drop(spec.frame); // Release compressed bytes immediately before allocating decoded chunk buffers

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
    let local_insts = read_front_coded_str_pool32(&raw, &mut pos, inst_count)?;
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

    let raw_net_names = read_front_coded_str_pool32(&raw, &mut pos, net_count)?;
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
    let mut net_conn_offsets = Vec::with_capacity(net_count + 1);
    net_conn_offsets.push(0u32);
    let mut conn_local_inst = Vec::with_capacity(conn_count);

    let (net_names, net_flags, conn_local_pin, conn_dir_role, conn_dx_q, conn_dy_q) = if !has_tomb {
        let mut cursor = 0usize;
        for &ccnt in &net_conn_counts {
            if ccnt > conn_count.saturating_sub(cursor) {
                return Err("DAFPNETL connection count overflow.".to_string());
            }
            let mut acc = 0usize;
            for k in 0..ccnt {
                acc = acc
                    .checked_add(conn_inst_deltas[cursor + k])
                    .ok_or_else(|| "DAFPNETL connection instance index out of range.".to_string())?;
                if acc >= inst_count {
                    return Err("DAFPNETL connection instance index out of range.".to_string());
                }
                conn_local_inst.push(acc as u32);
            }
            net_conn_offsets.push(conn_local_inst.len() as u32);
            cursor += ccnt;
        }
        if cursor != conn_count {
            return Err("DAFPNETL connection count sum mismatch.".to_string());
        }
        (
            raw_net_names,
            raw_net_flags.to_vec(),
            conn_pin_ids,
            raw_dir_roles.to_vec(),
            raw_dx_q,
            raw_dy_q,
        )
    } else {
        let mut net_names_f = FlatStrPool32::with_capacity(net_count, raw_net_names.data.len());
        let mut net_flags_f = Vec::with_capacity(net_count);
        let mut conn_local_pin_f = Vec::with_capacity(conn_count);
        let mut conn_dir_role_f = Vec::with_capacity(conn_count);
        let mut conn_dx_q_f = if has_pin_offsets { Vec::with_capacity(conn_count) } else { Vec::new() };
        let mut conn_dy_q_f = if has_pin_offsets { Vec::with_capacity(conn_count) } else { Vec::new() };
        let mut cursor = 0usize;
        for ni in 0..net_count {
            let ccnt = net_conn_counts[ni];
            if ccnt > conn_count.saturating_sub(cursor) {
                return Err("DAFPNETL connection count overflow.".to_string());
            }
            if check_tombstoned(tomb, spec.tomb_offset + ni) {
                cursor += ccnt;
                continue;
            }
            net_names_f.push_bytes(raw_net_names.get_bytes(ni))?;
            net_flags_f.push(raw_net_flags[ni]);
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
                conn_local_pin_f.push(conn_pin_ids[ci]);
                conn_dir_role_f.push(raw_dir_roles[ci]);
                if has_pin_offsets {
                    conn_dx_q_f.push(raw_dx_q[ci]);
                    conn_dy_q_f.push(raw_dy_q[ci]);
                }
            }
            net_conn_offsets.push(conn_local_inst.len() as u32);
            cursor += ccnt;
        }
        if cursor != conn_count {
            return Err("DAFPNETL connection count sum mismatch.".to_string());
        }
        (
            net_names_f,
            net_flags_f,
            conn_local_pin_f,
            conn_dir_role_f,
            conn_dx_q_f,
            conn_dy_q_f,
        )
    };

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

struct CountingWriter<W: Write> {
    inner: W,
    written: usize,
}

impl<W: Write> CountingWriter<W> {
    fn new(inner: W) -> Self {
        Self { inner, written: 0 }
    }

    fn write_all_checked(&mut self, buf: &[u8]) -> Result<(), String> {
        self.inner
            .write_all(buf)
            .map_err(|e| format!("NGSC write error: {e}"))?;
        self.written += buf.len();
        Ok(())
    }

    fn pad_to_8(&mut self) -> Result<(), String> {
        let rem = self.written & 7;
        if rem != 0 {
            let pad = [0u8; 8];
            self.write_all_checked(&pad[..8 - rem])?;
        }
        Ok(())
    }

    fn write_u64_le(&mut self, v: u64) -> Result<(), String> {
        self.write_all_checked(&v.to_le_bytes())
    }

    fn flush_checked(&mut self) -> Result<(), String> {
        self.inner.flush().map_err(|e| format!("NGSC flush error: {e}"))
    }
}

fn write_str_vec_c<W: Write>(w: &mut CountingWriter<W>, items: &[String]) -> Result<(), String> {
    let total_bytes: u64 = items.iter().map(|s| s.len() as u64).sum();
    w.write_u64_le(items.len() as u64)?;
    w.write_u64_le(total_bytes)?;
    let mut off = 0u64;
    w.write_u64_le(0)?;
    for s in items {
        off += s.len() as u64;
        w.write_u64_le(off)?;
    }
    for s in items {
        w.write_all_checked(s.as_bytes())?;
    }
    Ok(())
}

fn write_u8_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[u8]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    w.write_all_checked(items)
}

fn write_u32_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[u32]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len() * std::mem::size_of::<u32>())
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_f32_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[f32]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len() * std::mem::size_of::<f32>())
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_u8_section<W: Write>(w: &mut CountingWriter<W>, items: &[u8]) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    w.write_all_checked(items)
}

fn write_aligned_i8_section<W: Write>(w: &mut CountingWriter<W>, items: &[i8]) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe { std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len()) };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_u32_section<W: Write>(w: &mut CountingWriter<W>, items: &[u32]) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len() * std::mem::size_of::<u32>())
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_f32_section<W: Write>(w: &mut CountingWriter<W>, items: &[f32]) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len() * std::mem::size_of::<f32>())
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_str_pool_section<W: Write>(
    w: &mut CountingWriter<W>,
    offsets: &[u64],
    data: &[u8],
) -> Result<(), String> {
    let cnt = offsets.len().saturating_sub(1);
    w.pad_to_8()?;
    w.write_u64_le(cnt as u64)?;
    w.write_u64_le(data.len() as u64)?;
    let off_bytes = unsafe {
        std::slice::from_raw_parts(offsets.as_ptr() as *const u8, offsets.len() * std::mem::size_of::<u64>())
    };
    w.write_all_checked(off_bytes)?;
    w.write_all_checked(data)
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

#[inline]
fn skip_pad_to_8(data: &[u8], pos: &mut usize) -> Result<(), String> {
    let rem = *pos & 7;
    if rem != 0 {
        let pad = 8 - rem;
        if pad > data.len().saturating_sub(*pos) {
            return Err("Truncated NGSC alignment padding.".to_string());
        }
        *pos += pad;
    }
    Ok(())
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
    let mut out = Vec::with_capacity(cnt);
    for i in 0..cnt {
        out.push(blob[offsets[i]..offsets[i + 1]].to_owned());
    }
    Ok(out)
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

#[derive(Clone, Copy)]
struct MmapSpan {
    byte_off: usize,
    count: usize,
}

#[derive(Clone, Copy)]
struct MmapStrPool {
    offsets_byte_off: usize,
    count: usize,
    data_byte_off: usize,
    data_len: usize,
}

fn read_aligned_span<T>(data: &[u8], pos: &mut usize) -> Result<MmapSpan, String> {
    skip_pad_to_8(data, pos)?;
    let count = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC aligned section count overflow.".to_string())?;
    let byte_off = *pos;
    let nbytes = count
        .checked_mul(std::mem::size_of::<T>())
        .ok_or_else(|| "NGSC aligned section byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(byte_off) {
        return Err("Truncated NGSC aligned section.".to_string());
    }
    let align = std::mem::align_of::<T>();
    if count > 0 && ((data.as_ptr() as usize).wrapping_add(byte_off)) % align != 0 {
        return Err("Misaligned NGSC mmap section.".to_string());
    }
    *pos += nbytes;
    Ok(MmapSpan { byte_off, count })
}

fn read_aligned_str_pool(data: &[u8], pos: &mut usize) -> Result<MmapStrPool, String> {
    skip_pad_to_8(data, pos)?;
    let count = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string pool count overflow.".to_string())?;
    let data_len = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string pool byte overflow.".to_string())?;
    let offsets_byte_off = *pos;
    let off_count = count
        .checked_add(1)
        .ok_or_else(|| "NGSC string pool offset count overflow.".to_string())?;
    let off_bytes = off_count
        .checked_mul(8)
        .ok_or_else(|| "NGSC string pool offset bytes overflow.".to_string())?;
    if off_bytes > data.len().saturating_sub(offsets_byte_off) {
        return Err("Truncated NGSC string pool offsets.".to_string());
    }
    if ((data.as_ptr() as usize).wrapping_add(offsets_byte_off)) % std::mem::align_of::<u64>() != 0 {
        return Err("Misaligned NGSC string pool offsets.".to_string());
    }
    *pos += off_bytes;
    let data_byte_off = *pos;
    if data_len > data.len().saturating_sub(data_byte_off) {
        return Err("Truncated NGSC string pool bytes.".to_string());
    }
    *pos += data_len;
    // O(1) sanity check on first and last offset without faulting the middle of the file
    let first_off = u64::from_le_bytes(data[offsets_byte_off..offsets_byte_off + 8].try_into().unwrap());
    let last_pos = offsets_byte_off + count * 8;
    let last_off = u64::from_le_bytes(data[last_pos..last_pos + 8].try_into().unwrap());
    if first_off != 0 || last_off != data_len as u64 {
        return Err("Corrupt NGSC string pool offset bounds.".to_string());
    }
    Ok(MmapStrPool {
        offsets_byte_off,
        count,
        data_byte_off,
        data_len,
    })
}

pub(crate) struct FlatStrPool {
    pub(crate) offsets: Vec<u64>,
    pub(crate) data: Vec<u8>,
}

impl FlatStrPool {
    fn with_capacity(count: usize, bytes: usize) -> Self {
        let mut offsets = Vec::with_capacity(count + 1);
        offsets.push(0);
        Self {
            offsets,
            data: Vec::with_capacity(bytes),
        }
    }

    #[inline]
    fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[inline]
    fn push_bytes(&mut self, b: &[u8]) {
        self.data.extend_from_slice(b);
        self.offsets.push(self.data.len() as u64);
    }

    #[inline]
    fn push_str(&mut self, s: &str) {
        self.push_bytes(s.as_bytes());
    }

    #[inline]
    fn get_str(&self, i: usize) -> &str {
        let s = self.offsets[i] as usize;
        let e = self.offsets[i + 1] as usize;
        if s <= e && e <= self.data.len() {
            std::str::from_utf8(&self.data[s..e]).unwrap_or("")
        } else {
            ""
        }
    }

    fn heap_bytes(&self) -> usize {
        self.offsets.capacity() * std::mem::size_of::<u64>() + self.data.capacity()
    }
}

#[inline]
fn pool_str_at<'a>(offsets: &[u64], data: &'a [u8], idx: usize) -> &'a str {
    let s = offsets[idx] as usize;
    let e = offsets[idx + 1] as usize;
    if s <= e && e <= data.len() {
        std::str::from_utf8(&data[s..e]).unwrap_or("")
    } else {
        ""
    }
}

#[inline]
fn binary_search_str_pool(offsets: &[u64], data: &[u8], prefix_len: usize, target: &str) -> Option<usize> {
    let tb = target.as_bytes();
    let mut lo = 0usize;
    let mut hi = prefix_len;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let s = offsets[mid] as usize;
        let e = offsets[mid + 1] as usize;
        let cur = if s <= e && e <= data.len() { &data[s..e] } else { &[] };
        match cur.cmp(tb) {
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
            std::cmp::Ordering::Equal => return Some(mid),
        }
    }
    None
}

struct OwnedGraphData {
    inst_names: FlatStrPool,
    net_names: FlatStrPool,
    inst_master_ids: Vec<u32>,
    inst_logic_kinds: Vec<u8>,
    inst_hier_ids: Vec<u32>,
    inst_x_um: Vec<f32>,
    inst_y_um: Vec<f32>,
    inst_pin_offsets: Vec<u32>,
    inst_pin_name_ids: Vec<u32>,
    inst_pin_dir_roles: Vec<u8>,
    inst_pin_net_ids: Vec<u32>,
    net_const_vals: Vec<i8>,
    net_is_clock: Vec<u8>,
    net_drv_offsets: Vec<u32>,
    net_drv_node: Vec<u32>,
    net_drv_pin_id: Vec<u32>,
    net_drv_dir_role: Vec<u8>,
    net_ld_offsets: Vec<u32>,
    net_ld_node: Vec<u32>,
    net_ld_pin_id: Vec<u32>,
    net_ld_dir_role: Vec<u8>,
}

impl OwnedGraphData {
    fn heap_bytes(&self) -> usize {
        self.inst_names.heap_bytes()
            + self.net_names.heap_bytes()
            + self.inst_master_ids.capacity() * 4
            + self.inst_logic_kinds.capacity()
            + self.inst_hier_ids.capacity() * 4
            + self.inst_x_um.capacity() * 4
            + self.inst_y_um.capacity() * 4
            + self.inst_pin_offsets.capacity() * 4
            + self.inst_pin_name_ids.capacity() * 4
            + self.inst_pin_dir_roles.capacity()
            + self.inst_pin_net_ids.capacity() * 4
            + self.net_const_vals.capacity()
            + self.net_is_clock.capacity()
            + self.net_drv_offsets.capacity() * 4
            + self.net_drv_node.capacity() * 4
            + self.net_drv_pin_id.capacity() * 4
            + self.net_drv_dir_role.capacity()
            + self.net_ld_offsets.capacity() * 4
            + self.net_ld_node.capacity() * 4
            + self.net_ld_pin_id.capacity() * 4
            + self.net_ld_dir_role.capacity()
    }
}

struct MmapGraphData {
    mmap: Mmap,
    inst_names: MmapStrPool,
    net_names: MmapStrPool,
    inst_master_ids: MmapSpan,
    inst_logic_kinds: MmapSpan,
    inst_hier_ids: MmapSpan,
    inst_x_um: MmapSpan,
    inst_y_um: MmapSpan,
    inst_pin_offsets: MmapSpan,
    inst_pin_name_ids: MmapSpan,
    inst_pin_dir_roles: MmapSpan,
    inst_pin_net_ids: MmapSpan,
    net_const_vals: MmapSpan,
    net_is_clock: MmapSpan,
    net_drv_offsets: MmapSpan,
    net_drv_node: MmapSpan,
    net_drv_pin_id: MmapSpan,
    net_drv_dir_role: MmapSpan,
    net_ld_offsets: MmapSpan,
    net_ld_node: MmapSpan,
    net_ld_pin_id: MmapSpan,
    net_ld_dir_role: MmapSpan,
}

impl MmapGraphData {
    #[inline]
    fn slice_u8(&self, sp: MmapSpan) -> &[u8] {
        &self.mmap[sp.byte_off..sp.byte_off + sp.count]
    }
    #[inline]
    fn slice_i8(&self, sp: MmapSpan) -> &[i8] {
        if sp.count == 0 {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.mmap.as_ptr().add(sp.byte_off) as *const i8, sp.count) }
    }
    #[inline]
    fn slice_u32(&self, sp: MmapSpan) -> &[u32] {
        if sp.count == 0 {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.mmap.as_ptr().add(sp.byte_off) as *const u32, sp.count) }
    }
    #[inline]
    fn slice_f32(&self, sp: MmapSpan) -> &[f32] {
        if sp.count == 0 {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.mmap.as_ptr().add(sp.byte_off) as *const f32, sp.count) }
    }
    #[inline]
    fn pool_offsets(&self, p: MmapStrPool) -> &[u64] {
        unsafe {
            std::slice::from_raw_parts(self.mmap.as_ptr().add(p.offsets_byte_off) as *const u64, p.count + 1)
        }
    }
    #[inline]
    fn pool_data(&self, p: MmapStrPool) -> &[u8] {
        &self.mmap[p.data_byte_off..p.data_byte_off + p.data_len]
    }
}

enum GraphBacking {
    Owned(OwnedGraphData),
    Mmap(MmapGraphData),
}

/// Compact Rust CSR graph decoded directly from `DAFPNETL` v2 single-layer or overlay parts.
/// Backed either by contiguous `FlatStrPool` heap arrays (`Owned`) or zero-copy OS-shared `Mmap` (`NGSC0002`).
#[pyclass]
pub struct RsNetlistGraph {
    pub(crate) masters: Vec<String>,
    pub(crate) pin_names: Vec<String>,
    pub(crate) hierarchies: Vec<String>,
    pub(crate) sorted_net_prefix_len: usize,
    pub(crate) extra_net_index: FxHashMap<String, usize>,
    pub(crate) port_names: Vec<String>,
    pub(crate) port_dirs: Vec<u8>,
    pub(crate) port_nets: Vec<u32>,
    pub(crate) port_x_um: Vec<f32>,
    pub(crate) port_y_um: Vec<f32>,
    pub(crate) has_coords: bool,
    backing: GraphBacking,
    // Pin offsets (sparse, macro pins)
    pub(crate) pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)>,
    pub(crate) port_index: FxHashMap<String, u32>,
    pub(crate) pin_name_to_id: FxHashMap<String, u32>,
}

impl RsNetlistGraph {
    #[inline]
    pub(crate) fn inst_count(&self) -> usize {
        match &self.backing {
            GraphBacking::Owned(o) => o.inst_names.len(),
            GraphBacking::Mmap(m) => m.inst_names.count,
        }
    }

    #[inline]
    pub(crate) fn net_count(&self) -> usize {
        match &self.backing {
            GraphBacking::Owned(o) => o.net_names.len(),
            GraphBacking::Mmap(m) => m.net_names.count,
        }
    }

    #[inline]
    fn inst_names_raw_pool(&self) -> (&[u64], &[u8]) {
        match &self.backing {
            GraphBacking::Owned(o) => (&o.inst_names.offsets, &o.inst_names.data),
            GraphBacking::Mmap(m) => (m.pool_offsets(m.inst_names), m.pool_data(m.inst_names)),
        }
    }

    #[inline]
    fn net_names_raw_pool(&self) -> (&[u64], &[u8]) {
        match &self.backing {
            GraphBacking::Owned(o) => (&o.net_names.offsets, &o.net_names.data),
            GraphBacking::Mmap(m) => (m.pool_offsets(m.net_names), m.pool_data(m.net_names)),
        }
    }

    #[inline]
    pub(crate) fn inst_name_str(&self, idx: usize) -> &str {
        let (offs, data) = self.inst_names_raw_pool();
        pool_str_at(offs, data, idx)
    }

    #[inline]
    pub(crate) fn net_name_str(&self, idx: usize) -> &str {
        let (offs, data) = self.net_names_raw_pool();
        pool_str_at(offs, data, idx)
    }

    #[inline]
    pub(crate) fn find_inst_id_inner(&self, name: &str) -> Option<usize> {
        let (offs, data) = self.inst_names_raw_pool();
        binary_search_str_pool(offs, data, self.inst_count(), name)
    }

    #[inline]
    pub(crate) fn find_net_id_inner(&self, name: &str) -> Option<usize> {
        let (offs, data) = self.net_names_raw_pool();
        if let Some(idx) = binary_search_str_pool(offs, data, self.sorted_net_prefix_len, name) {
            return Some(idx);
        }
        self.extra_net_index.get(name).copied()
    }

    #[inline]
    pub(crate) fn inst_master_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_master_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_master_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_logic_kinds(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_logic_kinds,
            GraphBacking::Mmap(m) => m.slice_u8(m.inst_logic_kinds),
        }
    }
    #[inline]
    pub(crate) fn inst_hier_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_hier_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_hier_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_x_um(&self) -> &[f32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_x_um,
            GraphBacking::Mmap(m) => m.slice_f32(m.inst_x_um),
        }
    }
    #[inline]
    pub(crate) fn inst_y_um(&self) -> &[f32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_y_um,
            GraphBacking::Mmap(m) => m.slice_f32(m.inst_y_um),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_offsets),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_name_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_name_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_name_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_dir_roles(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_dir_roles,
            GraphBacking::Mmap(m) => m.slice_u8(m.inst_pin_dir_roles),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_net_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_net_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_net_ids),
        }
    }
    #[inline]
    pub(crate) fn net_const_vals(&self) -> &[i8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_const_vals,
            GraphBacking::Mmap(m) => m.slice_i8(m.net_const_vals),
        }
    }
    #[inline]
    pub(crate) fn net_is_clock(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_is_clock,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_is_clock),
        }
    }
    #[inline]
    pub(crate) fn net_drv_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_offsets),
        }
    }
    #[inline]
    pub(crate) fn net_drv_node(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_node,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_node),
        }
    }
    #[inline]
    pub(crate) fn net_drv_pin_id(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_pin_id,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_pin_id),
        }
    }
    #[inline]
    pub(crate) fn net_drv_dir_role(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_dir_role,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_drv_dir_role),
        }
    }
    #[inline]
    pub(crate) fn net_ld_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_offsets),
        }
    }
    #[inline]
    pub(crate) fn net_ld_node(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_node,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_node),
        }
    }
    #[inline]
    pub(crate) fn net_ld_pin_id(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_pin_id,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_pin_id),
        }
    }
    #[inline]
    pub(crate) fn net_ld_dir_role(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_dir_role,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_ld_dir_role),
        }
    }

    fn small_tables_heap_bytes(&self) -> usize {
        let str_vec_bytes = |v: &[String]| -> usize {
            v.len() * std::mem::size_of::<String>() + v.iter().map(|s| s.capacity()).sum::<usize>()
        };
        str_vec_bytes(&self.masters)
            + str_vec_bytes(&self.pin_names)
            + str_vec_bytes(&self.hierarchies)
            + str_vec_bytes(&self.port_names)
            + self.port_dirs.capacity()
            + self.port_nets.capacity() * 4
            + self.port_x_um.capacity() * 4
            + self.port_y_um.capacity() * 4
            + self.pin_offsets_um.capacity() * 24
            + self.port_index.capacity() * 40
            + self.pin_name_to_id.capacity() * 40
            + self.extra_net_index.capacity() * 48
    }

    pub(crate) fn private_heap_bytes(&self) -> usize {
        let small = self.small_tables_heap_bytes();
        match &self.backing {
            GraphBacking::Owned(o) => small + o.heap_bytes(),
            GraphBacking::Mmap(_) => small,
        }
    }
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
                    specs.into_iter().map(decode_one_cdc_part).collect::<Result<Vec<_>, _>>()?
                } else {
                    pool.as_ref()
                        .unwrap()
                        .install(|| specs.into_par_iter().map(decode_one_cdc_part).collect::<Result<Vec<_>, _>>())?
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

                // 2. Deduplicate unique live instances using BORROWED `&str` keys (ZERO String clones!)
                //    and realistic unique capacity (~1/3 of sum_local_insts, avoiding 3-4x hash table bloat).
                let (inst_names, inst_master_ids, inst_logic_kinds, inst_x_um, inst_y_um, hier_set) = {
                    let sum_local_insts: usize = decoded_parts.iter().map(|c| c.local_insts.len()).sum();
                    let max_chunk_insts: usize = decoded_parts.iter().map(|c| c.local_insts.len()).max().unwrap_or(0);
                    let est_insts = (sum_local_insts / 3).max(max_chunk_insts) + orphan_rows.len();
                    let mut inst_info: FxHashMap<&str, (u32, u8, f32, f32)> = FxHashMap::default();
                    inst_info.reserve(est_insts);
                    for (pi, ch) in decoded_parts.iter().enumerate() {
                        let mmap = &part_master_maps[pi];
                        let n_li = ch.local_insts.len();
                        for li in 0..n_li {
                            if let Some(ref lim) = ch.live_inst_mask {
                                if lim[li] == 0 {
                                    continue;
                                }
                            }
                            let iname = ch.local_insts.get_str(li);
                            if is_overlay || !inst_info.contains_key(iname) {
                                let lmid = ch.inst_master_ids[li] as usize;
                                let gmid = mmap.get(lmid).copied().unwrap_or(empty_master_id);
                                let lk = ch.inst_logic_kinds[li];
                                let (ix, iy) = if ch.has_coords {
                                    (dequant_u16(ch.inst_x_q[li], x0, x1), dequant_u16(ch.inst_y_q[li], y0, y1))
                                } else {
                                    (x0 as f32, y0 as f32)
                                };
                                inst_info.insert(iname, (gmid, lk, ix, iy));
                            }
                        }
                    }
                    for (iname, mname, lk, ix, iy) in &orphan_rows {
                        let gmid = master_to_id.get(mname.as_str()).copied().unwrap_or(empty_master_id);
                        inst_info.entry(iname.as_str()).or_insert((gmid, *lk, *ix, *iy));
                    }

                    let mut inst_entries: Vec<(&str, (u32, u8, f32, f32))> = inst_info.into_iter().collect();
                    if let Some(ref p) = pool {
                        p.install(|| inst_entries.par_sort_unstable_by(|a, b| a.0.cmp(b.0)));
                    } else {
                        inst_entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
                    }
                    let n_insts = inst_entries.len();
                    let total_inst_bytes: usize = inst_entries.iter().map(|(nm, _)| nm.len()).sum();

                    let mut inst_names = FlatStrPool::with_capacity(n_insts, total_inst_bytes);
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
                        inst_names.push_str(nm);
                        inst_master_ids.push(gmid);
                        inst_logic_kinds.push(lk);
                        if has_coords {
                            inst_x_um.push(ix);
                            inst_y_um.push(iy);
                        }
                    }
                    (inst_names, inst_master_ids, inst_logic_kinds, inst_x_um, inst_y_um, hier_set)
                };
                drop(orphan_rows);
                drop(master_to_id);
                drop(part_master_maps);

                let n_insts = inst_names.len();
                let mut hierarchies: Vec<String> = hier_set.into_keys().collect();
                hierarchies.sort_unstable();
                let mut hier_to_id: FxHashMap<&str, u32> = FxHashMap::default();
                hier_to_id.reserve(hierarchies.len());
                for (i, h) in hierarchies.iter().enumerate() {
                    hier_to_id.insert(h.as_str(), i as u32);
                }
                let inst_hier_ids: Vec<u32> = if let Some(ref p) = pool {
                    p.install(|| {
                        (0..n_insts)
                            .into_par_iter()
                            .map(|i| {
                                let nm = inst_names.get_str(i);
                                let h = match nm.rfind('/') {
                                    Some(pos) => &nm[..pos],
                                    None => "",
                                };
                                hier_to_id[h]
                            })
                            .collect()
                    })
                } else {
                    (0..n_insts)
                        .map(|i| {
                            let nm = inst_names.get_str(i);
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

                // Borrowed `&str` map references `inst_names` flat pool directly (ZERO String clones!)
                let part_inst_maps: Vec<Vec<u32>> = {
                    let mut inst_to_id_ref: FxHashMap<&str, u32> = FxHashMap::default();
                    inst_to_id_ref.reserve(n_insts);
                    for i in 0..n_insts {
                        inst_to_id_ref.insert(inst_names.get_str(i), i as u32);
                    }
                    if let Some(ref p) = pool {
                        p.install(|| {
                            decoded_parts
                                .par_iter()
                                .map(|ch| {
                                    let n_li = ch.local_insts.len();
                                    let mut imap = Vec::with_capacity(n_li);
                                    for li in 0..n_li {
                                        let iname = ch.local_insts.get_str(li);
                                        imap.push(inst_to_id_ref.get(iname).copied().unwrap_or(u32::MAX));
                                    }
                                    imap
                                })
                                .collect()
                        })
                    } else {
                        decoded_parts
                            .iter()
                            .map(|ch| {
                                let n_li = ch.local_insts.len();
                                let mut imap = Vec::with_capacity(n_li);
                                for li in 0..n_li {
                                    let iname = ch.local_insts.get_str(li);
                                    imap.push(inst_to_id_ref.get(iname).copied().unwrap_or(u32::MAX));
                                }
                                imap
                            })
                            .collect()
                    }
                };

                // Immediately free chunk-local instance tables (~500-800 MB on 2.5M DB) BEFORE allocating net_names & CSR!
                for ch in &mut decoded_parts {
                    ch.local_insts.clear_and_free();
                    ch.local_masters = Vec::new();
                    ch.local_pins = Vec::new();
                    ch.inst_master_ids = Vec::new();
                    ch.inst_logic_kinds = Vec::new();
                    ch.inst_x_q = Vec::new();
                    ch.inst_y_q = Vec::new();
                    ch.live_inst_mask = None;
                }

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
                                decoded_parts[pa]
                                    .net_names
                                    .get_bytes(na)
                                    .cmp(decoded_parts[pb].net_names.get_bytes(nb))
                            });
                        });
                    } else {
                        net_order.sort_unstable_by(|&(pa, na), &(pb, nb)| {
                            decoded_parts[pa]
                                .net_names
                                .get_bytes(na)
                                .cmp(decoded_parts[pb].net_names.get_bytes(nb))
                        });
                    }
                }

                // Pass A: count pins per inst, total conns, and exact net name bytes
                let mut inst_pin_counts: Vec<u32> = vec![0u32; n_insts];
                let mut total_conns = 0usize;
                let mut total_net_bytes = 0usize;
                for &(pi, ni) in &net_order {
                    let ch = &decoded_parts[pi];
                    total_net_bytes += ch.net_names.get_bytes(ni).len();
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

                let mut net_names = FlatStrPool::with_capacity(total_nets + ports.len(), total_net_bytes);
                let mut net_const_vals: Vec<i8> = Vec::with_capacity(total_nets + ports.len());
                let mut net_is_clock: Vec<u8> = Vec::with_capacity(total_nets + ports.len());

                let mut inst_pin_offsets: Vec<u32> = Vec::with_capacity(n_insts + 1);
                let mut acc = 0u32;
                inst_pin_offsets.push(0);
                for &c in &inst_pin_counts {
                    acc += c;
                    inst_pin_offsets.push(acc);
                }
                drop(inst_pin_counts);
                let mut inst_pin_cursor = inst_pin_offsets[..n_insts].to_vec();
                let mut inst_pin_name_ids = vec![0u32; total_conns];
                let mut inst_pin_dir_roles = vec![0u8; total_conns];
                let mut inst_pin_net_ids = vec![0u32; total_conns];
                let mut pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)> = FxHashMap::default();

                // Populate flat `net_names` pool (ZERO per-net String allocs!), inst CSR, and pin offsets
                for &(pi, ni) in &net_order {
                    let ch = &decoded_parts[pi];
                    let gnid = net_names.len() as u32;
                    net_names.push_bytes(ch.net_names.get_bytes(ni));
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
                drop(inst_pin_cursor);
                drop(pool);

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
                    let pnid = if let Some(idx) = binary_search_str_pool(
                        &net_names.offsets,
                        &net_names.data,
                        sorted_net_prefix_len,
                        pnet.as_str(),
                    ) {
                        idx as u32
                    } else if let Some(&idx) = extra_net_index.get(&pnet) {
                        idx as u32
                    } else {
                        let id = net_names.len() as u32;
                        net_names.push_str(&pnet);
                        extra_net_index.insert(pnet, id as usize);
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
                drop(drv_counts);
                let mut net_ld_offsets = Vec::with_capacity(n_nets + 1);
                let mut l_acc = 0u32;
                net_ld_offsets.push(0);
                for &c in &ld_counts {
                    l_acc += c;
                    net_ld_offsets.push(l_acc);
                }
                drop(ld_counts);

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
                drop(drv_cur);
                drop(ld_cur);
                maybe_malloc_trim();

                Ok(RsNetlistGraph {
                    masters,
                    pin_names,
                    hierarchies,
                    sorted_net_prefix_len,
                    extra_net_index,
                    port_names,
                    port_dirs,
                    port_nets,
                    port_x_um,
                    port_y_um,
                    has_coords,
                    backing: GraphBacking::Owned(OwnedGraphData {
                        inst_names,
                        net_names,
                        inst_master_ids,
                        inst_logic_kinds,
                        inst_hier_ids,
                        inst_x_um,
                        inst_y_um,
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
                    }),
                    pin_offsets_um,
                    port_index,
                    pin_name_to_id,
                })
            })
            .map_err(PyValueError::new_err)?;
        Ok(built)
    }

    fn n_insts(&self) -> usize { self.inst_count() }
    fn n_nets(&self) -> usize { self.net_count() }
    fn n_ports(&self) -> usize { self.port_names.len() }
    fn has_coords_flag(&self) -> bool { self.has_coords }
    fn is_mmap_backed(&self) -> bool { matches!(self.backing, GraphBacking::Mmap(_)) }
    fn memory_bytes(&self) -> usize { self.private_heap_bytes() }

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
        if idx >= self.inst_count() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        Ok(self.inst_name_str(idx).to_owned())
    }
    fn net_name(&self, idx: usize) -> PyResult<String> {
        if idx >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        Ok(self.net_name_str(idx).to_owned())
    }
    fn inst_master(&self, idx: usize) -> PyResult<String> {
        let mid = *self.inst_master_ids().get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))? as usize;
        Ok(self.masters[mid].clone())
    }
    fn inst_logic_kind(&self, idx: usize) -> PyResult<&'static str> {
        let lk = *self.inst_logic_kinds().get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))?;
        Ok(code_to_logic_kind(lk))
    }
    fn inst_logic_kind_code(&self, idx: usize) -> PyResult<u8> {
        self.inst_logic_kinds().get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_hier(&self, idx: usize) -> PyResult<String> {
        let hid = *self.inst_hier_ids().get(idx).ok_or_else(|| PyValueError::new_err("inst_id out of range"))? as usize;
        Ok(self.hierarchies[hid].clone())
    }
    fn inst_x(&self, idx: usize) -> PyResult<f32> {
        self.inst_x_um().get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_y(&self, idx: usize) -> PyResult<f32> {
        self.inst_y_um().get(idx).copied().ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn net_const(&self, idx: usize) -> PyResult<i8> {
        self.net_const_vals().get(idx).copied().ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn net_is_clock_val(&self, idx: usize) -> PyResult<u8> {
        self.net_is_clock().get(idx).copied().ok_or_else(|| PyValueError::new_err("net_id out of range"))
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
        self.find_inst_id_inner(name)
    }
    fn find_net_id(&self, name: &str) -> Option<usize> {
        self.find_net_id_inner(name)
    }
    fn find_port_id(&self, name: &str) -> Option<usize> {
        self.port_index.get(name).map(|&id| id as usize)
    }

    /// Returns `[(pin_name, direction_str, role_str, net_id), ...]`.
    fn inst_pins_raw(&self, inst_id: usize) -> PyResult<Vec<(String, &'static str, &'static str, u32)>> {
        if inst_id >= self.inst_count() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        let ipo = self.inst_pin_offsets();
        let ipn = self.inst_pin_name_ids();
        let ipdr = self.inst_pin_dir_roles();
        let ipnet = self.inst_pin_net_ids();
        let s = ipo[inst_id] as usize;
        let e = ipo[inst_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let dr = ipdr[k];
            out.push((
                self.pin_names[ipn[k] as usize].clone(),
                code_to_pin_dir((dr >> 4) & 0xF),
                code_to_pin_role(dr & 0xF),
                ipnet[k],
            ));
        }
        Ok(out)
    }

    /// Returns `[(is_port, node_id, pin_name, direction_str, role_str), ...]`.
    fn net_drivers_raw(&self, net_id: usize) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let ndo = self.net_drv_offsets();
        let ndn = self.net_drv_node();
        let ndp = self.net_drv_pin_id();
        let nddr = self.net_drv_dir_role();
        let s = ndo[net_id] as usize;
        let e = ndo[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = ndn[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = ndp[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = nddr[k];
            out.push((is_port, nid, pname, code_to_pin_dir((dr >> 4) & 0xF), code_to_pin_role(dr & 0xF)));
        }
        Ok(out)
    }

    fn net_loads_raw(&self, net_id: usize) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let nlo = self.net_ld_offsets();
        let nln = self.net_ld_node();
        let nlp = self.net_ld_pin_id();
        let nldr = self.net_ld_dir_role();
        let s = nlo[net_id] as usize;
        let e = nlo[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = nln[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = nlp[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = nldr[k];
            out.push((is_port, nid, pname, code_to_pin_dir((dr >> 4) & 0xF), code_to_pin_role(dr & 0xF)));
        }
        Ok(out)
    }

    fn net_driver_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_count() {
            0
        } else {
            let ndo = self.net_drv_offsets();
            (ndo[net_id + 1] - ndo[net_id]) as usize
        }
    }

    fn net_load_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_count() {
            0
        } else {
            let nlo = self.net_ld_offsets();
            (nlo[net_id + 1] - nlo[net_id]) as usize
        }
    }

    fn net_has_clock_load(&self, net_id: usize) -> bool {
        if net_id >= self.net_count() {
            return false;
        }
        if self.net_is_clock()[net_id] != 0 {
            return true;
        }
        let nlo = self.net_ld_offsets();
        let nldr = self.net_ld_dir_role();
        let s = nlo[net_id] as usize;
        let e = nlo[net_id + 1] as usize;
        for &dr in &nldr[s..e] {
            if (dr & 0xF) == 3 {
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
                let n_insts = self.inst_count();
                let imids = self.inst_master_ids();
                let ilks = self.inst_logic_kinds();
                for iid in 0..n_insts {
                    let iname = self.inst_name_str(iid);
                    if match_ci(iname, &low, pchars_ref, use_glob) {
                        let m = self.masters[imids[iid] as usize].clone();
                        let lk = code_to_logic_kind(ilks[iid]);
                        out.push(Hit::Inst(iname.to_owned(), m, lk));
                        if out.len() >= limit {
                            return out;
                        }
                    }
                }
            }
            if kind_s == "all" || kind_s == "net" {
                let n_nets = self.net_count();
                let nlo = self.net_ld_offsets();
                let ndo = self.net_drv_offsets();
                for nid in 0..n_nets {
                    let nname = self.net_name_str(nid);
                    if nname.starts_with("__CONST_") {
                        continue;
                    }
                    if match_ci(nname, &low, pchars_ref, use_glob) {
                        let fanout = (nlo[nid + 1] - nlo[nid]) as usize;
                        let drvs = (ndo[nid + 1] - ndo[nid]) as usize;
                        out.push(Hit::Net(nname.to_owned(), fanout, drvs));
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
            let n_insts = self.inst_count();
            let n_nets = self.net_count();
            let ipo = self.inst_pin_offsets();
            let ipn = self.inst_pin_name_ids();
            if let Some(sl) = q_owned.rfind('/') {
                let inst_part = &q_owned[..sl];
                let pin_part_low = q_owned[sl + 1..].to_ascii_lowercase();
                let inst_part_low = inst_part.to_ascii_lowercase();
                let suffix = format!("/{inst_part}");
                for iid in 0..n_insts {
                    let name = self.inst_name_str(iid);
                    if name.ends_with(&suffix) || name.to_ascii_lowercase() == inst_part_low {
                        let s = ipo[iid] as usize;
                        let e = ipo[iid + 1] as usize;
                        for k in s..e {
                            let pnm = &self.pin_names[ipn[k] as usize];
                            if pnm.to_ascii_lowercase() == pin_part_low {
                                return Some((
                                    "pin".to_string(),
                                    iid,
                                    pnm.clone(),
                                    format!("{name}/{pnm}"),
                                ));
                            }
                        }
                        return Some(("instance".to_string(), iid, String::new(), name.to_owned()));
                    }
                }
            }
            for iid in 0..n_insts {
                let name = self.inst_name_str(iid);
                if name.to_ascii_lowercase().ends_with(&low) {
                    return Some(("instance".to_string(), iid, String::new(), name.to_owned()));
                }
            }
            for nid in 0..n_nets {
                let name = self.net_name_str(nid);
                if name.to_ascii_lowercase().ends_with(&low) {
                    return Some(("net".to_string(), nid, String::new(), name.to_owned()));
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
        if inst_id >= self.inst_count() {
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
            let ipo = self.inst_pin_offsets();
            let ipn = self.inst_pin_name_ids();
            let ipdr = self.inst_pin_dir_roles();
            let ipnet = self.inst_pin_net_ids();
            let ndo = self.net_drv_offsets();
            let nlo = self.net_ld_offsets();
            let s = ipo[inst_id] as usize;
            let e = ipo[inst_id + 1] as usize;
            let total_pins = e - s;
            let mut matched: Vec<usize> = Vec::with_capacity(if q_low.is_empty() { total_pins } else { total_pins.min(256) });
            for k in s..e {
                let dr = ipdr[k];
                let pdir_code = (dr >> 4) & 0xF;
                if want_dir_code != 0 && pdir_code != want_dir_code {
                    continue;
                }
                if !q_low.is_empty() {
                    let pnm = &self.pin_names[ipn[k] as usize];
                    if !pnm.to_ascii_lowercase().contains(&q_low) {
                        let nnm = self.net_name_str(ipnet[k] as usize);
                        if !nnm.to_ascii_lowercase().contains(&q_low) {
                            continue;
                        }
                    }
                }
                matched.push(k);
            }
            matched.sort_unstable_by(|&a, &b| {
                self.pin_names[ipn[a] as usize].cmp(&self.pin_names[ipn[b] as usize])
            });
            let filtered_count = matched.len();
            let page_end = (offset.saturating_add(lim)).min(filtered_count);
            let mut out = Vec::with_capacity(page_end.saturating_sub(offset));
            if offset < page_end {
                for &k in &matched[offset..page_end] {
                    let dr = ipdr[k];
                    let nid = ipnet[k] as usize;
                    let drv_cnt = (ndo[nid + 1] - ndo[nid]) as usize;
                    let fo_cnt = (nlo[nid + 1] - nlo[nid]) as usize;
                    out.push((
                        self.pin_names[ipn[k] as usize].clone(),
                        code_to_pin_dir((dr >> 4) & 0xF),
                        code_to_pin_role(dr & 0xF),
                        self.net_name_str(nid).to_owned(),
                        drv_cnt,
                        fo_cnt,
                    ));
                }
            }
            (total_pins, filtered_count, out)
        });
        Ok(res)
    }

    /// Atomically serialize this pre-built CSR graph to local disk (`NGSC0002`, 8-byte aligned for zero-copy `mmap`).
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
                    let mut w = CountingWriter::new(BufWriter::with_capacity(1024 * 1024, file));
                    // 16-byte aligned header: magic(8) + endian_le(1) + has_coords(1) + reserved(6)
                    w.write_all_checked(NGSC_MAGIC)?;
                    let hdr_flags = [1u8, if self.has_coords { 1u8 } else { 0u8 }, 0, 0, 0, 0, 0, 0];
                    w.write_all_checked(&hdr_flags)?;
                    w.write_u64_le(self.sorted_net_prefix_len as u64)?;
                    // Small metadata tables (loaded into small heap Vecs/Maps on open)
                    write_str_vec_c(&mut w, &self.masters)?;
                    write_str_vec_c(&mut w, &self.pin_names)?;
                    write_str_vec_c(&mut w, &self.hierarchies)?;
                    write_str_vec_c(&mut w, &self.port_names)?;
                    write_u8_slice_c(&mut w, &self.port_dirs)?;
                    write_u32_slice_c(&mut w, &self.port_nets)?;
                    write_f32_slice_c(&mut w, &self.port_x_um)?;
                    write_f32_slice_c(&mut w, &self.port_y_um)?;
                    w.write_u64_le(self.pin_offsets_um.len() as u64)?;
                    let mut po_buf = [0u8; 16];
                    for (&(iid, pid_k), &(dx, dy)) in &self.pin_offsets_um {
                        po_buf[0..4].copy_from_slice(&iid.to_le_bytes());
                        po_buf[4..8].copy_from_slice(&pid_k.to_le_bytes());
                        po_buf[8..12].copy_from_slice(&dx.to_le_bytes());
                        po_buf[12..16].copy_from_slice(&dy.to_le_bytes());
                        w.write_all_checked(&po_buf)?;
                    }
                    // Large aligned zero-copy mmap sections
                    let (inst_offs, inst_data) = self.inst_names_raw_pool();
                    let (net_offs, net_data) = self.net_names_raw_pool();
                    write_aligned_str_pool_section(&mut w, inst_offs, inst_data)?;
                    write_aligned_str_pool_section(&mut w, net_offs, net_data)?;
                    write_aligned_u32_section(&mut w, self.inst_master_ids())?;
                    write_aligned_u8_section(&mut w, self.inst_logic_kinds())?;
                    write_aligned_u32_section(&mut w, self.inst_hier_ids())?;
                    write_aligned_f32_section(&mut w, self.inst_x_um())?;
                    write_aligned_f32_section(&mut w, self.inst_y_um())?;
                    write_aligned_u32_section(&mut w, self.inst_pin_offsets())?;
                    write_aligned_u32_section(&mut w, self.inst_pin_name_ids())?;
                    write_aligned_u8_section(&mut w, self.inst_pin_dir_roles())?;
                    write_aligned_u32_section(&mut w, self.inst_pin_net_ids())?;
                    write_aligned_i8_section(&mut w, self.net_const_vals())?;
                    write_aligned_u8_section(&mut w, self.net_is_clock())?;
                    write_aligned_u32_section(&mut w, self.net_drv_offsets())?;
                    write_aligned_u32_section(&mut w, self.net_drv_node())?;
                    write_aligned_u32_section(&mut w, self.net_drv_pin_id())?;
                    write_aligned_u8_section(&mut w, self.net_drv_dir_role())?;
                    write_aligned_u32_section(&mut w, self.net_ld_offsets())?;
                    write_aligned_u32_section(&mut w, self.net_ld_node())?;
                    write_aligned_u32_section(&mut w, self.net_ld_pin_id())?;
                    write_aligned_u8_section(&mut w, self.net_ld_dir_role())?;
                    w.write_all_checked(NGSC_FOOTER)?;
                    w.flush_checked()?;
                    Ok(w.written as u64)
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

    /// Open a pre-built `NGSC0002` snapshot directly as a zero-copy OS-shared `mmap` (zero heap copy of CSR/strings).
    #[staticmethod]
    fn load_snapshot_rs(py: Python<'_>, path: &str) -> PyResult<Self> {
        let path_owned = path.to_string();
        let loaded = py
            .allow_threads(|| -> Result<RsNetlistGraph, String> {
                let file = File::open(&path_owned).map_err(|e| format!("NGSC open error: {e}"))?;
                let mmap = unsafe { Mmap::map(&file).map_err(|e| format!("NGSC mmap error: {e}"))? };
                let (
                    has_coords,
                    sorted_net_prefix_len,
                    masters,
                    pin_names,
                    hierarchies,
                    port_names,
                    port_dirs,
                    port_nets,
                    port_x_um,
                    port_y_um,
                    pin_offsets_um,
                    inst_names_sp,
                    net_names_sp,
                    inst_master_ids_sp,
                    inst_logic_kinds_sp,
                    inst_hier_ids_sp,
                    inst_x_um_sp,
                    inst_y_um_sp,
                    inst_pin_offsets_sp,
                    inst_pin_name_ids_sp,
                    inst_pin_dir_roles_sp,
                    inst_pin_net_ids_sp,
                    net_const_vals_sp,
                    net_is_clock_sp,
                    net_drv_offsets_sp,
                    net_drv_node_sp,
                    net_drv_pin_id_sp,
                    net_drv_dir_role_sp,
                    net_ld_offsets_sp,
                    net_ld_node_sp,
                    net_ld_pin_id_sp,
                    net_ld_dir_role_sp,
                    extra_net_index,
                    port_index,
                    pin_name_to_id,
                ) = {
                    let data: &[u8] = &mmap;
                    if data.len() < 32 || &data[0..8] != NGSC_MAGIC {
                        return Err("Invalid or outdated NGSC snapshot magic.".to_string());
                    }
                    if &data[data.len() - 8..] != NGSC_FOOTER {
                        return Err("Truncated or corrupt NGSC snapshot footer.".to_string());
                    }
                    let payload = &data[..data.len() - 8];
                    if payload[8] != 1 {
                        return Err("Unsupported NGSC endianness.".to_string());
                    }
                    let has_coords = payload[9] != 0;
                    let mut pos = 16usize;
                    let sorted_net_prefix_len = usize::try_from(read_u64_le(payload, &mut pos)?)
                        .map_err(|_| "NGSC sorted_net_prefix_len overflow.".to_string())?;
                    let masters = read_str_vec(payload, &mut pos)?;
                    let pin_names = read_str_vec(payload, &mut pos)?;
                    let hierarchies = read_str_vec(payload, &mut pos)?;
                    let port_names = read_str_vec(payload, &mut pos)?;
                    let port_dirs = read_u8_vec(payload, &mut pos)?;
                    let port_nets = read_u32_vec(payload, &mut pos)?;
                    let port_x_um = read_f32_vec(payload, &mut pos)?;
                    let port_y_um = read_f32_vec(payload, &mut pos)?;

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

                    // Validate aligned zero-copy spans without copying bytes into heap
                    let inst_names_sp = read_aligned_str_pool(payload, &mut pos)?;
                    let net_names_sp = read_aligned_str_pool(payload, &mut pos)?;
                    let inst_master_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let inst_logic_kinds_sp = read_aligned_span::<u8>(payload, &mut pos)?;
                    let inst_hier_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let inst_x_um_sp = read_aligned_span::<f32>(payload, &mut pos)?;
                    let inst_y_um_sp = read_aligned_span::<f32>(payload, &mut pos)?;
                    let inst_pin_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let inst_pin_name_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let inst_pin_dir_roles_sp = read_aligned_span::<u8>(payload, &mut pos)?;
                    let inst_pin_net_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_const_vals_sp = read_aligned_span::<i8>(payload, &mut pos)?;
                    let net_is_clock_sp = read_aligned_span::<u8>(payload, &mut pos)?;
                    let net_drv_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_drv_node_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_drv_pin_id_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_drv_dir_role_sp = read_aligned_span::<u8>(payload, &mut pos)?;
                    let net_ld_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_ld_node_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_ld_pin_id_sp = read_aligned_span::<u32>(payload, &mut pos)?;
                    let net_ld_dir_role_sp = read_aligned_span::<u8>(payload, &mut pos)?;

                    let n_insts = inst_names_sp.count;
                    let n_nets = net_names_sp.count;
                    if pos != payload.len()
                        || sorted_net_prefix_len > n_nets
                        || inst_master_ids_sp.count != n_insts
                        || inst_logic_kinds_sp.count != n_insts
                        || inst_hier_ids_sp.count != n_insts
                        || inst_pin_offsets_sp.count != n_insts + 1
                        || inst_pin_name_ids_sp.count != inst_pin_dir_roles_sp.count
                        || inst_pin_name_ids_sp.count != inst_pin_net_ids_sp.count
                        || net_const_vals_sp.count != n_nets
                        || net_is_clock_sp.count != n_nets
                        || net_drv_offsets_sp.count != n_nets + 1
                        || net_drv_node_sp.count != net_drv_pin_id_sp.count
                        || net_drv_node_sp.count != net_drv_dir_role_sp.count
                        || net_ld_offsets_sp.count != n_nets + 1
                        || net_ld_node_sp.count != net_ld_pin_id_sp.count
                        || net_ld_node_sp.count != net_ld_dir_role_sp.count
                    {
                        return Err("Corrupt NGSC snapshot section lengths or trailing bytes.".to_string());
                    }

                    let mut extra_net_index: FxHashMap<String, usize> = FxHashMap::default();
                    if sorted_net_prefix_len < n_nets {
                        let net_offs = unsafe {
                            std::slice::from_raw_parts(
                                payload.as_ptr().add(net_names_sp.offsets_byte_off) as *const u64,
                                net_names_sp.count + 1,
                            )
                        };
                        let net_blob = &payload[net_names_sp.data_byte_off..net_names_sp.data_byte_off + net_names_sp.data_len];
                        for i in sorted_net_prefix_len..n_nets {
                            extra_net_index.insert(pool_str_at(net_offs, net_blob, i).to_owned(), i);
                        }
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

                    (
                        has_coords,
                        sorted_net_prefix_len,
                        masters,
                        pin_names,
                        hierarchies,
                        port_names,
                        port_dirs,
                        port_nets,
                        port_x_um,
                        port_y_um,
                        pin_offsets_um,
                        inst_names_sp,
                        net_names_sp,
                        inst_master_ids_sp,
                        inst_logic_kinds_sp,
                        inst_hier_ids_sp,
                        inst_x_um_sp,
                        inst_y_um_sp,
                        inst_pin_offsets_sp,
                        inst_pin_name_ids_sp,
                        inst_pin_dir_roles_sp,
                        inst_pin_net_ids_sp,
                        net_const_vals_sp,
                        net_is_clock_sp,
                        net_drv_offsets_sp,
                        net_drv_node_sp,
                        net_drv_pin_id_sp,
                        net_drv_dir_role_sp,
                        net_ld_offsets_sp,
                        net_ld_node_sp,
                        net_ld_pin_id_sp,
                        net_ld_dir_role_sp,
                        extra_net_index,
                        port_index,
                        pin_name_to_id,
                    )
                };

                Ok(RsNetlistGraph {
                    masters,
                    pin_names,
                    hierarchies,
                    sorted_net_prefix_len,
                    extra_net_index,
                    port_names,
                    port_dirs,
                    port_nets,
                    port_x_um,
                    port_y_um,
                    has_coords,
                    backing: GraphBacking::Mmap(MmapGraphData {
                        mmap,
                        inst_names: inst_names_sp,
                        net_names: net_names_sp,
                        inst_master_ids: inst_master_ids_sp,
                        inst_logic_kinds: inst_logic_kinds_sp,
                        inst_hier_ids: inst_hier_ids_sp,
                        inst_x_um: inst_x_um_sp,
                        inst_y_um: inst_y_um_sp,
                        inst_pin_offsets: inst_pin_offsets_sp,
                        inst_pin_name_ids: inst_pin_name_ids_sp,
                        inst_pin_dir_roles: inst_pin_dir_roles_sp,
                        inst_pin_net_ids: inst_pin_net_ids_sp,
                        net_const_vals: net_const_vals_sp,
                        net_is_clock: net_is_clock_sp,
                        net_drv_offsets: net_drv_offsets_sp,
                        net_drv_node: net_drv_node_sp,
                        net_drv_pin_id: net_drv_pin_id_sp,
                        net_drv_dir_role: net_drv_dir_role_sp,
                        net_ld_offsets: net_ld_offsets_sp,
                        net_ld_node: net_ld_node_sp,
                        net_ld_pin_id: net_ld_pin_id_sp,
                        net_ld_dir_role: net_ld_dir_role_sp,
                    }),
                    pin_offsets_um,
                    port_index,
                    pin_name_to_id,
                })
            })
            .map_err(PyValueError::new_err)?;
        Ok(loaded)
    }

    /// Native GIL-free Fusion-Compiler-style Data Flyline BFS over compact Rust CSR arrays.
    ///
    /// Eliminates tens of thousands of Python↔Rust FFI boundary crossings and temporary tuple/string
    /// allocations per click on high-fanout Memories / FFs / Combi cells (`max_fanout` up to 8192).
    #[pyo3(signature = (
        targets,
        mode = "through_combi",
        direction = "both",
        max_depth = 16,
        max_fanout = 512,
        max_lines = 600,
        include_clock = false,
        include_port = true,
        endpoint_kinds = None,
        min_distance_um = 0.0,
        bundle_by_module = false,
        scene_inst_xy = None,
        scene_port_xy = None,
        extra_coords_um = None,
        max_visited_per_target = 25_000
    ))]
    #[allow(clippy::too_many_arguments)]
    fn query_flylines_rs<'py>(
        &self,
        py: Python<'py>,
        targets: Vec<String>,
        mode: &str,
        direction: &str,
        max_depth: i32,
        max_fanout: i32,
        max_lines: i32,
        include_clock: bool,
        include_port: bool,
        endpoint_kinds: Option<Vec<String>>,
        min_distance_um: f64,
        bundle_by_module: bool,
        scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
        scene_port_xy: Option<HashMap<String, (f64, f64)>>,
        extra_coords_um: Option<HashMap<String, (f64, f64)>>,
        max_visited_per_target: usize,
    ) -> PyResult<Py<PyDict>> {
        const PORT_TAG_BIT: u32 = 0x8000_0000;
        const NODE_ID_MASK: u32 = 0x7FFF_FFFF;
        const PIN_NONE: u32 = u32::MAX;
        const KIND_MACRO: u8 = 0;
        const KIND_FF: u8 = 1;
        const KIND_LAT: u8 = 2;
        const KIND_STD: u8 = 3;
        const KIND_PORT: u8 = 4;

        #[inline]
        fn round_n(v: f64, scale: f64) -> f64 {
            let r = (v * scale).round() / scale;
            if r == 0.0 { 0.0 } else { r }
        }

        #[inline]
        fn fly_kind_str(code: u8) -> &'static str {
            match code {
                KIND_MACRO => "macro",
                KIND_FF => "ff",
                KIND_LAT => "lat",
                KIND_PORT => "port",
                _ => "std",
            }
        }

        fn module_group_key(name: &str, kind: u8) -> String {
            if kind == KIND_PORT {
                return "IO_PORTS".to_string();
            }
            if kind == KIND_MACRO {
                return name.to_string();
            }
            let mut parts = name.split('/').filter(|p| !p.is_empty());
            let Some(first) = parts.next() else {
                return name.to_string();
            };
            let Some(second) = parts.next() else {
                return first.to_string();
            };
            if parts.next().is_some() {
                format!("{first}/{second}")
            } else {
                first.to_string()
            }
        }

        struct ResolvedTargetOut {
            name: String,
            kind: &'static str,
            x_um: f64,
            y_um: f64,
        }

        // Compact 24-byte value inside `line_records` (coords/kinds resolved only for final shown lines or bundles!)
        struct LineVal {
            hops: u32,
            net_id: u32,
            weight: u32,
            distance_um: f64,
        }

        // Compact 40-byte record during top-K bucketing/sorting (down from 112 bytes)
        struct CompactLine {
            dir_u8: u8, // 0 = fanin, 1 = fanout
            src_tagged: u32,
            dst_tagged: u32,
            src_pin_id: u32,
            dst_pin_id: u32,
            hops: u32,
            net_id: u32,
            weight: u32,
            distance_um: f64,
        }

        struct ShownLineOut {
            dir_u8: u8,
            src_tagged: u32,
            dst_tagged: u32,
            src_pin_id: u32,
            dst_pin_id: u32,
            src_kind: u8,
            dst_kind: u8,
            src_x: f64,
            src_y: f64,
            src_dx: f64,
            src_dy: f64,
            dst_x: f64,
            dst_y: f64,
            dst_dx: f64,
            dst_dy: f64,
            hops: u32,
            net_id: u32,
            distance_um: f64,
            weight: u32,
        }

        struct BundleOut {
            dir_u8: u8,
            target_name: String,
            group_name: String,
            src_x_um: f64,
            src_y_um: f64,
            dst_x_um: f64,
            dst_y_um: f64,
            count: u32,
            avg_distance_um: f64,
            max_distance_um: f64,
            sample_nets: Vec<String>,
        }

        struct FlylineResult {
            eff_depth: u32,
            eff_max_fanout: usize,
            resolved_targets: Vec<ResolvedTargetOut>,
            missing_targets: Vec<String>,
            shown_lines: Vec<ShownLineOut>,
            bundles: Vec<BundleOut>,
            total_fanin: usize,
            total_fanout: usize,
            total_lines: usize,
            truncated: bool,
            skipped_high_fanout_nets: usize,
            skipped_clock_nets: usize,
            unique_fanin_endpoints: usize,
            unique_fanout_endpoints: usize,
            max_distance_um: f64,
            avg_distance_um: f64,
            query_ms: f64,
        }

        let mode_owned = mode.to_string();
        let dir_owned = direction.to_string();

        let result = py.allow_threads(|| -> FlylineResult {
            let t0 = Instant::now();

            let n_insts = self.inst_count();
            let n_nets = self.net_count();
            let inst_x_arr = self.inst_x_um();
            let inst_y_arr = self.inst_y_um();
            let inst_lks = self.inst_logic_kinds();
            let inst_pin_offs = self.inst_pin_offsets();
            let inst_pin_nids = self.inst_pin_name_ids();
            let inst_pin_drs = self.inst_pin_dir_roles();
            let inst_pin_nets = self.inst_pin_net_ids();
            let net_is_clk = self.net_is_clock();
            let net_drv_offs = self.net_drv_offsets();
            let net_drv_nodes = self.net_drv_node();
            let net_drv_pids = self.net_drv_pin_id();
            let net_ld_offs = self.net_ld_offsets();
            let net_ld_nodes = self.net_ld_node();
            let net_ld_pids = self.net_ld_pin_id();
            let net_ld_drs = self.net_ld_dir_role();

            let is_direct_1hop = mode_owned == "direct_1hop";
            let is_multi_hop = mode_owned == "multi_hop";
            let want_fanin = dir_owned == "both" || dir_owned == "fanin";
            let want_fanout = dir_owned == "both" || dir_owned == "fanout";
            let eff_depth: u32 = if is_direct_1hop {
                1
            } else {
                max_depth.clamp(1, 32) as u32
            };
            let eff_max_fanout: usize = max_fanout.max(1) as usize;
            let eff_max_lines: usize = max_lines.clamp(1, 20000) as usize;

            // Allowed endpoint kinds bitmask
            let allowed_mask: u8 = match &endpoint_kinds {
                Some(kinds) if !kinds.is_empty() => {
                    let mut m = 0u8;
                    for k in kinds {
                        match k.as_str() {
                            "macro" => m |= 1 << KIND_MACRO,
                            "ff" => m |= 1 << KIND_FF,
                            "lat" => m |= 1 << KIND_LAT,
                            "std" => m |= 1 << KIND_STD,
                            "port" => m |= 1 << KIND_PORT,
                            _ => {}
                        }
                    }
                    m
                }
                _ => 0x1F,
            };

            let has_graph_coords = self.has_coords && inst_x_arr.len() == n_insts;
            let has_port_coords = self.has_coords && self.port_x_um.len() == self.port_names.len();

            // Resolve optional scene & extra coordinate fallbacks into integer-keyed maps
            let mut scene_inst_ids: FxHashSet<u32> = FxHashSet::default();
            let mut fallback_inst_xy: FxHashMap<u32, (f64, f64)> = FxHashMap::default();
            let mut fallback_port_xy: FxHashMap<u32, (f64, f64)> = FxHashMap::default();

            if let Some(ref extra) = extra_coords_um {
                if !has_graph_coords || !has_port_coords {
                    for (nm, &xy) in extra {
                        if !has_graph_coords {
                            if let Some(iid) = self.find_inst_id_inner(nm.as_str()) {
                                fallback_inst_xy.insert(iid as u32, xy);
                            }
                        }
                        if !has_port_coords {
                            if let Some(&pid) = self.port_index.get(nm.as_str()) {
                                fallback_port_xy.insert(pid, xy);
                            }
                        }
                    }
                }
            }
            if let Some(ref sinst) = scene_inst_xy {
                scene_inst_ids.reserve(sinst.len());
                for (nm, &xy) in sinst {
                    if let Some(iid) = self.find_inst_id_inner(nm.as_str()) {
                        let id32 = iid as u32;
                        scene_inst_ids.insert(id32);
                        if !has_graph_coords {
                            fallback_inst_xy.insert(id32, xy);
                        }
                    }
                }
            }
            if !has_port_coords {
                if let Some(ref sport) = scene_port_xy {
                    for (nm, &xy) in sport {
                        if let Some(&pid) = self.port_index.get(nm.as_str()) {
                            fallback_port_xy.insert(pid, xy);
                        }
                    }
                }
            }

            let get_coord = |tagged: u32| -> Option<(f64, f64)> {
                let nid = (tagged & NODE_ID_MASK) as usize;
                if (tagged & PORT_TAG_BIT) != 0 {
                    if has_port_coords {
                        Some((self.port_x_um[nid] as f64, self.port_y_um[nid] as f64))
                    } else {
                        fallback_port_xy.get(&(nid as u32)).copied()
                    }
                } else if has_graph_coords {
                    Some((inst_x_arr[nid] as f64, inst_y_arr[nid] as f64))
                } else {
                    fallback_inst_xy.get(&(nid as u32)).copied()
                }
            };

            let get_pin_offset = |tagged: u32, pin_id: u32| -> (f64, f64) {
                if (tagged & PORT_TAG_BIT) != 0 || pin_id == PIN_NONE || self.pin_offsets_um.is_empty() {
                    (0.0, 0.0)
                } else {
                    self.pin_offsets_um
                        .get(&(tagged & NODE_ID_MASK, pin_id))
                        .map(|&(x, y)| (x as f64, y as f64))
                        .unwrap_or((0.0, 0.0))
                }
            };

            let get_fly_kind = |tagged: u32| -> u8 {
                if (tagged & PORT_TAG_BIT) != 0 {
                    return KIND_PORT;
                }
                let nid = (tagged & NODE_ID_MASK) as usize;
                match inst_lks[nid] {
                    15 => KIND_MACRO,
                    1 => KIND_FF,
                    2 => KIND_LAT,
                    0 if scene_inst_ids.contains(&(nid as u32)) => KIND_MACRO,
                    _ => KIND_STD,
                }
            };

            let is_boundary = |tagged: u32| -> bool {
                if (tagged & PORT_TAG_BIT) != 0 {
                    return true;
                }
                let nid = (tagged & NODE_ID_MASK) as usize;
                let lk = inst_lks[nid];
                lk == 1 || lk == 2 || lk == 15 || scene_inst_ids.contains(&(nid as u32))
            };

            let endpoint_allowed = |tagged: u32| -> bool {
                if (tagged & PORT_TAG_BIT) != 0 && !include_port {
                    return false;
                }
                let fk = get_fly_kind(tagged);
                if (allowed_mask & (1 << fk)) == 0 {
                    return false;
                }
                get_coord(tagged).is_some()
            };

            let node_name = |tagged: u32| -> &str {
                let nid = (tagged & NODE_ID_MASK) as usize;
                if (tagged & PORT_TAG_BIT) != 0 {
                    self.port_names[nid].as_str()
                } else {
                    self.inst_name_str(nid)
                }
            };

            // 1. Resolve targets
            let mut resolved_targets: Vec<ResolvedTargetOut> = Vec::new();
            let mut target_nodes: Vec<u32> = Vec::new();
            let mut missing_targets: Vec<String> = Vec::new();
            let mut seen_targets: FxHashSet<u32> = FxHashSet::default();

            for raw_t in &targets {
                let s = raw_t.trim();
                if s.is_empty() {
                    continue;
                }
                let stripped = s.trim_start_matches('/');
                let mut found: Option<u32> = None;
                for cand in [s, stripped] {
                    if let Some(iid) = self.find_inst_id_inner(cand) {
                        found = Some(iid as u32);
                        break;
                    }
                    if let Some(&pid) = self.port_index.get(cand) {
                        found = Some(PORT_TAG_BIT | pid);
                        break;
                    }
                    if cand == stripped {
                        break;
                    }
                }
                let Some(tagged) = found else {
                    missing_targets.push(raw_t.clone());
                    continue;
                };
                if !seen_targets.insert(tagged) {
                    continue;
                }
                let Some((tx, ty)) = get_coord(tagged) else {
                    missing_targets.push(raw_t.clone());
                    continue;
                };
                target_nodes.push(tagged);
                resolved_targets.push(ResolvedTargetOut {
                    name: node_name(tagged).to_string(),
                    kind: fly_kind_str(get_fly_kind(tagged)),
                    x_um: round_n(tx, 1000.0),
                    y_um: round_n(ty, 1000.0),
                });
            }

            // 2. Per-query net filter cache: 0=const/oob, 1=clock, 2=high_fanout, 3=allowed
            let mut net_status_cache: FxHashMap<u32, u8> = FxHashMap::default();
            let mut skipped_high_fanout_nets: FxHashSet<u32> = FxHashSet::default();
            let mut skipped_clock_nets: FxHashSet<u32> = FxHashSet::default();

            let check_net_allowed = |net_id: u32,
                                     net_status_cache: &mut FxHashMap<u32, u8>,
                                     skipped_clock_nets: &mut FxHashSet<u32>,
                                     skipped_high_fanout_nets: &mut FxHashSet<u32>| -> bool {
                let nid = net_id as usize;
                if nid >= n_nets {
                    return false;
                }
                if let Some(&st) = net_status_cache.get(&net_id) {
                    match st {
                        3 => return true,
                        1 => {
                            skipped_clock_nets.insert(net_id);
                            return false;
                        }
                        2 => {
                            skipped_high_fanout_nets.insert(net_id);
                            return false;
                        }
                        _ => return false,
                    }
                }
                if self.net_name_str(nid).starts_with("__CONST_") {
                    net_status_cache.insert(net_id, 0);
                    return false;
                }
                if !include_clock {
                    let mut is_clk = net_is_clk[nid] != 0;
                    if !is_clk {
                        let ls = net_ld_offs[nid] as usize;
                        let le = net_ld_offs[nid + 1] as usize;
                        for &dr in &net_ld_drs[ls..le] {
                            if (dr & 0xF) == 3 {
                                is_clk = true;
                                break;
                            }
                        }
                    }
                    if is_clk {
                        net_status_cache.insert(net_id, 1);
                        skipped_clock_nets.insert(net_id);
                        return false;
                    }
                }
                let load_cnt = (net_ld_offs[nid + 1] - net_ld_offs[nid]) as usize;
                if load_cnt > eff_max_fanout {
                    net_status_cache.insert(net_id, 2);
                    skipped_high_fanout_nets.insert(net_id);
                    return false;
                }
                net_status_cache.insert(net_id, 3);
                true
            };

            let mut line_records: FxHashMap<(u8, u32, u32, u32, u32), LineVal> = FxHashMap::default();

            let mut record_line = |dir_u8: u8,
                                   src_tagged: u32,
                                   src_pin_id: u32,
                                   dst_tagged: u32,
                                   dst_pin_id: u32,
                                   hops: u32,
                                   net_id: u32| {
                let Some((sx0, sy0)) = get_coord(src_tagged) else {
                    return;
                };
                let Some((dx0, dy0)) = get_coord(dst_tagged) else {
                    return;
                };
                let sp = if (src_tagged & PORT_TAG_BIT) != 0 { PIN_NONE } else { src_pin_id };
                let dp = if (dst_tagged & PORT_TAG_BIT) != 0 { PIN_NONE } else { dst_pin_id };
                let (sdx, sdy) = get_pin_offset(src_tagged, sp);
                let (ddx, ddy) = get_pin_offset(dst_tagged, dp);
                let dist = ((dx0 + ddx) - (sx0 + sdx)).abs() + ((dy0 + ddy) - (sy0 + sdy)).abs();
                if dist < min_distance_um {
                    return;
                }
                let key = (dir_u8, src_tagged, dst_tagged, sp, dp);
                if let Some(prev) = line_records.get_mut(&key) {
                    prev.weight += 1;
                    if hops < prev.hops {
                        prev.hops = hops;
                        prev.net_id = net_id;
                    }
                    return;
                }
                line_records.insert(
                    key,
                    LineVal {
                        hops,
                        net_id,
                        weight: 1,
                        distance_um: round_n(dist, 100.0),
                    },
                );
            };

            // Reusable scratch vectors for per-node outgoing/incoming nets
            let mut pin_nets_buf: Vec<(u32, u32)> = Vec::with_capacity(64);
            let mut q: VecDeque<(u32, u32, u32, u32)> = VecDeque::new(); // (node_tagged, depth, orig_pin_id, first_net_id)
            let mut visited: FxHashSet<u32> = FxHashSet::default();

            for &t_tagged in &target_nodes {
                // ---- FANOUT ----
                if want_fanout {
                    visited.clear();
                    visited.insert(t_tagged);
                    q.clear();
                    pin_nets_buf.clear();
                    if (t_tagged & PORT_TAG_BIT) != 0 {
                        let pid = (t_tagged & NODE_ID_MASK) as usize;
                        let pdir = self.port_dirs[pid];
                        if pdir == PIN_DIR_INPUT || pdir == PIN_DIR_INOUT {
                            pin_nets_buf.push((self.port_nets[pid], PIN_NONE));
                        }
                    } else {
                        let iid = (t_tagged & NODE_ID_MASK) as usize;
                        let ps = inst_pin_offs[iid] as usize;
                        let pe = inst_pin_offs[iid + 1] as usize;
                        for k in ps..pe {
                            let d = (inst_pin_drs[k] >> 4) & 0xF;
                            if d == PIN_DIR_OUTPUT || d == PIN_DIR_INOUT {
                                pin_nets_buf.push((inst_pin_nets[k], inst_pin_nids[k]));
                            }
                        }
                    }
                    for i in 0..pin_nets_buf.len() {
                        let (net_id, t_pin_id) = pin_nets_buf[i];
                        if !check_net_allowed(net_id, &mut net_status_cache, &mut skipped_clock_nets, &mut skipped_high_fanout_nets) {
                            continue;
                        }
                        let ls = net_ld_offs[net_id as usize] as usize;
                        let le = net_ld_offs[net_id as usize + 1] as usize;
                        for k in ls..le {
                            let n_tagged = net_ld_nodes[k];
                            if n_tagged == t_tagged {
                                continue;
                            }
                            if !include_clock && (net_ld_drs[k] & 0xF) == 3 {
                                continue;
                            }
                            let n_pin_id = if (n_tagged & PORT_TAG_BIT) != 0 {
                                PIN_NONE
                            } else {
                                net_ld_pids[k]
                            };
                            let is_stop = is_direct_1hop || is_boundary(n_tagged);
                            if (is_stop || is_multi_hop) && endpoint_allowed(n_tagged) {
                                record_line(1, t_tagged, t_pin_id, n_tagged, n_pin_id, 1, net_id);
                            }
                            if !is_stop
                                && eff_depth > 1
                                && visited.len() < max_visited_per_target
                                && visited.insert(n_tagged)
                            {
                                q.push_back((n_tagged, 1, t_pin_id, net_id));
                            }
                        }
                    }

                    while let Some((cur, depth, orig_pin_id, first_net)) = q.pop_front() {
                        if depth >= eff_depth {
                            continue;
                        }
                        pin_nets_buf.clear();
                        if (cur & PORT_TAG_BIT) != 0 {
                            let pid = (cur & NODE_ID_MASK) as usize;
                            let pdir = self.port_dirs[pid];
                            if pdir == PIN_DIR_INPUT || pdir == PIN_DIR_INOUT {
                                pin_nets_buf.push((self.port_nets[pid], PIN_NONE));
                            }
                        } else {
                            let iid = (cur & NODE_ID_MASK) as usize;
                            let ps = inst_pin_offs[iid] as usize;
                            let pe = inst_pin_offs[iid + 1] as usize;
                            for k in ps..pe {
                                let d = (inst_pin_drs[k] >> 4) & 0xF;
                                if d == PIN_DIR_OUTPUT || d == PIN_DIR_INOUT {
                                    pin_nets_buf.push((inst_pin_nets[k], PIN_NONE));
                                }
                            }
                        }
                        for i in 0..pin_nets_buf.len() {
                            let net_id = pin_nets_buf[i].0;
                            if !check_net_allowed(net_id, &mut net_status_cache, &mut skipped_clock_nets, &mut skipped_high_fanout_nets) {
                                continue;
                            }
                            let ls = net_ld_offs[net_id as usize] as usize;
                            let le = net_ld_offs[net_id as usize + 1] as usize;
                            for k in ls..le {
                                let n_tagged = net_ld_nodes[k];
                                if n_tagged == t_tagged || n_tagged == cur {
                                    continue;
                                }
                                if !include_clock && (net_ld_drs[k] & 0xF) == 3 {
                                    continue;
                                }
                                let n_pin_id = if (n_tagged & PORT_TAG_BIT) != 0 {
                                    PIN_NONE
                                } else {
                                    net_ld_pids[k]
                                };
                                let is_ep = is_boundary(n_tagged);
                                if (is_ep || is_multi_hop) && endpoint_allowed(n_tagged) {
                                    record_line(
                                        1,
                                        t_tagged,
                                        orig_pin_id,
                                        n_tagged,
                                        n_pin_id,
                                        depth + 1,
                                        first_net,
                                    );
                                }
                                if !is_ep
                                    && depth + 1 < eff_depth
                                    && visited.len() < max_visited_per_target
                                    && visited.insert(n_tagged)
                                {
                                    q.push_back((n_tagged, depth + 1, orig_pin_id, first_net));
                                }
                            }
                        }
                    }
                }

                // ---- FANIN ----
                if want_fanin {
                    visited.clear();
                    visited.insert(t_tagged);
                    q.clear();
                    pin_nets_buf.clear();
                    if (t_tagged & PORT_TAG_BIT) != 0 {
                        let pid = (t_tagged & NODE_ID_MASK) as usize;
                        let pdir = self.port_dirs[pid];
                        if pdir == PIN_DIR_OUTPUT || pdir == PIN_DIR_INOUT {
                            pin_nets_buf.push((self.port_nets[pid], PIN_NONE));
                        }
                    } else {
                        let iid = (t_tagged & NODE_ID_MASK) as usize;
                        let ps = inst_pin_offs[iid] as usize;
                        let pe = inst_pin_offs[iid + 1] as usize;
                        for k in ps..pe {
                            let dr = inst_pin_drs[k];
                            let d = (dr >> 4) & 0xF;
                            if d == PIN_DIR_INPUT || d == PIN_DIR_INOUT {
                                if !include_clock && (dr & 0xF) == 3 {
                                    skipped_clock_nets.insert(inst_pin_nets[k]);
                                    continue;
                                }
                                pin_nets_buf.push((inst_pin_nets[k], inst_pin_nids[k]));
                            }
                        }
                    }
                    for i in 0..pin_nets_buf.len() {
                        let (net_id, t_pin_id) = pin_nets_buf[i];
                        if !check_net_allowed(net_id, &mut net_status_cache, &mut skipped_clock_nets, &mut skipped_high_fanout_nets) {
                            continue;
                        }
                        let ds = net_drv_offs[net_id as usize] as usize;
                        let de = net_drv_offs[net_id as usize + 1] as usize;
                        for k in ds..de {
                            let p_tagged = net_drv_nodes[k];
                            if p_tagged == t_tagged {
                                continue;
                            }
                            let p_pin_id = if (p_tagged & PORT_TAG_BIT) != 0 {
                                PIN_NONE
                            } else {
                                net_drv_pids[k]
                            };
                            let is_stop = is_direct_1hop || is_boundary(p_tagged);
                            if (is_stop || is_multi_hop) && endpoint_allowed(p_tagged) {
                                record_line(0, p_tagged, p_pin_id, t_tagged, t_pin_id, 1, net_id);
                            }
                            if !is_stop
                                && eff_depth > 1
                                && visited.len() < max_visited_per_target
                                && visited.insert(p_tagged)
                            {
                                q.push_back((p_tagged, 1, t_pin_id, net_id));
                            }
                        }
                    }

                    while let Some((cur, depth, orig_pin_id, first_net)) = q.pop_front() {
                        if depth >= eff_depth {
                            continue;
                        }
                        pin_nets_buf.clear();
                        if (cur & PORT_TAG_BIT) != 0 {
                            let pid = (cur & NODE_ID_MASK) as usize;
                            let pdir = self.port_dirs[pid];
                            if pdir == PIN_DIR_OUTPUT || pdir == PIN_DIR_INOUT {
                                pin_nets_buf.push((self.port_nets[pid], PIN_NONE));
                            }
                        } else {
                            let iid = (cur & NODE_ID_MASK) as usize;
                            let ps = inst_pin_offs[iid] as usize;
                            let pe = inst_pin_offs[iid + 1] as usize;
                            for k in ps..pe {
                                let dr = inst_pin_drs[k];
                                let d = (dr >> 4) & 0xF;
                                if d == PIN_DIR_INPUT || d == PIN_DIR_INOUT {
                                    if !include_clock && (dr & 0xF) == 3 {
                                        skipped_clock_nets.insert(inst_pin_nets[k]);
                                        continue;
                                    }
                                    pin_nets_buf.push((inst_pin_nets[k], PIN_NONE));
                                }
                            }
                        }
                        for i in 0..pin_nets_buf.len() {
                            let net_id = pin_nets_buf[i].0;
                            if !check_net_allowed(net_id, &mut net_status_cache, &mut skipped_clock_nets, &mut skipped_high_fanout_nets) {
                                continue;
                            }
                            let ds = net_drv_offs[net_id as usize] as usize;
                            let de = net_drv_offs[net_id as usize + 1] as usize;
                            for k in ds..de {
                                let p_tagged = net_drv_nodes[k];
                                if p_tagged == t_tagged || p_tagged == cur {
                                    continue;
                                }
                                let p_pin_id = if (p_tagged & PORT_TAG_BIT) != 0 {
                                    PIN_NONE
                                } else {
                                    net_drv_pids[k]
                                };
                                let is_ep = is_boundary(p_tagged);
                                if (is_ep || is_multi_hop) && endpoint_allowed(p_tagged) {
                                    record_line(
                                        0,
                                        p_tagged,
                                        p_pin_id,
                                        t_tagged,
                                        orig_pin_id,
                                        depth + 1,
                                        first_net,
                                    );
                                }
                                if !is_ep
                                    && depth + 1 < eff_depth
                                    && visited.len() < max_visited_per_target
                                    && visited.insert(p_tagged)
                                {
                                    q.push_back((p_tagged, depth + 1, orig_pin_id, first_net));
                                }
                            }
                        }
                    }
                }
            }
            drop(q);
            drop(visited);
            drop(pin_nets_buf);
            drop(net_status_cache);

            // 3. Stats aggregation over ALL lines directly from compact `line_records`
            let total_lines = line_records.len();
            let mut total_fanin = 0usize;
            let mut total_fanout = 0usize;
            let mut uniq_in: FxHashSet<u32> = FxHashSet::default();
            let mut uniq_out: FxHashSet<u32> = FxHashSet::default();
            let mut max_dist = 0.0f64;
            let mut sum_dist = 0.0f64;

            for (&(dir_u8, src_tagged, dst_tagged, _, _), val) in &line_records {
                if dir_u8 == 0 {
                    total_fanin += 1;
                    uniq_in.insert(src_tagged);
                } else {
                    total_fanout += 1;
                    uniq_out.insert(dst_tagged);
                }
                if val.distance_um > max_dist {
                    max_dist = val.distance_um;
                }
                sum_dist += val.distance_um;
            }
            let avg_dist = if total_lines > 0 {
                round_n(sum_dist / (total_lines as f64), 100.0)
            } else {
                0.0
            };

            let pin_name = |pid: u32| -> &str {
                if pid == PIN_NONE {
                    ""
                } else {
                    self.pin_names[pid as usize].as_str()
                }
            };
            let cmp_lines = |a: &CompactLine, b: &CompactLine| {
                b.distance_um
                    .total_cmp(&a.distance_um)
                    .then_with(|| a.hops.cmp(&b.hops))
                    .then_with(|| node_name(a.src_tagged).cmp(node_name(b.src_tagged)))
                    .then_with(|| node_name(a.dst_tagged).cmp(node_name(b.dst_tagged)))
                    .then_with(|| a.dir_u8.cmp(&b.dir_u8))
                    .then_with(|| pin_name(a.src_pin_id).cmp(pin_name(b.src_pin_id)))
                    .then_with(|| pin_name(a.dst_pin_id).cmp(pin_name(b.dst_pin_id)))
            };

            let truncated = total_lines > eff_max_lines;
            let mut bundles: Vec<BundleOut> = Vec::new();

            struct TargetBucket {
                owner_tagged: u32,
                in_lines: Vec<CompactLine>,
                out_lines: Vec<CompactLine>,
                in_max_dist: f64,
                out_max_dist: f64,
            }

            let select_from_buckets = |mut buckets: Vec<TargetBucket>| -> Vec<CompactLine> {
                let mut assigned = vec![0usize; buckets.len()];
                let mut active: Vec<usize> = (0..buckets.len()).collect();
                let mut remaining_budget = eff_max_lines;
                while !active.is_empty() && remaining_budget > 0 {
                    let rem_count = active.len();
                    let fair_share = remaining_budget / rem_count;
                    let mut next_active: Vec<usize> = Vec::with_capacity(rem_count);
                    let mut any_satisfied = false;
                    for &idx in &active {
                        let tlen = buckets[idx].in_lines.len() + buckets[idx].out_lines.len();
                        if tlen <= fair_share {
                            assigned[idx] = tlen;
                            remaining_budget -= tlen;
                            any_satisfied = true;
                        } else {
                            next_active.push(idx);
                        }
                    }
                    if any_satisfied {
                        active = next_active;
                    } else {
                        let base = remaining_budget / rem_count;
                        let extra = remaining_budget % rem_count;
                        active.sort_unstable_by(|&a, &b| {
                            let ba = &buckets[a];
                            let bb = &buckets[b];
                            let ma = ba.in_max_dist.max(ba.out_max_dist);
                            let mb = bb.in_max_dist.max(bb.out_max_dist);
                            mb.total_cmp(&ma)
                                .then_with(|| node_name(ba.owner_tagged).cmp(node_name(bb.owner_tagged)))
                                .then_with(|| {
                                    ((ba.owner_tagged & PORT_TAG_BIT) != 0)
                                        .cmp(&((bb.owner_tagged & PORT_TAG_BIT) != 0))
                                })
                        });
                        for (pos, &idx) in active.iter().enumerate() {
                            assigned[idx] = base + usize::from(pos < extra);
                        }
                        break;
                    }
                }

                let take_top_k = |vec: &mut Vec<CompactLine>, k: usize, out: &mut Vec<CompactLine>| {
                    if k == 0 || vec.is_empty() {
                        return;
                    }
                    if k < vec.len() {
                        vec.select_nth_unstable_by(k, cmp_lines);
                        vec.truncate(k);
                    }
                    out.append(vec);
                };

                let mut picked: Vec<CompactLine> = Vec::with_capacity(eff_max_lines);
                for (idx, b) in buckets.iter_mut().enumerate() {
                    let q_lim = assigned[idx];
                    if q_lim == 0 {
                        continue;
                    }
                    let tlen = b.in_lines.len() + b.out_lines.len();
                    if q_lim >= tlen {
                        picked.append(&mut b.in_lines);
                        picked.append(&mut b.out_lines);
                    } else if b.in_lines.is_empty() {
                        take_top_k(&mut b.out_lines, q_lim, &mut picked);
                    } else if b.out_lines.is_empty() {
                        take_top_k(&mut b.in_lines, q_lim, &mut picked);
                    } else {
                        let half = q_lim / 2;
                        let (q_in, q_out) = if b.in_lines.len() <= half {
                            let qi = b.in_lines.len();
                            (qi, q_lim - qi)
                        } else if b.out_lines.len() <= half {
                            let qo = b.out_lines.len();
                            (q_lim - qo, qo)
                        } else {
                            let rem = q_lim - 2 * half;
                            let qi = half + usize::from(rem == 1 && b.in_max_dist > b.out_max_dist);
                            (qi, q_lim - qi)
                        };
                        take_top_k(&mut b.in_lines, q_in, &mut picked);
                        take_top_k(&mut b.out_lines, q_out, &mut picked);
                    }
                }
                picked.sort_unstable_by(cmp_lines);
                picked
            };

            let shown_compact: Vec<CompactLine> = if !bundle_by_module && truncated {
                // Drain `line_records` directly into per-target buckets without an intermediate `all_lines` Vec!
                let mut bucket_map: FxHashMap<u32, usize> = FxHashMap::default();
                let mut buckets: Vec<TargetBucket> = Vec::new();
                for ((dir_u8, src_tagged, dst_tagged, src_pin_id, dst_pin_id), val) in line_records {
                    let ln = CompactLine {
                        dir_u8,
                        src_tagged,
                        dst_tagged,
                        src_pin_id,
                        dst_pin_id,
                        hops: val.hops,
                        net_id: val.net_id,
                        weight: val.weight,
                        distance_um: val.distance_um,
                    };
                    let owner_tagged = if dir_u8 == 0 { dst_tagged } else { src_tagged };
                    let b_idx = if let Some(&idx) = bucket_map.get(&owner_tagged) {
                        idx
                    } else {
                        let idx = buckets.len();
                        bucket_map.insert(owner_tagged, idx);
                        buckets.push(TargetBucket {
                            owner_tagged,
                            in_lines: Vec::new(),
                            out_lines: Vec::new(),
                            in_max_dist: -1.0,
                            out_max_dist: -1.0,
                        });
                        idx
                    };
                    let b = &mut buckets[b_idx];
                    if dir_u8 == 0 {
                        if ln.distance_um > b.in_max_dist {
                            b.in_max_dist = ln.distance_um;
                        }
                        b.in_lines.push(ln);
                    } else {
                        if ln.distance_um > b.out_max_dist {
                            b.out_max_dist = ln.distance_um;
                        }
                        b.out_lines.push(ln);
                    }
                }
                select_from_buckets(buckets)
            } else {
                let mut all_lines: Vec<CompactLine> = line_records
                    .into_iter()
                    .map(|((dir_u8, src_tagged, dst_tagged, src_pin_id, dst_pin_id), val)| CompactLine {
                        dir_u8,
                        src_tagged,
                        dst_tagged,
                        src_pin_id,
                        dst_pin_id,
                        hops: val.hops,
                        net_id: val.net_id,
                        weight: val.weight,
                        distance_um: val.distance_um,
                    })
                    .collect();

                if bundle_by_module && !all_lines.is_empty() {
                    all_lines.sort_unstable_by(cmp_lines);
                    struct BAcc {
                        dir_u8: u8,
                        target_tagged: u32,
                        group_name: String,
                        tx_sum: f64,
                        ty_sum: f64,
                        ex_sum: f64,
                        ey_sum: f64,
                        dist_sum: f64,
                        max_dist: f64,
                        count: u32,
                        sample_nets: Vec<u32>,
                    }
                    let mut grp: FxHashMap<(u8, u32, String), BAcc> = FxHashMap::default();
                    for ln in &all_lines {
                        let is_in = ln.dir_u8 == 0;
                        let target_tagged = if is_in { ln.dst_tagged } else { ln.src_tagged };
                        let ep_tagged = if is_in { ln.src_tagged } else { ln.dst_tagged };
                        let ep_kind = get_fly_kind(ep_tagged);
                        let mod_key = module_group_key(node_name(ep_tagged), ep_kind);
                        let (sx0, sy0) = get_coord(ln.src_tagged).unwrap_or((0.0, 0.0));
                        let (dx0, dy0) = get_coord(ln.dst_tagged).unwrap_or((0.0, 0.0));
                        let (sdx, sdy) = get_pin_offset(ln.src_tagged, ln.src_pin_id);
                        let (ddx, ddy) = get_pin_offset(ln.dst_tagged, ln.dst_pin_id);
                        let sx = round_n(sx0, 1000.0) + round_n(sdx, 1000.0);
                        let sy = round_n(sy0, 1000.0) + round_n(sdy, 1000.0);
                        let dx = round_n(dx0, 1000.0) + round_n(ddx, 1000.0);
                        let dy = round_n(dy0, 1000.0) + round_n(ddy, 1000.0);
                        let (tx, ty, ex, ey) = if is_in { (dx, dy, sx, sy) } else { (sx, sy, dx, dy) };
                        let bkey = (ln.dir_u8, target_tagged, mod_key.clone());
                        if let Some(rec) = grp.get_mut(&bkey) {
                            rec.tx_sum += tx;
                            rec.ty_sum += ty;
                            rec.ex_sum += ex;
                            rec.ey_sum += ey;
                            rec.dist_sum += ln.distance_um;
                            if ln.distance_um > rec.max_dist {
                                rec.max_dist = ln.distance_um;
                            }
                            rec.count += 1;
                            if rec.sample_nets.len() < 4 && !rec.sample_nets.contains(&ln.net_id) {
                                rec.sample_nets.push(ln.net_id);
                            }
                        } else {
                            grp.insert(
                                bkey,
                                BAcc {
                                    dir_u8: ln.dir_u8,
                                    target_tagged,
                                    group_name: mod_key,
                                    tx_sum: tx,
                                    ty_sum: ty,
                                    ex_sum: ex,
                                    ey_sum: ey,
                                    dist_sum: ln.distance_um,
                                    max_dist: ln.distance_um,
                                    count: 1,
                                    sample_nets: vec![ln.net_id],
                                },
                            );
                        }
                    }
                    bundles.reserve(grp.len());
                    for rec in grp.into_values() {
                        let c = rec.count as f64;
                        let is_in = rec.dir_u8 == 0;
                        let tx = round_n(rec.tx_sum / c, 1000.0);
                        let ty = round_n(rec.ty_sum / c, 1000.0);
                        let ex = round_n(rec.ex_sum / c, 1000.0);
                        let ey = round_n(rec.ey_sum / c, 1000.0);
                        bundles.push(BundleOut {
                            dir_u8: rec.dir_u8,
                            target_name: node_name(rec.target_tagged).to_string(),
                            group_name: rec.group_name,
                            src_x_um: if is_in { ex } else { tx },
                            src_y_um: if is_in { ey } else { ty },
                            dst_x_um: if is_in { tx } else { ex },
                            dst_y_um: if is_in { ty } else { ey },
                            count: rec.count,
                            avg_distance_um: round_n(rec.dist_sum / c, 100.0),
                            max_distance_um: round_n(rec.max_dist, 100.0),
                            sample_nets: rec
                                .sample_nets
                                .into_iter()
                                .map(|nid| self.net_name_str(nid as usize).to_owned())
                                .collect(),
                        });
                    }
                    bundles.sort_unstable_by(|a, b| {
                        b.count
                            .cmp(&a.count)
                            .then_with(|| b.avg_distance_um.total_cmp(&a.avg_distance_um))
                            .then_with(|| a.group_name.cmp(&b.group_name))
                            .then_with(|| a.target_name.cmp(&b.target_name))
                            .then_with(|| a.dir_u8.cmp(&b.dir_u8))
                    });
                }

                if truncated {
                    let mut bucket_map: FxHashMap<u32, usize> = FxHashMap::default();
                    let mut buckets: Vec<TargetBucket> = Vec::new();
                    for ln in all_lines {
                        let owner_tagged = if ln.dir_u8 == 0 { ln.dst_tagged } else { ln.src_tagged };
                        let b_idx = if let Some(&idx) = bucket_map.get(&owner_tagged) {
                            idx
                        } else {
                            let idx = buckets.len();
                            bucket_map.insert(owner_tagged, idx);
                            buckets.push(TargetBucket {
                                owner_tagged,
                                in_lines: Vec::new(),
                                out_lines: Vec::new(),
                                in_max_dist: -1.0,
                                out_max_dist: -1.0,
                            });
                            idx
                        };
                        let b = &mut buckets[b_idx];
                        if ln.dir_u8 == 0 {
                            if ln.distance_um > b.in_max_dist {
                                b.in_max_dist = ln.distance_um;
                            }
                            b.in_lines.push(ln);
                        } else {
                            if ln.distance_um > b.out_max_dist {
                                b.out_max_dist = ln.distance_um;
                            }
                            b.out_lines.push(ln);
                        }
                    }
                    select_from_buckets(buckets)
                } else {
                    if !bundle_by_module {
                        all_lines.sort_unstable_by(cmp_lines);
                    }
                    all_lines
                }
            };

            // Resolve coordinates & kinds ONLY for the final <= eff_max_lines shown lines
            let mut shown_lines: Vec<ShownLineOut> = Vec::with_capacity(shown_compact.len());
            for ln in shown_compact {
                let (sx0, sy0) = get_coord(ln.src_tagged).unwrap_or((0.0, 0.0));
                let (dx0, dy0) = get_coord(ln.dst_tagged).unwrap_or((0.0, 0.0));
                let (sdx, sdy) = get_pin_offset(ln.src_tagged, ln.src_pin_id);
                let (ddx, ddy) = get_pin_offset(ln.dst_tagged, ln.dst_pin_id);
                shown_lines.push(ShownLineOut {
                    dir_u8: ln.dir_u8,
                    src_tagged: ln.src_tagged,
                    dst_tagged: ln.dst_tagged,
                    src_pin_id: ln.src_pin_id,
                    dst_pin_id: ln.dst_pin_id,
                    src_kind: get_fly_kind(ln.src_tagged),
                    dst_kind: get_fly_kind(ln.dst_tagged),
                    src_x: round_n(sx0, 1000.0),
                    src_y: round_n(sy0, 1000.0),
                    src_dx: round_n(sdx, 1000.0),
                    src_dy: round_n(sdy, 1000.0),
                    dst_x: round_n(dx0, 1000.0),
                    dst_y: round_n(dy0, 1000.0),
                    dst_dx: round_n(ddx, 1000.0),
                    dst_dy: round_n(ddy, 1000.0),
                    hops: ln.hops,
                    net_id: ln.net_id,
                    distance_um: ln.distance_um,
                    weight: ln.weight,
                });
            }

            let query_ms = round_n(t0.elapsed().as_secs_f64() * 1000.0, 100.0);
            FlylineResult {
                eff_depth,
                eff_max_fanout,
                resolved_targets,
                missing_targets,
                shown_lines,
                bundles,
                total_fanin,
                total_fanout,
                total_lines,
                truncated,
                skipped_high_fanout_nets: skipped_high_fanout_nets.len(),
                skipped_clock_nets: skipped_clock_nets.len(),
                unique_fanin_endpoints: uniq_in.len(),
                unique_fanout_endpoints: uniq_out.len(),
                max_distance_um: round_n(max_dist, 100.0),
                avg_distance_um: avg_dist,
                query_ms,
            }
        });

        // 5. Materialize compact Python response dict ONLY for final <= eff_max_lines & bundles
        let out = PyDict::new(py);
        out.set_item("mode", mode)?;
        out.set_item("direction", direction)?;
        out.set_item("max_depth", result.eff_depth)?;
        out.set_item("max_fanout", result.eff_max_fanout)?;

        let py_targets = PyList::empty(py);
        for rt in &result.resolved_targets {
            let d = PyDict::new(py);
            d.set_item("name", &rt.name)?;
            d.set_item("kind", rt.kind)?;
            d.set_item("x_um", rt.x_um)?;
            d.set_item("y_um", rt.y_um)?;
            py_targets.append(d)?;
        }
        out.set_item("resolved_targets", py_targets)?;
        out.set_item("missing_targets", result.missing_targets)?;

        let py_lines = PyList::empty(py);
        for ln in &result.shown_lines {
            let d = PyDict::new(py);
            let src_name = if (ln.src_tagged & PORT_TAG_BIT) != 0 {
                self.port_names[(ln.src_tagged & NODE_ID_MASK) as usize].as_str()
            } else {
                self.inst_name_str((ln.src_tagged & NODE_ID_MASK) as usize)
            };
            let dst_name = if (ln.dst_tagged & PORT_TAG_BIT) != 0 {
                self.port_names[(ln.dst_tagged & NODE_ID_MASK) as usize].as_str()
            } else {
                self.inst_name_str((ln.dst_tagged & NODE_ID_MASK) as usize)
            };
            let src_pin = if ln.src_pin_id == PIN_NONE {
                ""
            } else {
                self.pin_names[ln.src_pin_id as usize].as_str()
            };
            let dst_pin = if ln.dst_pin_id == PIN_NONE {
                ""
            } else {
                self.pin_names[ln.dst_pin_id as usize].as_str()
            };
            d.set_item("direction", if ln.dir_u8 == 0 { "fanin" } else { "fanout" })?;
            d.set_item("src_name", src_name)?;
            d.set_item("src_kind", fly_kind_str(ln.src_kind))?;
            d.set_item("src_x_um", ln.src_x)?;
            d.set_item("src_y_um", ln.src_y)?;
            d.set_item("src_pin", src_pin)?;
            d.set_item("src_pin_dx_um", ln.src_dx)?;
            d.set_item("src_pin_dy_um", ln.src_dy)?;
            d.set_item("dst_name", dst_name)?;
            d.set_item("dst_kind", fly_kind_str(ln.dst_kind))?;
            d.set_item("dst_x_um", ln.dst_x)?;
            d.set_item("dst_y_um", ln.dst_y)?;
            d.set_item("dst_pin", dst_pin)?;
            d.set_item("dst_pin_dx_um", ln.dst_dx)?;
            d.set_item("dst_pin_dy_um", ln.dst_dy)?;
            d.set_item("hops", ln.hops)?;
            d.set_item("net_name", self.net_name_str(ln.net_id as usize))?;
            d.set_item("distance_um", ln.distance_um)?;
            d.set_item("weight", ln.weight)?;
            py_lines.append(d)?;
        }
        out.set_item("lines", py_lines)?;

        let py_bundles = PyList::empty(py);
        for b in &result.bundles {
            let d = PyDict::new(py);
            d.set_item("direction", if b.dir_u8 == 0 { "fanin" } else { "fanout" })?;
            d.set_item("target_name", &b.target_name)?;
            d.set_item("group_name", &b.group_name)?;
            d.set_item("src_x_um", b.src_x_um)?;
            d.set_item("src_y_um", b.src_y_um)?;
            d.set_item("dst_x_um", b.dst_x_um)?;
            d.set_item("dst_y_um", b.dst_y_um)?;
            d.set_item("count", b.count)?;
            d.set_item("avg_distance_um", b.avg_distance_um)?;
            d.set_item("max_distance_um", b.max_distance_um)?;
            d.set_item("sample_nets", &b.sample_nets)?;
            py_bundles.append(d)?;
        }
        out.set_item("bundles", py_bundles)?;

        let stats = PyDict::new(py);
        stats.set_item("total_fanin", result.total_fanin)?;
        stats.set_item("total_fanout", result.total_fanout)?;
        stats.set_item("shown_lines", result.shown_lines.len())?;
        stats.set_item("total_lines", result.total_lines)?;
        stats.set_item("truncated", result.truncated)?;
        stats.set_item("skipped_high_fanout_nets", result.skipped_high_fanout_nets)?;
        stats.set_item("skipped_clock_nets", result.skipped_clock_nets)?;
        stats.set_item("unique_fanin_endpoints", result.unique_fanin_endpoints)?;
        stats.set_item("unique_fanout_endpoints", result.unique_fanout_endpoints)?;
        stats.set_item("max_distance_um", result.max_distance_um)?;
        stats.set_item("avg_distance_um", result.avg_distance_um)?;
        stats.set_item("query_ms", result.query_ms)?;
        out.set_item("stats", stats)?;

        Ok(out.unbind())
    }
}
