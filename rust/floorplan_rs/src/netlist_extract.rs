use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::fs::File;
use std::path::Path;

use crate::util::{
    build_pool, encode_front_coded_uvar, encode_str_table_interleaved, eq_ignore_ascii_case,
    pack_dafp_frame, parse_i64_ascii, parse_orient_code_b, push_svarint, push_uvarint,
    quantize_coord_u16, read_file_bytes_maybe_gz, round3, sha256_hex, should_cut_cdc_key,
    split_mmap_semicolon_ranges, trim_ascii, unescape_def_bytes,
    zlib_compress,
};

pub(crate) const NETLIST_PACK_MAGIC: &[u8; 8] = b"DAFPNETL";
pub(crate) const NETLIST_PACK_FORMAT_VERSION: u16 = 2;
const NETLIST_ARTIFACT_TYPE_PART: u16 = 2;
const CDC_CHUNK_BODY_MAGIC: &[u8; 4] = b"NLC2";
const CDC_CHUNK_BODY_VERSION: u16 = 2;
const CDC_FLAG_HAS_COORDS: u16 = 1;
const CDC_FLAG_HAS_PIN_OFFSETS: u16 = 2;
const NET_FLAG_CLOCK: u8 = 1;

pub(crate) const CDC_MIN_CHUNK_RAW_BYTES: usize = 48 * 1024;
pub(crate) const CDC_TARGET_CHUNK_RAW_BYTES: usize = 192 * 1024;
pub(crate) const CDC_MAX_CHUNK_RAW_BYTES: usize = 768 * 1024;

// Logic kind codes (exact match with common/circuit/cell_meta.py)
const LK_UNKNOWN: u8 = 0;
const LK_FF: u8 = 1;
const LK_LATCH: u8 = 2;
const LK_ICG: u8 = 3;
const LK_MUX: u8 = 4;
const LK_BUF: u8 = 5;
const LK_INV: u8 = 6;
const LK_AND: u8 = 7;
const LK_NAND: u8 = 8;
const LK_OR: u8 = 9;
const LK_NOR: u8 = 10;
const LK_XOR: u8 = 11;
const LK_XNOR: u8 = 12;
const LK_TIE_HI: u8 = 13;
const LK_TIE_LO: u8 = 14;
const LK_MACRO: u8 = 15;
const LK_COMBO: u8 = 16;

// Pin direction codes: 0=UNKNOWN, 1=INPUT, 2=OUTPUT, 3=INOUT
const PD_UNKNOWN: u8 = 0;
const PD_INPUT: u8 = 1;
const PD_OUTPUT: u8 = 2;
const PD_INOUT: u8 = 3;

// Pin role codes
const PR_UNKNOWN: u8 = 0;
const PR_DATA_IN: u8 = 1;
const PR_DATA_OUT: u8 = 2;
const PR_CLOCK: u8 = 3;
const PR_SELECT: u8 = 4;
const PR_ENABLE: u8 = 5;
const PR_RESET: u8 = 6;
const PR_SET: u8 = 7;
const PR_TIE: u8 = 8;
const PR_INOUT: u8 = 9;

fn logic_kind_name(code: u8) -> &'static str {
    match code {
        LK_FF => "FF",
        LK_LATCH => "LATCH",
        LK_ICG => "ICG",
        LK_MUX => "MUX",
        LK_BUF => "BUF",
        LK_INV => "INV",
        LK_AND => "AND",
        LK_NAND => "NAND",
        LK_OR => "OR",
        LK_NOR => "NOR",
        LK_XOR => "XOR",
        LK_XNOR => "XNOR",
        LK_TIE_HI => "TIE_HI",
        LK_TIE_LO => "TIE_LO",
        LK_MACRO => "MACRO",
        LK_COMBO => "COMBO",
        _ => "UNKNOWN",
    }
}

fn contains_tok_or_pfx(u: &str, pat: &str) -> bool {
    if u.starts_with(pat) {
        return true;
    }
    let bytes = u.as_bytes();
    let pbytes = pat.as_bytes();
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&bytes[pos..], pbytes) {
        let idx = pos + rel;
        if idx == 0 || bytes[idx - 1] == b'_' {
            return true;
        }
        pos = idx + 1;
    }
    false
}

/// Fast Rust replica of `cell_meta.infer_logic_kind_from_master`.
fn infer_logic_kind_code(master: &str) -> u8 {
    let u = master.to_ascii_uppercase();
    if contains_tok_or_pfx(&u, "TIEH") || u.contains("TIE1") || u.contains("TIEHI") || u.contains("LOGIC1") {
        return LK_TIE_HI;
    }
    if contains_tok_or_pfx(&u, "TIEL") || u.contains("TIE0") || u.contains("TIELO") || u.contains("LOGIC0") {
        return LK_TIE_LO;
    }
    for kw in ["ICG", "CKLNQ", "CKLHQ", "CLKGAT", "CGLP", "PREICG", "LATCG", "CG_CELL"] {
        if u.contains(kw) {
            return LK_ICG;
        }
    }
    if u.contains("DFF") || u.contains("FLOP") || u.contains("MSFF") || u.contains("SYNCFF")
        || u.starts_with("FDN") || u.starts_with("FDP") || u.starts_with("FDR") || u.starts_with("FDS")
        || u.contains("SDFR") || u.contains("DFQ")
        || {
            let ub = u.as_bytes();
            let mut found_fd = false;
            let mut idx = 0usize;
            while idx + 2 < ub.len() {
                if ub[idx] == b'F' && ub[idx + 1] == b'D' {
                    let mut j = idx + 2;
                    while j < ub.len() && ub[j].is_ascii_alphanumeric() {
                        j += 1;
                    }
                    if j < ub.len() && ub[j] == b'_' {
                        found_fd = true;
                        break;
                    }
                }
                idx += 1;
            }
            found_fd
        }
    {
        return LK_FF;
    }
    for kw in ["LATCH", "DLH", "DLL", "LDN", "LDP", "TLAT", "LHQ", "LNQ"] {
        if u.contains(kw) {
            return LK_LATCH;
        }
    }
    for kw in ["SRAM", "ROM", "RF_", "REGFILE", "PLL", "DLL_", "PHY", "ADC", "DAC", "MEM_", "MACRO", "PAD", "IO_"] {
        if u.contains(kw) {
            return LK_MACRO;
        }
    }
    if u.contains("MUX") || u.contains("MX2") || u.contains("MX4") || u.contains("MX8")
        || u.contains("MXI2") || u.contains("MXI4") || u.contains("MXI8")
    {
        return LK_MUX;
    }
    if contains_tok_or_pfx(&u, "INV") || contains_tok_or_pfx(&u, "CINV")
        || contains_tok_or_pfx(&u, "CKINV") || contains_tok_or_pfx(&u, "KINV")
        || u.contains("INVD") || u.contains("CKND") || u.contains("INVX") || u.starts_with("IV")
    {
        return LK_INV;
    }
    if contains_tok_or_pfx(&u, "BUF") || contains_tok_or_pfx(&u, "CBUF")
        || contains_tok_or_pfx(&u, "CKBUF") || contains_tok_or_pfx(&u, "KBUF")
        || u.contains("BUFD") || u.contains("BUFX") || u.contains("CKBD") || u.contains("DLY")
        || u.as_bytes().windows(4).any(|w| &w[..3] == b"DEL" && w[3].is_ascii_digit())
    {
        return LK_BUF;
    }
    if contains_tok_or_pfx(&u, "XNOR") || contains_tok_or_pfx(&u, "CXNOR")
        || contains_tok_or_pfx(&u, "CKXNOR") || contains_tok_or_pfx(&u, "KXNOR")
        || contains_tok_or_pfx(&u, "XNR2") || contains_tok_or_pfx(&u, "XNR3") || contains_tok_or_pfx(&u, "XNR4")
    {
        return LK_XNOR;
    }
    if contains_tok_or_pfx(&u, "XOR") || contains_tok_or_pfx(&u, "CXOR")
        || contains_tok_or_pfx(&u, "CKXOR") || contains_tok_or_pfx(&u, "KXOR")
        || contains_tok_or_pfx(&u, "XR2") || contains_tok_or_pfx(&u, "XR3") || contains_tok_or_pfx(&u, "XR4")
    {
        return LK_XOR;
    }
    if contains_tok_or_pfx(&u, "NAND") || contains_tok_or_pfx(&u, "CNAND")
        || contains_tok_or_pfx(&u, "CKNAND") || contains_tok_or_pfx(&u, "KNAND")
        || contains_tok_or_pfx(&u, "ND2") || contains_tok_or_pfx(&u, "ND3") || contains_tok_or_pfx(&u, "ND4")
    {
        return LK_NAND;
    }
    if contains_tok_or_pfx(&u, "NOR") || contains_tok_or_pfx(&u, "CNOR")
        || contains_tok_or_pfx(&u, "CKNOR") || contains_tok_or_pfx(&u, "KNOR")
        || contains_tok_or_pfx(&u, "NR2") || contains_tok_or_pfx(&u, "NR3") || contains_tok_or_pfx(&u, "NR4")
    {
        return LK_NOR;
    }
    if contains_tok_or_pfx(&u, "AND") || contains_tok_or_pfx(&u, "CAND")
        || contains_tok_or_pfx(&u, "CKAND") || contains_tok_or_pfx(&u, "KAND")
        || contains_tok_or_pfx(&u, "AN2") || contains_tok_or_pfx(&u, "AN3") || contains_tok_or_pfx(&u, "AN4")
    {
        return LK_AND;
    }
    if contains_tok_or_pfx(&u, "OR2") || contains_tok_or_pfx(&u, "OR3") || contains_tok_or_pfx(&u, "OR4")
        || contains_tok_or_pfx(&u, "COR2") || contains_tok_or_pfx(&u, "COR3") || contains_tok_or_pfx(&u, "COR4")
        || contains_tok_or_pfx(&u, "CKOR2") || contains_tok_or_pfx(&u, "CKOR3") || contains_tok_or_pfx(&u, "CKOR4")
        || contains_tok_or_pfx(&u, "KOR2") || contains_tok_or_pfx(&u, "KOR3") || contains_tok_or_pfx(&u, "KOR4")
        || u == "OR" || u.starts_with("OR_") || u.ends_with("_OR") || u.contains("_OR_")
    {
        return LK_OR;
    }
    for kw in ["AOI", "OAI", "AO2", "AO3", "OA2", "OA3", "FA", "HA", "ADD", "MAJ"] {
        if u.contains(kw) {
            return LK_COMBO;
        }
    }
    LK_UNKNOWN
}

fn is_clock_pin_base(u: &str) -> bool {
    let trimmed = u.trim_end_matches(|c: char| c.is_ascii_digit());
    matches!(trimmed, "CK" | "CP" | "CLK" | "CLKIN" | "GCK" | "GCLK_IN" | "CKN" | "CPN")
}

fn is_output_pin_base(u: &str) -> bool {
    matches!(
        u,
        "Z" | "ZN" | "Y" | "YN" | "Q" | "QN" | "QB" | "Q_N" | "GCLK" | "ECK" | "QCLK" | "OUT"
            | "O" | "CO" | "COUT" | "S_OUT" | "SO" | "SUM" | "H" | "L" | "HI" | "LO" | "Y0" | "Y1"
    )
}

fn is_select_pin_base(u: &str) -> bool {
    matches!(u, "S" | "S0" | "S1" | "S2" | "SEL" | "SEL0" | "SEL1")
}

fn is_enable_pin_base(u: &str) -> bool {
    matches!(u, "E" | "EN" | "ENB" | "TE" | "SE" | "CE" | "CEN" | "G" | "GN" | "GATE")
}

fn is_reset_pin_base(u: &str) -> bool {
    matches!(u, "R" | "RN" | "RST" | "RSTN" | "RSTB" | "CDN" | "CD" | "CLR" | "CLRN" | "RESET" | "RESETN")
}

fn is_set_pin_base(u: &str) -> bool {
    matches!(u, "SDN" | "SD" | "SET" | "SETN" | "PRE" | "PREN" | "SN" | "PST")
}

fn is_input_pin_base(u: &str) -> bool {
    matches!(
        u,
        "A" | "A0" | "A1" | "A2" | "A3" | "A4" | "B" | "B0" | "B1" | "B2" | "B3" | "C" | "C0"
            | "C1" | "D" | "D0" | "D1" | "DA" | "DB" | "DI" | "DIN" | "I" | "I0" | "I1" | "I2"
            | "I3" | "IN" | "IN0" | "IN1" | "SI" | "SCAN_IN" | "TI"
    )
}

fn infer_pin_dir_role_codes(pin_name: &str, logic_kind: u8) -> (u8, u8) {
    let base = pin_name.split('[').next().unwrap_or(pin_name).trim();
    let u = base.to_ascii_uppercase();
    if logic_kind == LK_TIE_HI || logic_kind == LK_TIE_LO {
        return (PD_OUTPUT, PR_TIE);
    }
    if logic_kind == LK_ICG {
        if is_clock_pin_base(&u) {
            return (PD_INPUT, PR_CLOCK);
        }
        if matches!(u.as_str(), "Q" | "GCLK" | "ECK" | "Z" | "Y" | "QCLK" | "CLKOUT") {
            return (PD_OUTPUT, PR_DATA_OUT);
        }
        if is_enable_pin_base(&u) {
            return (PD_INPUT, PR_ENABLE);
        }
    }
    if logic_kind == LK_FF || logic_kind == LK_LATCH {
        if is_clock_pin_base(&u) || (logic_kind == LK_LATCH && matches!(u.as_str(), "G" | "GN" | "EN")) {
            return (PD_INPUT, PR_CLOCK);
        }
        if is_reset_pin_base(&u) {
            return (PD_INPUT, PR_RESET);
        }
        if is_set_pin_base(&u) {
            return (PD_INPUT, PR_SET);
        }
        if matches!(u.as_str(), "Q" | "QN" | "QB" | "Q_N" | "SO" | "S_OUT") {
            return (PD_OUTPUT, PR_DATA_OUT);
        }
        if matches!(u.as_str(), "SE" | "TE" | "EN" | "CE") {
            return (PD_INPUT, PR_ENABLE);
        }
        if is_input_pin_base(&u) || matches!(u.as_str(), "D" | "SI" | "NEXT_STATE") {
            return (PD_INPUT, PR_DATA_IN);
        }
    }
    if logic_kind == LK_MUX {
        if is_select_pin_base(&u) {
            return (PD_INPUT, PR_SELECT);
        }
        if is_output_pin_base(&u) {
            return (PD_OUTPUT, PR_DATA_OUT);
        }
        if is_input_pin_base(&u) {
            return (PD_INPUT, PR_DATA_IN);
        }
    }
    if is_output_pin_base(&u) { return (PD_OUTPUT, PR_DATA_OUT); }
    if is_clock_pin_base(&u) { return (PD_INPUT, PR_CLOCK); }
    if is_reset_pin_base(&u) { return (PD_INPUT, PR_RESET); }
    if is_set_pin_base(&u) { return (PD_INPUT, PR_SET); }
    if is_select_pin_base(&u) { return (PD_INPUT, PR_SELECT); }
    if is_enable_pin_base(&u) { return (PD_INPUT, PR_ENABLE); }
    if is_input_pin_base(&u) { return (PD_INPUT, PR_DATA_IN); }
    if u.contains("OUT") || u.contains("_Q") || u.contains("RDATA") || u.contains("DOUT") {
        return (PD_OUTPUT, PR_DATA_OUT);
    }
    if u.contains("CLK") || u.contains("CK") {
        return (PD_INPUT, PR_CLOCK);
    }
    if u.contains("RST") || u.contains("RESET") || u.contains("CLR") {
        return (PD_INPUT, PR_RESET);
    }
    (PD_INPUT, PR_DATA_IN)
}

#[inline]
fn quantize_delta(delta_um: f64, span_um: f64) -> i64 {
    if span_um <= 1e-6 || delta_um.abs() < 1e-6 {
        return 0;
    }
    ((delta_um / span_um) * 65535.0).round() as i64
}

#[inline]
fn oriented_size_code(w: f64, h: f64, ocode: u8) -> (f64, f64) {
    if matches!(ocode, 2 | 3 | 6 | 7) {
        (h, w)
    } else {
        (w, h)
    }
}

#[inline]
fn transform_local_point_code(u: f64, v: f64, w: f64, h: f64, ocode: u8, llx: f64, lly: f64) -> (f64, f64) {
    match ocode {
        0 => (llx + u, lly + v),         // N
        1 => (llx + w - u, lly + h - v), // S
        2 => (llx + v, lly + w - u),     // E
        3 => (llx + h - v, lly + u),     // W
        4 => (llx + w - u, lly + v),     // FN
        5 => (llx + u, lly + h - v),     // FS
        6 => (llx + v, lly + u),         // FE
        7 => (llx + h - v, lly + w - u), // FW
        _ => (llx + u, lly + v),
    }
}

/// Encode a single self-contained `NLC2` CDC chunk body (exact bit-for-bit match with `common/circuit/netlist_pack.py`).
#[allow(clippy::too_many_arguments)]
fn encode_nlc2_chunk(
    chunk_nets: &[(String, u8, Vec<(String, String, u8, i64, i64)>)],
    inst_meta: &FxHashMap<String, (String, u8, f64, f64)>,
    has_coords: bool,
    has_pin_offsets: bool,
    die_bbox: (f64, f64, f64, f64),
) -> Result<(Vec<u8>, usize, Vec<u8>, String), String> {
    let mut local_inst_set: FxHashSet<&str> = FxHashSet::default();
    let mut pin_set: FxHashSet<&str> = FxHashSet::default();
    for (_, _, conns) in chunk_nets {
        for (iname, pname, _, _, _) in conns {
            local_inst_set.insert(iname.as_str());
            if !pname.is_empty() {
                pin_set.insert(pname.as_str());
            }
        }
    }
    let mut local_insts: Vec<&str> = local_inst_set.into_iter().collect();
    local_insts.sort_unstable();
    let mut local_inst_idx: FxHashMap<&str, usize> = FxHashMap::default();
    local_inst_idx.reserve(local_insts.len());
    let mut master_set: FxHashSet<&str> = FxHashSet::default();
    for (i, &nm) in local_insts.iter().enumerate() {
        local_inst_idx.insert(nm, i);
        if let Some((m, _, _, _)) = inst_meta.get(nm) {
            master_set.insert(m.as_str());
        } else {
            master_set.insert("UNKNOWN");
        }
    }
    let mut local_masters: Vec<String> = master_set.into_iter().map(|s| s.to_string()).collect();
    local_masters.sort();
    let mut master_idx: FxHashMap<&str, u64> = FxHashMap::default();
    for (i, m) in local_masters.iter().enumerate() {
        master_idx.insert(m.as_str(), i as u64);
    }
    let mut sorted_pins: Vec<&str> = pin_set.into_iter().collect();
    sorted_pins.sort_unstable();
    let mut local_pins: Vec<String> = Vec::with_capacity(sorted_pins.len() + 1);
    local_pins.push(String::new());
    for p in sorted_pins {
        local_pins.push(p.to_string());
    }
    let mut pin_idx: FxHashMap<&str, u64> = FxHashMap::default();
    for (i, p) in local_pins.iter().enumerate() {
        pin_idx.insert(p.as_str(), i as u64);
    }

    let inst_count = local_insts.len();
    let mut inst_master_ids: Vec<u64> = Vec::with_capacity(inst_count);
    let mut inst_logic_kinds: Vec<u8> = Vec::with_capacity(inst_count);
    let mut inst_x_q: Vec<u16> = if has_coords { Vec::with_capacity(inst_count) } else { Vec::new() };
    let mut inst_y_q: Vec<u16> = if has_coords { Vec::with_capacity(inst_count) } else { Vec::new() };
    let (x0, y0, x1, y1) = die_bbox;
    for &nm in &local_insts {
        if let Some((m, lk, cx, cy)) = inst_meta.get(nm) {
            inst_master_ids.push(master_idx[m.as_str()]);
            inst_logic_kinds.push(*lk);
            if has_coords {
                inst_x_q.push(quantize_coord_u16(*cx, x0, x1));
                inst_y_q.push(quantize_coord_u16(*cy, y0, y1));
            }
        } else {
            inst_master_ids.push(master_idx["UNKNOWN"]);
            inst_logic_kinds.push(LK_COMBO);
            if has_coords {
                inst_x_q.push(0);
                inst_y_q.push(0);
            }
        }
    }

    let net_count = chunk_nets.len();
    let mut net_names_b: Vec<&[u8]> = Vec::with_capacity(net_count);
    let mut net_flags: Vec<u8> = Vec::with_capacity(net_count);
    let mut net_conn_counts: Vec<u64> = Vec::with_capacity(net_count);
    let mut conn_inst_deltas: Vec<u64> = Vec::new();
    let mut conn_pin_ids: Vec<u64> = Vec::new();
    let mut conn_dir_roles: Vec<u8> = Vec::new();
    let mut conn_dx_q: Vec<i64> = Vec::new();
    let mut conn_dy_q: Vec<i64> = Vec::new();

    for (nname, nflag, conns) in chunk_nets {
        net_names_b.push(nname.as_bytes());
        net_flags.push(*nflag);
        let mut rows: Vec<(usize, u64, u8, i64, i64)> = conns
            .iter()
            .map(|(iname, pname, dr, dx, dy)| {
                (
                    local_inst_idx[iname.as_str()],
                    *pin_idx.get(pname.as_str()).unwrap_or(&0),
                    *dr,
                    *dx,
                    *dy,
                )
            })
            .collect();
        rows.sort_unstable();
        net_conn_counts.push(rows.len() as u64);
        let mut prev_iid = 0usize;
        for (iid, pid, dr, dx, dy) in rows {
            conn_inst_deltas.push((iid - prev_iid) as u64);
            prev_iid = iid;
            conn_pin_ids.push(pid);
            conn_dir_roles.push(dr);
            if has_pin_offsets {
                conn_dx_q.push(dx);
                conn_dy_q.push(dy);
            }
        }
    }

    let chunk_flags: u16 = (if has_coords { CDC_FLAG_HAS_COORDS } else { 0 })
        | (if has_pin_offsets { CDC_FLAG_HAS_PIN_OFFSETS } else { 0 });

    let mut raw = Vec::with_capacity(64 + inst_count * 24 + conn_inst_deltas.len() * 8);
    raw.extend_from_slice(CDC_CHUNK_BODY_MAGIC);
    raw.extend_from_slice(&CDC_CHUNK_BODY_VERSION.to_le_bytes());
    raw.extend_from_slice(&chunk_flags.to_le_bytes());
    raw.extend_from_slice(&(net_count as u32).to_le_bytes());
    raw.extend_from_slice(&(inst_count as u32).to_le_bytes());
    raw.extend_from_slice(&(conn_inst_deltas.len() as u32).to_le_bytes());

    encode_str_table_interleaved(&mut raw, &local_masters);
    encode_str_table_interleaved(&mut raw, &local_pins);
    let inst_slices: Vec<&[u8]> = local_insts.iter().map(|s| s.as_bytes()).collect();
    encode_front_coded_uvar(&mut raw, &inst_slices);
    for &mid in &inst_master_ids { push_uvarint(&mut raw, mid); }
    raw.extend_from_slice(&inst_logic_kinds);
    if has_coords {
        for &x in &inst_x_q { raw.extend_from_slice(&x.to_le_bytes()); }
        for &y in &inst_y_q { raw.extend_from_slice(&y.to_le_bytes()); }
    }
    encode_front_coded_uvar(&mut raw, &net_names_b);
    raw.extend_from_slice(&net_flags);
    for &cc in &net_conn_counts { push_uvarint(&mut raw, cc); }
    for &d in &conn_inst_deltas { push_uvarint(&mut raw, d); }
    for &pid in &conn_pin_ids { push_uvarint(&mut raw, pid); }
    raw.extend_from_slice(&conn_dir_roles);
    if has_pin_offsets {
        for &dx in &conn_dx_q { push_svarint(&mut raw, dx); }
        for &dy in &conn_dy_q { push_svarint(&mut raw, dy); }
    }

    let comp = zlib_compress(&raw, 6)?;
    let framed = pack_dafp_frame(NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, NETLIST_ARTIFACT_TYPE_PART, &comp);
    let sha = sha256_hex(&framed);
    Ok((comp, raw.len(), framed, sha))
}

pub(crate) fn encode_nlc2_chunk_pub(
    chunk_nets: &[(String, u8, Vec<(String, String, u8, i64, i64)>)],
    inst_meta: &FxHashMap<String, (String, u8, f64, f64)>,
    has_coords: bool,
    has_pin_offsets: bool,
    die_bbox: (f64, f64, f64, f64),
) -> Result<(Vec<u8>, usize, Vec<u8>, String), String> {
    encode_nlc2_chunk(chunk_nets, inst_meta, has_coords, has_pin_offsets, die_bbox)
}

pub(crate) struct ParsedDefNetlist {
    pub top_module: String,
    pub die_bbox: Option<(f64, f64, f64, f64)>,
    pub has_coords: bool,
    pub has_any_pin_offset: bool,
    pub instance_count: usize,
    pub port_count: usize,
    pub pin_connection_count: usize,
    pub logic_kind_counts: Vec<(String, usize)>,
    pub top_hierarchies: Vec<(String, usize)>,
    pub top_masters: Vec<(String, usize)>,
    pub high_fanout_nets: Vec<(String, usize, usize)>,
    pub floating_net_count: usize,
    pub ports_meta: Vec<(String, u8, String, f64, f64)>,
    pub inst_meta: FxHashMap<String, (String, u8, f64, f64)>,
    pub sorted_nets: Vec<(String, u8, Vec<(String, String, u8, i64, i64)>)>,
    pub orphan_rows: Vec<(String, String, u8, f64, f64)>,
}

fn parse_comp_placement_netlist(rest: &[u8]) -> Option<(i64, i64, u8)> {
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &rest[pos..]) {
        let mut p = pos + rel + 1;
        while p < rest.len() && rest[p].is_ascii_whitespace() {
            p += 1;
        }
        let ks = p;
        while p < rest.len() && rest[p].is_ascii_alphabetic() {
            p += 1;
        }
        let kw = &rest[ks..p];
        if eq_ignore_ascii_case(kw, b"PLACED")
            || eq_ignore_ascii_case(kw, b"FIXED")
            || eq_ignore_ascii_case(kw, b"COVER")
        {
            while p < rest.len() && rest[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < rest.len() && rest[p] == b'(' {
                p += 1;
                while p < rest.len() && rest[p].is_ascii_whitespace() { p += 1; }
                let xs = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' { p += 1; }
                let ix = parse_i64_ascii(&rest[xs..p])?;
                while p < rest.len() && rest[p].is_ascii_whitespace() { p += 1; }
                let ys = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' { p += 1; }
                let iy = parse_i64_ascii(&rest[ys..p])?;
                while p < rest.len() && rest[p] != b')' { p += 1; }
                if p < rest.len() { p += 1; }
                while p < rest.len() && rest[p].is_ascii_whitespace() { p += 1; }
                let os = p;
                while p < rest.len() && rest[p].is_ascii_alphabetic() { p += 1; }
                return Some((ix, iy, parse_orient_code_b(&rest[os..p])));
            }
        }
        pos = pos + rel + 1;
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn parse_def_netlist_to_parsed_pub(
    py: Python<'_>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    pin_ranges: Vec<(usize, usize)>,
    net_ranges: Vec<(usize, usize)>,
    lef_sizes: HashMap<String, (f64, f64)>,
    lef_is_block: Vec<String>,
    lef_pin_dirs: HashMap<String, HashMap<String, u8>>,
    lef_pin_centers: HashMap<String, HashMap<String, (f64, f64)>>,
    lef_cell_kinds: HashMap<String, u8>,
    lib_logic_kinds: HashMap<String, u8>,
    lib_pin_meta: HashMap<String, HashMap<String, (u8, u8)>>,
    scene_macros: Vec<(String, String, f64, f64, f64, f64, u8)>,
    scene_ports: Vec<(String, u8, f64, f64)>,
    top_module_in: String,
    dbu_in: f64,
    die_bbox_in: Option<(f64, f64, f64, f64)>,
    include_clock_nets: bool,
    max_net_pins: usize,
    num_threads: usize,
) -> PyResult<ParsedDefNetlist> {
    py.allow_threads(|| -> Result<ParsedDefNetlist, String> {
            let lef_block_set: FxHashSet<String> = lef_is_block.into_iter().collect();
            let n_threads = num_threads.max(1).min(32);
            let pool = build_pool(n_threads)?;
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");

            // Load file: mmap for plain DEF, or read/decompress once for `.gz`
            let owned_gz_buf: Vec<u8>;
            let mmap_opt: Option<memmap2::Mmap>;
            let data: &[u8];
            if is_gz {
                owned_gz_buf = read_file_bytes_maybe_gz(Path::new(&def_path))?;
                data = &owned_gz_buf;
            } else {
                let f = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                let meta = f.metadata().map_err(|e| e.to_string())?;
                if meta.len() == 0 {
                    owned_gz_buf = Vec::new();
                    data = &owned_gz_buf;
                } else {
                    let mm = unsafe { MmapOptions::new().map(&f) }.map_err(|e| e.to_string())?;
                    mmap_opt = Some(mm);
                    data = mmap_opt.as_ref().unwrap();
                }
            }

            // Auto-index ranges if caller didn't pass them (e.g., standalone vwp.circuit --def or .def.gz)
            let mut eff_comp_ranges = comp_ranges;
            let mut eff_pin_ranges = pin_ranges;
            let mut eff_net_ranges = net_ranges;
            let mut top_module = top_module_in;
            let mut dbu = dbu_in.max(1.0);
            let mut die_bbox = die_bbox_in;

            if eff_comp_ranges.is_empty() && eff_net_ranges.is_empty() && !data.is_empty() {
                let n = data.len();
                let mut active: Option<&'static [u8]> = None;
                let mut body_start = 0usize;
                let mut pos = 0usize;
                static END_SECS: &[&[u8]] = &[
                    b"COMPONENTS", b"PINS", b"NETS", b"SPECIALNETS", b"GROUPS", b"REGIONS",
                    b"BLOCKAGES", b"VIAS", b"NONDEFAULTRULES", b"PROPERTYDEFINITIONS",
                    b"SCANCHAINS", b"PINPROPERTIES", b"SLOTS", b"FILLS", b"STYLES", b"BEGINEXT",
                ];
                while pos < n {
                    let nl = memchr::memchr(b'\n', &data[pos..n]).map(|r| pos + r).unwrap_or(n);
                    let line = trim_ascii(&data[pos..nl]);
                    let next_pos = if nl < n { nl + 1 } else { n };
                    if let Some(sec) = active {
                        let is_end = if sec == b"BEGINEXT" {
                            line.len() >= 6 && eq_ignore_ascii_case(&line[..6], b"ENDEXT")
                        } else if line.len() >= 4 + sec.len()
                            && eq_ignore_ascii_case(&line[..3], b"END")
                            && line[3].is_ascii_whitespace()
                        {
                            let r = trim_ascii(&line[3..]);
                            r.len() >= sec.len()
                                && eq_ignore_ascii_case(&r[..sec.len()], sec)
                                && (r.len() == sec.len() || r[sec.len()].is_ascii_whitespace() || r[sec.len()] == b';')
                        } else {
                            false
                        };
                        if is_end {
                            if pos > body_start {
                                match sec {
                                    b"COMPONENTS" => eff_comp_ranges.push((body_start, pos)),
                                    b"PINS" => eff_pin_ranges.push((body_start, pos)),
                                    b"NETS" => eff_net_ranges.push((body_start, pos)),
                                    _ => {}
                                }
                            }
                            active = None;
                        }
                        pos = next_pos;
                        continue;
                    }
                    if line.is_empty() || line[0] == b'#' {
                        pos = next_pos;
                        continue;
                    }
                    let mut ke = 0usize;
                    while ke < line.len() && line[ke].is_ascii_alphabetic() {
                        ke += 1;
                    }
                    let kw = &line[..ke];
                    if ke > 0 && (ke == line.len() || line[ke].is_ascii_whitespace() || line[ke] == b';') {
                        if eq_ignore_ascii_case(kw, b"DESIGN") {
                            let semi = memchr::memchr(b';', &data[pos..n]).map(|r| pos + r).unwrap_or(nl);
                            let toks: Vec<&[u8]> = trim_ascii(&data[pos..semi])
                                .split(|&b| b.is_ascii_whitespace())
                                .filter(|t| !t.is_empty())
                                .collect();
                            if toks.len() >= 2 {
                                top_module = String::from_utf8_lossy(&unescape_def_bytes(toks[1])).into_owned();
                            }
                            pos = if semi < n { semi + 1 } else { n };
                            continue;
                        } else if eq_ignore_ascii_case(kw, b"UNITS") {
                            let semi = memchr::memchr(b';', &data[pos..n]).map(|r| pos + r).unwrap_or(nl);
                            let toks: Vec<&[u8]> = trim_ascii(&data[pos..semi])
                                .split(|&b| b.is_ascii_whitespace())
                                .filter(|t| !t.is_empty())
                                .collect();
                            if toks.len() >= 4
                                && eq_ignore_ascii_case(toks[1], b"DISTANCE")
                                && eq_ignore_ascii_case(toks[2], b"MICRONS")
                            {
                                if let Some(v) = parse_i64_ascii(toks[3]) {
                                    if v > 0 {
                                        dbu = v as f64;
                                    }
                                }
                            }
                            pos = if semi < n { semi + 1 } else { n };
                            continue;
                        } else if eq_ignore_ascii_case(kw, b"DIEAREA") && die_bbox.is_none() {
                            let semi = memchr::memchr(b';', &data[pos..n]).map(|r| pos + r).unwrap_or(nl);
                            let stmt = &data[pos..semi];
                            let mut xs = Vec::new();
                            let mut ys = Vec::new();
                            let mut sp = 0usize;
                            while let Some(lpr) = memchr::memchr(b'(', &stmt[sp..]) {
                                let lp = sp + lpr;
                                let Some(rpr) = memchr::memchr(b')', &stmt[lp + 1..]) else { break };
                                let inner = trim_ascii(&stmt[lp + 1..lp + 1 + rpr]);
                                sp = lp + 2 + rpr;
                                let mut it = inner.split(|&b| b.is_ascii_whitespace()).filter(|t| !t.is_empty());
                                if let (Some(xb), Some(yb)) = (it.next(), it.next()) {
                                    if let (Some(xv), Some(yv)) = (parse_i64_ascii(xb), parse_i64_ascii(yb)) {
                                        xs.push(xv as f64 / dbu);
                                        ys.push(yv as f64 / dbu);
                                    }
                                }
                            }
                            if xs.len() >= 2 {
                                let x0 = xs.iter().cloned().fold(f64::INFINITY, f64::min);
                                let y0 = ys.iter().cloned().fold(f64::INFINITY, f64::min);
                                let x1 = xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                                let y1 = ys.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                                if x1 > x0 && y1 > y0 {
                                    die_bbox = Some((x0, y0, x1, y1));
                                }
                            }
                            pos = if semi < n { semi + 1 } else { n };
                            continue;
                        } else if let Some(&sec_kw) = END_SECS.iter().find(|&&c| eq_ignore_ascii_case(kw, c)) {
                            active = Some(sec_kw);
                            if sec_kw == b"PROPERTYDEFINITIONS" || sec_kw == b"BEGINEXT" {
                                body_start = next_pos;
                                pos = next_pos;
                            } else {
                                let semi = memchr::memchr(b';', &data[pos..n]).map(|r| pos + r).unwrap_or(nl);
                                body_start = if semi < n { semi + 1 } else { next_pos };
                                pos = body_start;
                            }
                            continue;
                        }
                    }
                    pos = next_pos;
                }
            }

            let inv_dbu = 1.0 / dbu;

            // Helper to resolve logic_kind for a master (cached per shard)
            let resolve_lk = |master: &str, is_macro: bool| -> u8 {
                if is_macro || lef_block_set.contains(master) {
                    return LK_MACRO;
                }
                if let Some(&lk) = lib_logic_kinds.get(master) {
                    if lk != LK_UNKNOWN {
                        return lk;
                    }
                }
                let inf = infer_logic_kind_code(master);
                if inf != LK_UNKNOWN {
                    return inf;
                }
                if let Some(&lck) = lef_cell_kinds.get(master) {
                    if lck == 1 {
                        return LK_FF;
                    }
                    if lck == 2 {
                        return LK_LATCH;
                    }
                }
                LK_COMBO
            };

            // 1. Pre-seed Hard Macros & Ports from scene
            let mut inst_meta: FxHashMap<String, (String, u8, f64, f64)> = FxHashMap::default();
            let mut macro_geom: FxHashMap<String, (String, f64, f64, f64, f64, u8, f64, f64)> =
                FxHashMap::default();
            for (iname, master, llx, lly, w, h, ocode) in scene_macros {
                let (ow, oh) = oriented_size_code(w, h, ocode);
                let cx = llx + ow * 0.5;
                let cy = lly + oh * 0.5;
                inst_meta.insert(iname.clone(), (master.clone(), LK_MACRO, cx, cy));
                macro_geom.insert(iname, (master, llx, lly, w, h, ocode, cx, cy));
            }

            let mut port_dir_map: FxHashMap<String, u8> = FxHashMap::default();
            let mut port_net_map: FxHashMap<String, String> = FxHashMap::default();
            let mut port_coords: FxHashMap<String, (f64, f64)> = FxHashMap::default();
            for (pname, dcode, x, y) in scene_ports {
                port_dir_map.insert(pname.clone(), dcode);
                port_coords.insert(pname, (x, y));
            }

            // 2. Parse DEF PINS section
            for &(ps, pe) in &eff_pin_ranges {
                let cleaned = crate::util::strip_def_comments_and_quotes(&data[ps..pe]);
                let slice: &[u8] = &cleaned;
                let mut pos = 0usize;
                while pos < slice.len() {
                    let semi = memchr::memchr(b';', &slice[pos..]).map(|r| pos + r).unwrap_or(slice.len());
                    let st = trim_ascii(&slice[pos..semi]);
                    pos = if semi < slice.len() { semi + 1 } else { slice.len() };
                    if st.len() < 4 || st[0] != b'-' {
                        continue;
                    }
                    let rest = trim_ascii(&st[1..]);
                    let mut i = 0usize;
                    while i < rest.len() && !rest[i].is_ascii_whitespace() { i += 1; }
                    if i == 0 { continue; }
                    let pname = String::from_utf8_lossy(&unescape_def_bytes(&rest[..i])).into_owned();
                    let toks: Vec<&[u8]> = rest[i..]
                        .split(|&b| b.is_ascii_whitespace())
                        .filter(|t| !t.is_empty())
                        .collect();
                    let mut net_nm: Option<String> = None;
                    let mut pdir = PD_INOUT;
                    let mut is_pg = false;
                    let mut placed_xy: Option<(f64, f64)> = None;
                    let mut ti = 0usize;
                    while ti < toks.len() {
                        if toks[ti] == b"+" && ti + 2 < toks.len() {
                            if eq_ignore_ascii_case(toks[ti + 1], b"NET") {
                                net_nm = Some(String::from_utf8_lossy(&unescape_def_bytes(toks[ti + 2])).into_owned());
                            } else if eq_ignore_ascii_case(toks[ti + 1], b"DIRECTION") {
                                let d = toks[ti + 2];
                                pdir = if eq_ignore_ascii_case(d, b"INPUT") {
                                    PD_INPUT
                                } else if eq_ignore_ascii_case(d, b"OUTPUT") {
                                    PD_OUTPUT
                                } else {
                                    PD_INOUT
                                };
                            } else if eq_ignore_ascii_case(toks[ti + 1], b"USE") {
                                if eq_ignore_ascii_case(toks[ti + 2], b"POWER")
                                    || eq_ignore_ascii_case(toks[ti + 2], b"GROUND")
                                    || eq_ignore_ascii_case(toks[ti + 2], b"ANALOG")
                                {
                                    is_pg = true;
                                }
                            } else if (eq_ignore_ascii_case(toks[ti + 1], b"PLACED")
                                || eq_ignore_ascii_case(toks[ti + 1], b"FIXED")
                                || eq_ignore_ascii_case(toks[ti + 1], b"COVER"))
                                && ti + 5 < toks.len()
                                && toks[ti + 2] == b"("
                            {
                                if let (Some(px), Some(py)) = (parse_i64_ascii(toks[ti + 3]), parse_i64_ascii(toks[ti + 4])) {
                                    placed_xy = Some((px as f64 * inv_dbu, py as f64 * inv_dbu));
                                }
                            }
                        }
                        ti += 1;
                    }
                    if is_pg {
                        continue;
                    }
                    if let Some(xy) = placed_xy {
                        port_coords.insert(pname.clone(), xy);
                    }
                    port_dir_map.insert(pname.clone(), pdir);
                    if let Some(explicit_net) = net_nm {
                        port_net_map.insert(pname, explicit_net);
                    }
                }
            }

            // 3. Parallel Parse DEF COMPONENTS section
            if !eff_comp_ranges.is_empty() {
                let total_c: usize = eff_comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                let sub_c = split_mmap_semicolon_ranges(
                    data,
                    &eff_comp_ranges,
                    if n_threads >= 2 && total_c >= 512 * 1024 { n_threads * 2 } else { 1 },
                    (total_c / (n_threads * 2).max(1)).max(256 * 1024),
                );
                type CompPart = (
                    Vec<(String, String, u8, f64, f64)>,
                    Vec<(String, String, f64, f64, f64, f64, u8, f64, f64)>,
                );
                let comp_parts: Vec<CompPart> = pool.install(|| {
                    sub_c
                        .par_iter()
                        .map(|&(s, e)| {
                            let cleaned = crate::util::strip_def_comments_and_quotes(&data[s..e]);
                            let slice: &[u8] = &cleaned;
                            let mut insts = Vec::new();
                            let mut macros = Vec::new();
                            let mut lk_cache: FxHashMap<String, u8> = FxHashMap::default();
                            let mut pos = 0usize;
                            while pos < slice.len() {
                                let semi = memchr::memchr(b';', &slice[pos..]).map(|r| pos + r).unwrap_or(slice.len());
                                let st = trim_ascii(&slice[pos..semi]);
                                pos = if semi < slice.len() { semi + 1 } else { slice.len() };
                                if st.len() < 5 || st[0] != b'-' || st[1] > 32 {
                                    continue;
                                }
                                let mut p = 2usize;
                                while p < st.len() && st[p].is_ascii_whitespace() { p += 1; }
                                let is_s = p;
                                while p < st.len() && !st[p].is_ascii_whitespace() { p += 1; }
                                let raw_i = &st[is_s..p];
                                while p < st.len() && st[p].is_ascii_whitespace() { p += 1; }
                                let ms_s = p;
                                while p < st.len() && !st[p].is_ascii_whitespace() { p += 1; }
                                let raw_m = &st[ms_s..p];
                                if raw_i.is_empty() || raw_m.is_empty() {
                                    continue;
                                }
                                let master = String::from_utf8_lossy(&unescape_def_bytes(raw_m)).into_owned();
                                let mu = master.to_ascii_uppercase();
                                // Skip strictly physical-only filler/decap/welltap cells (do not drop real
                                // logic/boundary-scan/clock-tap cells like `CLK_TAP_BUF` or `BSD_BOUNDARY_FF`).
                                if mu.starts_with("FILL") || mu.starts_with("DECAP") || mu.starts_with("ENDCAP")
                                    || mu.starts_with("TAPCELL") || mu.starts_with("DCAP") || mu.starts_with("WELLTAP")
                                    || mu.contains("_FILL") || mu.contains("_DECAP") || mu.contains("_ENDCAP")
                                    || mu.contains("_WELLTAP") || mu.contains("_TAPCELL")
                                {
                                    continue;
                                }
                                let iname = String::from_utf8_lossy(&unescape_def_bytes(raw_i)).into_owned();
                                let is_blk = lef_block_set.contains(&master);
                                let lk = *lk_cache
                                    .entry(master.clone())
                                    .or_insert_with(|| resolve_lk(&master, is_blk));
                                let (cx, cy) = if let Some((ix, iy, ocode)) = parse_comp_placement_netlist(&st[p..]) {
                                    let llx = ix as f64 * inv_dbu;
                                    let lly = iy as f64 * inv_dbu;
                                    let (w, h) = lef_sizes.get(&master).copied().unwrap_or((0.0, 0.0));
                                    let (ow, oh) = oriented_size_code(w, h, ocode);
                                    let cx = llx + ow * 0.5;
                                    let cy = lly + oh * 0.5;
                                    if lk == LK_MACRO {
                                        macros.push((iname.clone(), master.clone(), llx, lly, w, h, ocode, cx, cy));
                                    }
                                    (cx, cy)
                                } else {
                                    (0.0, 0.0)
                                };
                                insts.push((iname, master, lk, cx, cy));
                            }
                            (insts, macros)
                        })
                        .collect()
                });
                let total_insts: usize = comp_parts.iter().map(|p| p.0.len()).sum();
                inst_meta.reserve(total_insts);
                for (insts, macros) in comp_parts {
                    for (iname, master, lk, cx, cy) in insts {
                        inst_meta.entry(iname).or_insert((master, lk, cx, cy));
                    }
                    for (iname, master, llx, lly, w, h, ocode, cx, cy) in macros {
                        macro_geom.entry(iname).or_insert((master, llx, lly, w, h, ocode, cx, cy));
                    }
                }
            }

            // 4. Parallel Parse DEF NETS section -> (net_name, is_clock, conns: Vec<(inst_or_pin, pin_name)>)
            type RawNet = (String, bool, Vec<(String, String)>);
            let raw_nets: Vec<RawNet> = if !eff_net_ranges.is_empty() {
                let total_n: usize = eff_net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                let sub_n = split_mmap_semicolon_ranges(
                    data,
                    &eff_net_ranges,
                    if n_threads >= 2 && total_n >= 512 * 1024 { n_threads * 2 } else { 1 },
                    (total_n / (n_threads * 2).max(1)).max(256 * 1024),
                );
                pool.install(|| {
                    sub_n
                        .par_iter()
                        .map(|&(s, e)| {
                            let cleaned = crate::util::strip_def_comments_and_quotes(&data[s..e]);
                            let slice: &[u8] = &cleaned;
                            let mut nets = Vec::new();
                            let mut pos = 0usize;
                            while pos < slice.len() {
                                let semi = memchr::memchr(b';', &slice[pos..]).map(|r| pos + r).unwrap_or(slice.len());
                                let st = trim_ascii(&slice[pos..semi]);
                                pos = if semi < slice.len() { semi + 1 } else { slice.len() };
                                if st.len() < 4 || st[0] != b'-' {
                                    continue;
                                }
                                let rest = trim_ascii(&st[1..]);
                                let mut i = 0usize;
                                while i < rest.len() && !rest[i].is_ascii_whitespace() { i += 1; }
                                if i == 0 { continue; }
                                let raw_net = &rest[..i];
                                if eq_ignore_ascii_case(raw_net, b"MUSTJOIN") {
                                    continue;
                                }
                                let after = &rest[i..];
                                let mut conn_end = after.len();
                                let mut scan = 0usize;
                                while let Some(rel) = memchr::memchr(b'+', &after[scan..]) {
                                    let p = scan + rel;
                                    if (crate::util::count_preceding_backslashes_pub(after, p) & 1) == 1 {
                                        scan = p + 1;
                                        continue;
                                    }
                                    let tail = trim_ascii(&after[p + 1..]);
                                    if tail.len() >= 11 && eq_ignore_ascii_case(&tail[..11], b"SYNTHESIZED") {
                                        scan = p + 1;
                                        continue;
                                    }
                                    conn_end = p;
                                    break;
                                }

                                // Check `+ USE POWER|GROUND|ANALOG|CLOCK` (case-insensitive)
                                let props = &after[conn_end..];
                                let mut is_clk = false;
                                let mut is_pg = false;
                                if memchr::memchr(b'+', props).is_some() {
                                    let mut pp = 0usize;
                                    while let Some(rel) = memchr::memchr(b'+', &props[pp..]) {
                                        let mut q = pp + rel + 1;
                                        while q < props.len() && props[q].is_ascii_whitespace() { q += 1; }
                                        if q + 3 <= props.len()
                                            && eq_ignore_ascii_case(&props[q..q + 3], b"USE")
                                            && q + 3 < props.len()
                                            && props[q + 3].is_ascii_whitespace()
                                        {
                                            q += 3;
                                            while q < props.len() && props[q].is_ascii_whitespace() { q += 1; }
                                            let vs = q;
                                            while q < props.len() && !props[q].is_ascii_whitespace() { q += 1; }
                                            let val = &props[vs..q];
                                            if eq_ignore_ascii_case(val, b"POWER")
                                                || eq_ignore_ascii_case(val, b"GROUND")
                                                || eq_ignore_ascii_case(val, b"ANALOG")
                                            {
                                                is_pg = true;
                                                break;
                                            }
                                            if eq_ignore_ascii_case(val, b"CLOCK") {
                                                is_clk = true;
                                            }
                                        }
                                        pp = pp + rel + 1;
                                    }
                                }
                                if is_pg || (is_clk && !include_clock_nets) {
                                    continue;
                                }
                                let cslice = &after[..conn_end];
                                let mut conns = Vec::new();
                                let mut cp = 0usize;
                                while let Some(lpr) = memchr::memchr(b'(', &cslice[cp..]) {
                                    let lp = cp + lpr;
                                    if (crate::util::count_preceding_backslashes_pub(cslice, lp) & 1) == 1 {
                                        cp = lp + 1;
                                        continue;
                                    }
                                    let mut rp_scan = lp + 1;
                                    let mut rp_found: Option<usize> = None;
                                    while let Some(rpr) = memchr::memchr(b')', &cslice[rp_scan..]) {
                                        let cand_rp = rp_scan + rpr;
                                        if (crate::util::count_preceding_backslashes_pub(cslice, cand_rp) & 1) == 0 {
                                            rp_found = Some(cand_rp);
                                            break;
                                        }
                                        rp_scan = cand_rp + 1;
                                    }
                                    let Some(rp) = rp_found else { break };
                                    let inner = trim_ascii(&cslice[lp + 1..rp]);
                                    cp = rp + 1;
                                    let mut it = inner.split(|&b| b.is_ascii_whitespace()).filter(|t| !t.is_empty());
                                    if let (Some(ib), Some(pb)) = (it.next(), it.next()) {
                                        conns.push((
                                            String::from_utf8_lossy(&unescape_def_bytes(ib)).into_owned(),
                                            String::from_utf8_lossy(&unescape_def_bytes(pb)).into_owned(),
                                        ));
                                    }
                                }
                                if conns.is_empty() || conns.len() > max_net_pins {
                                    continue;
                                }
                                let net_name = String::from_utf8_lossy(&unescape_def_bytes(raw_net)).into_owned();
                                nets.push((net_name, is_clk, conns));
                            }
                            nets
                        })
                        .collect::<Vec<_>>()
                        .into_iter()
                        .flatten()
                        .collect()
                })
            } else {
                Vec::new()
            };

            // Derive fallback die_bbox if missing
            if die_bbox.is_none() && (!inst_meta.is_empty() || !port_coords.is_empty()) {
                let mut x0 = f64::INFINITY;
                let mut y0 = f64::INFINITY;
                let mut x1 = f64::NEG_INFINITY;
                let mut y1 = f64::NEG_INFINITY;
                for (_, _, cx, cy) in inst_meta.values() {
                    x0 = x0.min(*cx); y0 = y0.min(*cy);
                    x1 = x1.max(*cx); y1 = y1.max(*cy);
                }
                for (px, py) in port_coords.values() {
                    x0 = x0.min(*px); y0 = y0.min(*py);
                    x1 = x1.max(*px); y1 = y1.max(*py);
                }
                if x0.is_finite() {
                    die_bbox = Some((x0, y0, x1.max(x0 + 1.0), y1.max(y0 + 1.0)));
                }
            }
            let has_coords = die_bbox.is_some() && (!inst_meta.is_empty() || !port_coords.is_empty());
            let (bx0, by0, bx1, by1) = die_bbox.unwrap_or((0.0, 0.0, 1.0, 1.0));
            let span_x = (bx1 - bx0).max(1e-6);
            let span_y = (by1 - by0).max(1e-6);

            // 5. Resolve pin dirs/roles & macro pin offsets, build canonical net_conns
            let mut net_map: FxHashMap<String, (u8, Vec<(String, String, u8, i64, i64)>)> =
                FxHashMap::default();
            net_map.reserve(raw_nets.len() + port_dir_map.len());
            let mut connected_insts: FxHashSet<String> = FxHashSet::default();
            let mut has_any_pin_offset = false;
            let mut total_pin_conns = 0usize;
            let mut net_drivers: FxHashMap<String, usize> = FxHashMap::default();
            let mut net_loads: FxHashMap<String, usize> = FxHashMap::default();

            for (nname, is_clk, conns) in raw_nets {
                let entry = net_map.entry(nname.clone()).or_insert_with(|| (0u8, Vec::new()));
                if is_clk {
                    entry.0 |= NET_FLAG_CLOCK;
                }
                for (inst_s, pin_s) in conns {
                    if inst_s == "PIN" {
                        port_net_map.insert(pin_s.clone(), nname.clone());
                        port_dir_map.entry(pin_s).or_insert(PD_INOUT);
                        continue;
                    }
                    // Ensure instance exists in inst_meta (even if DEF had no COMPONENTS)
                    let (master, lk) = if let Some((m, l, _, _)) = inst_meta.get(&inst_s) {
                        (m.as_str(), *l)
                    } else {
                        inst_meta.insert(inst_s.clone(), ("UNKNOWN".to_string(), LK_COMBO, 0.0, 0.0));
                        ("UNKNOWN", LK_COMBO)
                    };
                    // Resolve pin dir & role
                    let l_dir = lef_pin_dirs.get(master).and_then(|m| m.get(&pin_s)).copied();
                    let (mut pdir, mut prole) = if let Some(&(ld, lr)) = lib_pin_meta
                        .get(master)
                        .and_then(|m| m.get(&pin_s).or_else(|| m.get(pin_s.split('[').next().unwrap_or(&pin_s))))
                    {
                        if ld != PD_UNKNOWN {
                            let role = if lr == PR_UNKNOWN {
                                let (id, ir) = infer_pin_dir_role_codes(&pin_s, lk);
                                if id == ld {
                                    ir
                                } else if ld == PD_OUTPUT {
                                    PR_DATA_OUT
                                } else if ld == PD_INOUT {
                                    PR_INOUT
                                } else {
                                    PR_DATA_IN
                                }
                            } else {
                                lr
                            };
                            (ld, role)
                        } else {
                            infer_pin_dir_role_codes(&pin_s, lk)
                        }
                    } else {
                        infer_pin_dir_role_codes(&pin_s, lk)
                    };
                    if let Some(d) = l_dir {
                        pdir = d;
                    }
                    if pdir == PD_OUTPUT && prole == PR_DATA_IN {
                        prole = PR_DATA_OUT;
                    } else if pdir == PD_INPUT && prole == PR_DATA_OUT {
                        prole = PR_DATA_IN;
                    } else if pdir == PD_INOUT && matches!(prole, PR_UNKNOWN | PR_DATA_IN | PR_DATA_OUT) {
                        prole = PR_INOUT;
                    }
                    if is_clk && pdir == PD_INPUT && prole == PR_DATA_IN {
                        prole = PR_CLOCK;
                    }
                    let dr = ((pdir & 0xF) << 4) | (prole & 0xF);
                    let mut dx_q = 0i64;
                    let mut dy_q = 0i64;
                    if has_coords {
                        if let Some((mm, llx, lly, w, h, ocode, cx, cy)) = macro_geom.get(&inst_s) {
                            if let Some((u, v)) = lef_pin_centers.get(mm).and_then(|m| m.get(&pin_s)) {
                                let (wx, wy) = transform_local_point_code(*u, *v, *w, *h, *ocode, *llx, *lly);
                                dx_q = quantize_delta(wx - *cx, span_x);
                                dy_q = quantize_delta(wy - *cy, span_y);
                                if dx_q != 0 || dy_q != 0 {
                                    has_any_pin_offset = true;
                                }
                            }
                        }
                    }
                    connected_insts.insert(inst_s.clone());
                    entry.1.push((inst_s, pin_s, dr, dx_q, dy_q));
                    total_pin_conns += 1;
                    if pdir == PD_OUTPUT {
                        *net_drivers.entry(nname.clone()).or_insert(0) += 1;
                    } else if pdir == PD_INOUT {
                        *net_drivers.entry(nname.clone()).or_insert(0) += 1;
                        *net_loads.entry(nname.clone()).or_insert(0) += 1;
                    } else {
                        *net_loads.entry(nname.clone()).or_insert(0) += 1;
                    }
                }
            }

            // Include top-level ports in net driver/load counts
            let mut sorted_ports: Vec<(String, u8, String, f64, f64)> = port_dir_map
                .iter()
                .map(|(pname, &pdir)| {
                    let nname = port_net_map.get(pname).cloned().unwrap_or_else(|| pname.clone());
                    let (px, py) = port_coords.get(pname).copied().unwrap_or((0.0, 0.0));
                    net_map.entry(nname.clone()).or_insert_with(|| (0u8, Vec::new()));
                    if pdir == PD_INPUT {
                        *net_drivers.entry(nname.clone()).or_insert(0) += 1;
                    } else if pdir == PD_OUTPUT {
                        *net_loads.entry(nname.clone()).or_insert(0) += 1;
                    } else {
                        *net_drivers.entry(nname.clone()).or_insert(0) += 1;
                        *net_loads.entry(nname.clone()).or_insert(0) += 1;
                    }
                    (pname.clone(), pdir, nname, round3(px), round3(py))
                })
                .collect();
            sorted_ports.sort_by(|a, b| a.0.cmp(&b.0));

            // 6. Sort nets canonically & cut deterministic CDC chunks
            let mut sorted_nets: Vec<(String, u8, Vec<(String, String, u8, i64, i64)>)> =
                net_map.into_iter().map(|(nm, (fl, cs))| (nm, fl, cs)).collect();
            sorted_nets.sort_by(|a, b| a.0.cmp(&b.0));

            // Summary statistics
            let mut fanout_rank: Vec<(usize, usize, String)> = Vec::new();
            let mut floating_net_count = 0usize;
            for (nm, _, _) in &sorted_nets {
                if nm.starts_with("__CONST_") {
                    continue;
                }
                let dr = net_drivers.get(nm).copied().unwrap_or(0);
                let fo = net_loads.get(nm).copied().unwrap_or(0);
                if dr == 0 || fo == 0 {
                    floating_net_count += 1;
                }
                if fo > 0 {
                    fanout_rank.push((fo, dr, nm.clone()));
                }
            }
            fanout_rank.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| b.2.cmp(&a.2)));
            fanout_rank.truncate(15);
            let high_fanout_nets: Vec<(String, usize, usize)> =
                fanout_rank.into_iter().map(|(fo, dr, nm)| (nm, fo, dr)).collect();

            let mut lk_counts: FxHashMap<&'static str, usize> = FxHashMap::default();
            let mut hier_counts: FxHashMap<String, usize> = FxHashMap::default();
            let mut master_counts: FxHashMap<String, usize> = FxHashMap::default();
            let mut orphan_rows: Vec<(String, String, u8, f64, f64)> = Vec::new();
            for (iname, (master, lk, cx, cy)) in &inst_meta {
                *lk_counts.entry(logic_kind_name(*lk)).or_insert(0) += 1;
                let hier = match iname.rfind('/') {
                    Some(idx) => iname[..idx].to_string(),
                    None => String::new(),
                };
                *hier_counts.entry(hier).or_insert(0) += 1;
                *master_counts.entry(master.clone()).or_insert(0) += 1;
                if !connected_insts.contains(iname) {
                    orphan_rows.push((iname.clone(), master.clone(), *lk, round3(*cx), round3(*cy)));
                }
            }
            orphan_rows.sort_by(|a, b| a.0.cmp(&b.0));

            let mut logic_kind_counts: Vec<(String, usize)> =
                lk_counts.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
            logic_kind_counts.sort_by(|a, b| a.0.cmp(&b.0));

            let mut top_hierarchies: Vec<(String, usize)> = hier_counts.into_iter().collect();
            top_hierarchies.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            top_hierarchies.truncate(20);

            let mut top_masters: Vec<(String, usize)> = master_counts.into_iter().collect();
            top_masters.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            top_masters.truncate(20);

            let inst_cnt = inst_meta.len();
            let port_cnt = sorted_ports.len();
            Ok(ParsedDefNetlist {
                top_module,
                die_bbox,
                has_coords,
                has_any_pin_offset,
                instance_count: inst_cnt,
                port_count: port_cnt,
                pin_connection_count: total_pin_conns,
                logic_kind_counts,
                top_hierarchies,
                top_masters,
                high_fanout_nets,
                floating_net_count,
                ports_meta: sorted_ports,
                inst_meta,
                sorted_nets,
                orphan_rows,
            })
        })
        .map_err(PyValueError::new_err)
}

/// High-throughput parallel Rust DEF -> `DAFPNETL` v2 CDC/CAS pack extractor.
/// Uses `memmap2` + Rayon on `comp_ranges`/`pin_ranges`/`net_ranges` (zero re-indexing!)
/// and streaming `.gz` fallback. Properly handles DEF 5.8 `TRACKS`/`GCELLGRID` without waiting for `END`.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    comp_ranges,
    pin_ranges,
    net_ranges,
    lef_sizes,
    lef_is_block,
    lef_pin_dirs,
    lef_pin_centers,
    lef_cell_kinds,
    lib_logic_kinds,
    lib_pin_meta,
    scene_macros,
    scene_ports,
    top_module_in,
    dbu_in,
    die_bbox_in,
    include_clock_nets,
    max_net_pins,
    num_threads
))]
pub fn build_def_netlist_pack_rs<'py>(
    py: Python<'py>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    pin_ranges: Vec<(usize, usize)>,
    net_ranges: Vec<(usize, usize)>,
    lef_sizes: HashMap<String, (f64, f64)>,
    lef_is_block: Vec<String>,
    lef_pin_dirs: HashMap<String, HashMap<String, u8>>,
    lef_pin_centers: HashMap<String, HashMap<String, (f64, f64)>>,
    lef_cell_kinds: HashMap<String, u8>,
    lib_logic_kinds: HashMap<String, u8>,
    lib_pin_meta: HashMap<String, HashMap<String, (u8, u8)>>,
    scene_macros: Vec<(String, String, f64, f64, f64, f64, u8)>,
    scene_ports: Vec<(String, u8, f64, f64)>,
    top_module_in: String,
    dbu_in: f64,
    die_bbox_in: Option<(f64, f64, f64, f64)>,
    include_clock_nets: bool,
    max_net_pins: usize,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let parsed = parse_def_netlist_to_parsed_pub(
        py,
        def_path,
        comp_ranges,
        pin_ranges,
        net_ranges,
        lef_sizes,
        lef_is_block,
        lef_pin_dirs,
        lef_pin_centers,
        lef_cell_kinds,
        lib_logic_kinds,
        lib_pin_meta,
        scene_macros,
        scene_ports,
        top_module_in,
        dbu_in,
        die_bbox_in,
        include_clock_nets,
        max_net_pins,
        num_threads,
    )?;

    let cdc_parts = py
        .allow_threads(|| -> Result<Vec<(String, usize, Vec<u8>, String, usize, usize, String, String)>, String> {
            let bbox = parsed.die_bbox.unwrap_or((0.0, 0.0, 1.0, 1.0));
            let mut chunk_ranges: Vec<(usize, usize)> = Vec::new();
            let mut cur_start = 0usize;
            let mut cur_est = 0usize;
            for (idx, (nm, _, conns)) in parsed.sorted_nets.iter().enumerate() {
                let est = 28 + nm.len() + conns.len() * 28;
                if idx > cur_start
                    && (cur_est + est > CDC_MAX_CHUNK_RAW_BYTES
                        || should_cut_cdc_key(
                            nm.as_bytes(),
                            cur_est,
                            CDC_MIN_CHUNK_RAW_BYTES,
                            CDC_TARGET_CHUNK_RAW_BYTES,
                            CDC_MAX_CHUNK_RAW_BYTES,
                        ))
                {
                    chunk_ranges.push((cur_start, idx));
                    cur_start = idx;
                    cur_est = 0;
                }
                cur_est += est;
            }
            if cur_start < parsed.sorted_nets.len() {
                chunk_ranges.push((cur_start, parsed.sorted_nets.len()));
            }
            let pool = build_pool(num_threads.max(1).min(32))?;
            pool.install(|| -> Result<Vec<_>, String> {
                chunk_ranges
                    .par_iter()
                    .enumerate()
                    .map(|(cidx, &(s, e))| {
                        let sub = &parsed.sorted_nets[s..e];
                        let (_, raw_len, framed, sha) = encode_nlc2_chunk(
                            sub,
                            &parsed.inst_meta,
                            parsed.has_coords,
                            parsed.has_any_pin_offset,
                            bbox,
                        )?;
                        Ok((
                            "cdc_chunk".to_string(),
                            cidx,
                            framed,
                            sha,
                            raw_len,
                            e - s,
                            sub[0].0.clone(),
                            sub[sub.len() - 1].0.clone(),
                        ))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    out.set_item("top_module", parsed.top_module)?;
    out.set_item("die_bbox_um", parsed.die_bbox)?;
    out.set_item("has_coords", parsed.has_coords)?;
    out.set_item("instance_count", parsed.instance_count)?;
    out.set_item("net_count", parsed.sorted_nets.len())?;
    out.set_item("port_count", parsed.port_count)?;
    out.set_item("pin_connection_count", parsed.pin_connection_count)?;
    out.set_item("logic_kind_counts", parsed.logic_kind_counts)?;
    out.set_item("top_hierarchies", parsed.top_hierarchies)?;
    out.set_item("top_masters", parsed.top_masters)?;
    out.set_item("high_fanout_nets", parsed.high_fanout_nets)?;
    out.set_item("floating_net_count", parsed.floating_net_count)?;
    out.set_item("ports_meta", parsed.ports_meta)?;
    let py_parts = PyList::empty(py);
    for (kind, cidx, framed, sha, raw_len, ncnt, fnm, lnm) in cdc_parts {
        py_parts.append((kind, cidx, PyBytes::new(py, &framed).unbind(), sha, raw_len, ncnt, fnm, lnm))?;
    }
    out.set_item("cdc_parts", py_parts)?;
    out.set_item("orphan_rows", parsed.orphan_rows)?;
    Ok(out.unbind())
}

/// Parallel Rust `NLC2` CDC chunk encoder callable from Python `build_netlist_pack()` (for Verilog & general netlists).
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    sorted_nets,
    inst_meta_in,
    has_coords,
    has_pin_offsets,
    die_bbox,
    num_threads
))]
pub fn encode_netlist_cdc_chunks_rs<'py>(
    py: Python<'py>,
    sorted_nets: Vec<(String, u8, Vec<(String, String, u8, i64, i64)>)>,
    inst_meta_in: HashMap<String, (String, u8, f64, f64)>,
    has_coords: bool,
    has_pin_offsets: bool,
    die_bbox: (f64, f64, f64, f64),
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let parts = py
        .allow_threads(|| -> Result<Vec<(usize, Vec<u8>, String, usize, usize, String, String)>, String> {
            let mut inst_meta: FxHashMap<String, (String, u8, f64, f64)> = FxHashMap::default();
            inst_meta.reserve(inst_meta_in.len());
            for (k, v) in inst_meta_in {
                inst_meta.insert(k, v);
            }
            let mut chunk_ranges: Vec<(usize, usize)> = Vec::new();
            let mut cur_start = 0usize;
            let mut cur_est = 0usize;
            for (idx, (nm, _, conns)) in sorted_nets.iter().enumerate() {
                let est = 28 + nm.len() + conns.len() * 28;
                if idx > cur_start
                    && (cur_est + est > CDC_MAX_CHUNK_RAW_BYTES
                        || should_cut_cdc_key(
                            nm.as_bytes(),
                            cur_est,
                            CDC_MIN_CHUNK_RAW_BYTES,
                            CDC_TARGET_CHUNK_RAW_BYTES,
                            CDC_MAX_CHUNK_RAW_BYTES,
                        ))
                {
                    chunk_ranges.push((cur_start, idx));
                    cur_start = idx;
                    cur_est = 0;
                }
                cur_est += est;
            }
            if cur_start < sorted_nets.len() {
                chunk_ranges.push((cur_start, sorted_nets.len()));
            }
            let pool = build_pool(num_threads.max(1).min(32))?;
            pool.install(|| {
                chunk_ranges
                    .par_iter()
                    .enumerate()
                    .map(|(cidx, &(s, e))| {
                        let sub = &sorted_nets[s..e];
                        let (_, raw_len, framed, sha) = encode_nlc2_chunk(
                            sub,
                            &inst_meta,
                            has_coords,
                            has_pin_offsets,
                            die_bbox,
                        )?;
                        Ok((
                            cidx,
                            framed,
                            sha,
                            raw_len,
                            e - s,
                            sub[0].0.clone(),
                            sub[sub.len() - 1].0.clone(),
                        ))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (cidx, framed, sha, raw_len, ncnt, fnm, lnm) in parts {
        out.append((cidx, PyBytes::new(py, &framed).unbind(), sha, raw_len, ncnt, fnm, lnm))?;
    }
    Ok(out.unbind())
}

// ── Fast Rust Gate-Level Verilog Comment Stripper + Statement Splitter ───────

fn strip_verilog_comments(raw: &[u8]) -> Vec<u8> {
    let n = raw.len();
    let mut out = Vec::with_capacity(n);
    let mut i = 0usize;
    let mut in_str = false;
    while i < n {
        let ch = raw[i];
        if in_str {
            out.push(ch);
            if ch == b'\\' && i + 1 < n {
                out.push(raw[i + 1]);
                i += 2;
                continue;
            }
            if ch == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if ch == b'"' {
            in_str = true;
            out.push(ch);
            i += 1;
        } else if ch == b'/' && i + 1 < n && raw[i + 1] == b'/' {
            i += 2;
            while i < n && raw[i] != b'\n' {
                i += 1;
            }
        } else if ch == b'/' && i + 1 < n && raw[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(raw[i] == b'*' && raw[i + 1] == b'/') {
                if raw[i] == b'\n' {
                    out.push(b'\n');
                }
                i += 1;
            }
            i = (i + 2).min(n);
            out.push(b' ');
        } else {
            out.push(ch);
            i += 1;
        }
    }
    out
}

fn split_verilog_top_level(s: &str, sep: u8) -> Vec<String> {
    let bytes = s.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut depth_p = 0i32;
    let mut depth_b = 0i32;
    let mut depth_c = 0i32;
    let mut in_esc = false;
    let mut in_str = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        if in_str {
            if ch == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if ch == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if in_esc {
            if ch.is_ascii_whitespace() {
                in_esc = false;
            }
            i += 1;
            continue;
        }
        match ch {
            b'"' => in_str = true,
            b'\\' => in_esc = true,
            b'(' => depth_p += 1,
            b')' => depth_p = (depth_p - 1).max(0),
            b'[' => depth_b += 1,
            b']' => depth_b = (depth_b - 1).max(0),
            b'{' => depth_c += 1,
            b'}' => depth_c = (depth_c - 1).max(0),
            c if c == sep && depth_p == 0 && depth_b == 0 && depth_c == 0 => {
                let t = s[start..i].trim();
                if !t.is_empty() {
                    parts.push(t.to_string());
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail = s[start..].trim();
    if !tail.is_empty() {
        parts.push(tail.to_string());
    }
    parts
}

/// Fast Rust pre-tokenizer for gate-level Verilog files: strips comments, extracts
/// `(module_name, port_header, body_statements)` tuples in parallel across files/modules.
#[pyfunction]
#[pyo3(signature = (paths, num_threads))]
pub fn prescan_verilog_files_rs<'py>(
    py: Python<'py>,
    paths: Vec<String>,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    type RawModTuple = (String, String, Vec<String>);
    let mods: Vec<RawModTuple> = py
        .allow_threads(|| -> Result<Vec<RawModTuple>, String> {
            let pool = build_pool(num_threads.max(1).min(16))?;
            let per_file: Result<Vec<Vec<RawModTuple>>, String> = pool.install(|| {
                paths
                    .par_iter()
                    .map(|p_str| -> Result<Vec<RawModTuple>, String> {
                        let raw = read_file_bytes_maybe_gz(Path::new(p_str))?;
                        let clean_b = strip_verilog_comments(&raw);
                        let text = String::from_utf8_lossy(&clean_b);
                        let bytes = text.as_bytes();
                        let n = bytes.len();
                        let mut out = Vec::new();
                        let mut pos = 0usize;
                        while let Some(rel) = memmem::find(&bytes[pos..n], b"module") {
                            let mstart = pos + rel;
                            let prev_ok = mstart == 0
                                || (!bytes[mstart - 1].is_ascii_alphanumeric()
                                    && bytes[mstart - 1] != b'_'
                                    && bytes[mstart - 1] != b'$'
                                    && bytes[mstart - 1] != b'\\');
                            let after_kw = mstart + 6;
                            let next_ok =
                                after_kw < n && bytes[after_kw].is_ascii_whitespace();
                            if !prev_ok || !next_ok {
                                pos = mstart + 6;
                                continue;
                            }
                            // Find matching `endmodule` (skipping escaped `\endmodule` and quoted strings)
                            let mut em_search = after_kw;
                            let mut body_end = n;
                            let mut after_em = n;
                            while let Some(erel) = memmem::find(&bytes[em_search..n], b"endmodule") {
                                let ep = em_search + erel;
                                let p_ok = ep == 0
                                    || (!bytes[ep - 1].is_ascii_alphanumeric()
                                        && bytes[ep - 1] != b'_'
                                        && bytes[ep - 1] != b'$'
                                        && bytes[ep - 1] != b'\\');
                                let a_ok = ep + 9 >= n
                                    || (!bytes[ep + 9].is_ascii_alphanumeric()
                                        && bytes[ep + 9] != b'_'
                                        && bytes[ep + 9] != b'$');
                                if p_ok && a_ok {
                                    // Verify `ep` is not inside a string literal
                                    let mut in_str = false;
                                    let mut q = after_kw;
                                    while q < ep {
                                        if bytes[q] == b'\\' && in_str {
                                            q += 2;
                                            continue;
                                        }
                                        if bytes[q] == b'"' {
                                            in_str = !in_str;
                                        }
                                        q += 1;
                                    }
                                    if !in_str {
                                        body_end = ep;
                                        after_em = ep + 9;
                                        break;
                                    }
                                }
                                em_search = ep + 9;
                            }
                            // Parse header: module <name> [#(params...)] [(ports...)] ;
                            let mut p = after_kw;
                            while p < body_end && bytes[p].is_ascii_whitespace() {
                                p += 1;
                            }
                            let name_start = p;
                            if p < body_end && bytes[p] == b'\\' {
                                while p < body_end && !bytes[p].is_ascii_whitespace() {
                                    p += 1;
                                }
                            } else {
                                while p < body_end
                                    && (bytes[p].is_ascii_alphanumeric()
                                        || bytes[p] == b'_'
                                        || bytes[p] == b'$')
                                {
                                    p += 1;
                                }
                            }
                            let mod_name = text[name_start..p]
                                .trim()
                                .trim_start_matches('\\')
                                .to_string();
                            // Helper to skip balanced `(...)` respecting string literals
                            let skip_balanced_parens = |start_lp: usize, limit: usize| -> Option<usize> {
                                let mut depth = 0usize;
                                let mut in_str = false;
                                let mut k = start_lp;
                                while k < limit {
                                    if in_str {
                                        if bytes[k] == b'\\' {
                                            k += 2;
                                            continue;
                                        }
                                        if bytes[k] == b'"' {
                                            in_str = false;
                                        }
                                    } else {
                                        match bytes[k] {
                                            b'"' => in_str = true,
                                            b'(' => depth += 1,
                                            b')' => {
                                                depth -= 1;
                                                if depth == 0 {
                                                    return Some(k);
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                    k += 1;
                                }
                                None
                            };
                            while p < body_end && bytes[p].is_ascii_whitespace() {
                                p += 1;
                            }
                            // Skip optional ANSI parameter list `#(...)`
                            if p < body_end && bytes[p] == b'#' {
                                p += 1;
                                while p < body_end && bytes[p].is_ascii_whitespace() {
                                    p += 1;
                                }
                                if p < body_end && bytes[p] == b'(' {
                                    if let Some(rp) = skip_balanced_parens(p, body_end) {
                                        p = rp + 1;
                                    }
                                }
                            }
                            while p < body_end && bytes[p].is_ascii_whitespace() {
                                p += 1;
                            }
                            // Capture optional port list `(...)`
                            let mut port_hdr = String::new();
                            if p < body_end && bytes[p] == b'(' {
                                if let Some(rp) = skip_balanced_parens(p, body_end) {
                                    port_hdr = text[p + 1..rp].to_string();
                                    p = rp + 1;
                                }
                            }
                            // Find terminating `;` outside strings
                            let mut semi_pos_opt: Option<usize> = None;
                            let mut in_str = false;
                            let mut k = p;
                            while k < body_end {
                                if in_str {
                                    if bytes[k] == b'\\' {
                                        k += 2;
                                        continue;
                                    }
                                    if bytes[k] == b'"' {
                                        in_str = false;
                                    }
                                } else if bytes[k] == b'"' {
                                    in_str = true;
                                } else if bytes[k] == b';' {
                                    semi_pos_opt = Some(k);
                                    break;
                                }
                                k += 1;
                            }
                            let Some(semi_pos) = semi_pos_opt else {
                                pos = after_em;
                                continue;
                            };
                            let body_str = &text[semi_pos + 1..body_end];
                            let stmts = split_verilog_top_level(body_str, b';');
                            if !mod_name.is_empty() {
                                out.push((mod_name, port_hdr, stmts));
                            }
                            pos = after_em;
                        }
                        Ok(out)
                    })
                    .collect()
            });
            Ok(per_file?.into_iter().flatten().collect())
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (mname, phdr, stmts) in mods {
        out.append((mname, phdr, stmts))?;
    }
    Ok(out.unbind())
}
