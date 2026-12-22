//! High-throughput Rust Gate-Level Verilog Parser and Hierarchical Elaborator.
//!
//! Full 100%-parity Rust replacement for `common/circuit/verilog_parser.py` (comment stripping,
//! ANSI/non-ANSI module/port headers, vector expansion, `assign`/`supply0`/`supply1`, named
//! instantiations with concatenations & constants, `CellMetaLibrary` override + heuristic
//! resolution, integer Union-Find canonical net aliasing, and hierarchical elaboration).

use memchr::memmem;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::util::{build_pool, maybe_gunzip_bytes};

// ---------------------------------------------------------------------------
// CellMeta inference heuristics (exact parity with common/circuit/cell_meta.py)
// ---------------------------------------------------------------------------

#[inline]
fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn contains_token_prefixed(u: &[u8], pat: &[u8]) -> bool {
    // Matches `(?:^|_){pat}`
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&u[pos..], pat) {
        let idx = pos + rel;
        if idx == 0 || u[idx - 1] == b'_' {
            return true;
        }
        pos = idx + 1;
    }
    false
}

#[inline]
fn contains_ck_prefixed(u: &[u8], stem: &[u8]) -> bool {
    // Matches `(?:^|_)C?K?{stem}`
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&u[pos..], stem) {
        let idx = pos + rel;
        // Direct `(?:^|_){stem}`
        if idx == 0 || u[idx - 1] == b'_' {
            return true;
        }
        // `(?:^|_)C{stem}` or `(?:^|_)K{stem}`
        if (u[idx - 1] == b'C' || u[idx - 1] == b'K')
            && (idx == 1 || u[idx - 2] == b'_')
        {
            return true;
        }
        // `(?:^|_)CK{stem}`
        if idx >= 2
            && u[idx - 2] == b'C'
            && u[idx - 1] == b'K'
            && (idx == 2 || u[idx - 3] == b'_')
        {
            return true;
        }
        pos = idx + 1;
    }
    false
}

#[inline]
fn contains_prefixed_digit234(u: &[u8], prefix: &[u8]) -> bool {
    // Matches `(?:^|_){prefix}[234]`
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&u[pos..], prefix) {
        let idx = pos + rel;
        let end = idx + prefix.len();
        if (idx == 0 || u[idx - 1] == b'_')
            && end < u.len()
            && matches!(u[end], b'2' | b'3' | b'4')
        {
            return true;
        }
        pos = idx + 1;
    }
    false
}

pub(crate) fn infer_logic_kind_from_master(master: &str) -> &'static str {
    let up = master.to_ascii_uppercase();
    let u = up.as_bytes();

    // 1. TIE_HI: (?:^|_)TIEH|TIE1|TIEHI|LOGIC1
    if contains_token_prefixed(u, b"TIEH")
        || memmem::find(u, b"TIE1").is_some()
        || memmem::find(u, b"TIEHI").is_some()
        || memmem::find(u, b"LOGIC1").is_some()
    {
        return "TIE_HI";
    }
    // 2. TIE_LO: (?:^|_)TIEL|TIE0|TIELO|LOGIC0
    if contains_token_prefixed(u, b"TIEL")
        || memmem::find(u, b"TIE0").is_some()
        || memmem::find(u, b"TIELO").is_some()
        || memmem::find(u, b"LOGIC0").is_some()
    {
        return "TIE_LO";
    }
    // 3. ICG: ICG|CKLNQ|CKLHQ|CLKGAT|CGLP|PREICG|LATCG|CG_CELL
    if memmem::find(u, b"ICG").is_some()
        || memmem::find(u, b"CKLNQ").is_some()
        || memmem::find(u, b"CKLHQ").is_some()
        || memmem::find(u, b"CLKGAT").is_some()
        || memmem::find(u, b"CGLP").is_some()
        || memmem::find(u, b"PREICG").is_some()
        || memmem::find(u, b"LATCG").is_some()
        || memmem::find(u, b"CG_CELL").is_some()
    {
        return "ICG";
    }
    // 4. FF: (?:^|_)S?DFF|DFF|FLOP|FD[A-Z0-9]*_|^FD[NPRS]|MSFF|SYNCFF
    if memmem::find(u, b"DFF").is_some()
        || memmem::find(u, b"FLOP").is_some()
        || memmem::find(u, b"MSFF").is_some()
        || memmem::find(u, b"SYNCFF").is_some()
        || (u.len() >= 3 && &u[..2] == b"FD" && matches!(u[2], b'N' | b'P' | b'R' | b'S'))
        || {
            // FD[A-Z0-9]*_
            let mut found = false;
            let mut pos = 0usize;
            while let Some(rel) = memmem::find(&u[pos..], b"FD") {
                let mut k = pos + rel + 2;
                while k < u.len() && u[k].is_ascii_alphanumeric() {
                    k += 1;
                }
                if k < u.len() && u[k] == b'_' {
                    found = true;
                    break;
                }
                pos = pos + rel + 1;
            }
            found
        }
    {
        return "FF";
    }
    // 5. LATCH: LATCH|DLH|DLL|LDN|LDP|TLAT
    if memmem::find(u, b"LATCH").is_some()
        || memmem::find(u, b"DLH").is_some()
        || memmem::find(u, b"DLL").is_some()
        || memmem::find(u, b"LDN").is_some()
        || memmem::find(u, b"LDP").is_some()
        || memmem::find(u, b"TLAT").is_some()
    {
        return "LATCH";
    }
    // 6. MACRO: SRAM|ROM|RF_|REGFILE|PLL|DLL_|PHY|ADC|DAC|MEM_|MACRO|PAD|IO_
    if memmem::find(u, b"SRAM").is_some()
        || memmem::find(u, b"ROM").is_some()
        || memmem::find(u, b"RF_").is_some()
        || memmem::find(u, b"REGFILE").is_some()
        || memmem::find(u, b"PLL").is_some()
        || memmem::find(u, b"DLL_").is_some()
        || memmem::find(u, b"PHY").is_some()
        || memmem::find(u, b"ADC").is_some()
        || memmem::find(u, b"DAC").is_some()
        || memmem::find(u, b"MEM_").is_some()
        || memmem::find(u, b"MACRO").is_some()
        || memmem::find(u, b"PAD").is_some()
        || memmem::find(u, b"IO_").is_some()
    {
        return "MACRO";
    }
    // 7. MUX: MUX|MX[248]|MXI[248]|CKMUX
    if memmem::find(u, b"MUX").is_some()
        || {
            let mut found = false;
            let mut pos = 0usize;
            while let Some(rel) = memmem::find(&u[pos..], b"MX") {
                let idx = pos + rel + 2;
                if idx < u.len() && matches!(u[idx], b'2' | b'4' | b'8') {
                    found = true;
                    break;
                }
                if idx + 1 < u.len()
                    && u[idx] == b'I'
                    && matches!(u[idx + 1], b'2' | b'4' | b'8')
                {
                    found = true;
                    break;
                }
                pos = pos + rel + 1;
            }
            found
        }
    {
        return "MUX";
    }
    // 8. INV: (?:^|_)C?K?INV|INVD|CKND|INVX|^IV
    if contains_ck_prefixed(u, b"INV")
        || memmem::find(u, b"INVD").is_some()
        || memmem::find(u, b"CKND").is_some()
        || memmem::find(u, b"INVX").is_some()
        || u.starts_with(b"IV")
    {
        return "INV";
    }
    // 9. BUF: (?:^|_)C?K?BUF|BUFD|BUFX|CKBD|DEL[0-9]|DLY
    if contains_ck_prefixed(u, b"BUF")
        || memmem::find(u, b"BUFD").is_some()
        || memmem::find(u, b"BUFX").is_some()
        || memmem::find(u, b"CKBD").is_some()
        || memmem::find(u, b"DLY").is_some()
        || {
            let mut found = false;
            let mut pos = 0usize;
            while let Some(rel) = memmem::find(&u[pos..], b"DEL") {
                let idx = pos + rel + 3;
                if idx < u.len() && u[idx].is_ascii_digit() {
                    found = true;
                    break;
                }
                pos = pos + rel + 1;
            }
            found
        }
    {
        return "BUF";
    }
    // 10. XNOR: (?:^|_)C?K?XNOR|(?:^|_)XNR[234]
    if contains_ck_prefixed(u, b"XNOR") || contains_prefixed_digit234(u, b"XNR") {
        return "XNOR";
    }
    // 11. XOR: (?:^|_)C?K?XOR|(?:^|_)XR[234]
    if contains_ck_prefixed(u, b"XOR") || contains_prefixed_digit234(u, b"XR") {
        return "XOR";
    }
    // 12. NAND: (?:^|_)C?K?NAND|(?:^|_)ND[234]
    if contains_ck_prefixed(u, b"NAND") || contains_prefixed_digit234(u, b"ND") {
        return "NAND";
    }
    // 13. NOR: (?:^|_)C?K?NOR|(?:^|_)NR[234]
    if contains_ck_prefixed(u, b"NOR") || contains_prefixed_digit234(u, b"NR") {
        return "NOR";
    }
    // 14. AND: (?:^|_)C?K?AND|(?:^|_)AN[234]
    if contains_ck_prefixed(u, b"AND") || contains_prefixed_digit234(u, b"AN") {
        return "AND";
    }
    // 15. OR: (?:^|_)C?K?OR[234]|(?:^|_)OR[234]X|(?:^|_)OR\b
    if {
        let mut found = false;
        let mut pos = 0usize;
        while let Some(rel) = memmem::find(&u[pos..], b"OR") {
            let idx = pos + rel;
            let after = idx + 2;
            let ck_ok = (idx == 0 || u[idx - 1] == b'_')
                || ((u[idx - 1] == b'C' || u[idx - 1] == b'K')
                    && (idx == 1 || u[idx - 2] == b'_'))
                || (idx >= 2
                    && u[idx - 2] == b'C'
                    && u[idx - 1] == b'K'
                    && (idx == 2 || u[idx - 3] == b'_'));
            if ck_ok && after < u.len() && matches!(u[after], b'2' | b'3' | b'4') {
                found = true;
                break;
            }
            if (idx == 0 || u[idx - 1] == b'_')
                && (after == u.len() || !is_ident_char(u[after]))
            {
                found = true;
                break;
            }
            pos = idx + 1;
        }
        found
    } {
        return "OR";
    }
    // 16. COMBO: AOI|OAI|AO[23]|OA[23]|FA|HA|ADD|MAJ
    if memmem::find(u, b"AOI").is_some()
        || memmem::find(u, b"OAI").is_some()
        || memmem::find(u, b"AO2").is_some()
        || memmem::find(u, b"AO3").is_some()
        || memmem::find(u, b"OA2").is_some()
        || memmem::find(u, b"OA3").is_some()
        || memmem::find(u, b"FA").is_some()
        || memmem::find(u, b"HA").is_some()
        || memmem::find(u, b"ADD").is_some()
        || memmem::find(u, b"MAJ").is_some()
    {
        return "COMBO";
    }
    "UNKNOWN"
}

#[inline]
pub(crate) fn is_clock_pin_name(base_up: &str) -> bool {
    // ^(?:CK|CP|CLK|CLKIN|GCK|GCLK_IN|CKN|CPN)\d*$
    for pfx in ["GCLK_IN", "CLKIN", "GCK", "CKN", "CPN", "CLK", "CK", "CP"] {
        if let Some(rest) = base_up.strip_prefix(pfx) {
            if rest.bytes().all(|b| b.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

#[inline]
pub(crate) fn is_output_pin_name(base_up: &str) -> bool {
    matches!(
        base_up,
        "Z" | "ZN"
            | "Y"
            | "YN"
            | "Q"
            | "QN"
            | "QB"
            | "Q_N"
            | "GCLK"
            | "ECK"
            | "QCLK"
            | "OUT"
            | "O"
            | "CO"
            | "COUT"
            | "S_OUT"
            | "SO"
            | "SUM"
            | "H"
            | "L"
            | "HI"
            | "LO"
            | "Y0"
            | "Y1"
    )
}

#[inline]
pub(crate) fn is_select_pin_name(base_up: &str) -> bool {
    matches!(base_up, "S" | "S0" | "S1" | "S2" | "SEL" | "SEL0" | "SEL1")
}

#[inline]
pub(crate) fn is_enable_pin_name(base_up: &str) -> bool {
    matches!(
        base_up,
        "E" | "EN" | "ENB" | "TE" | "SE" | "CE" | "CEN" | "G" | "GN" | "GATE"
    )
}

#[inline]
fn is_reset_pin_name(base_up: &str) -> bool {
    matches!(
        base_up,
        "R" | "RN" | "RST" | "RSTN" | "RSTB" | "CDN" | "CD" | "CLR" | "CLRN" | "RESET" | "RESETN"
    )
}

#[inline]
fn is_set_pin_name(base_up: &str) -> bool {
    matches!(
        base_up,
        "SDN" | "SD" | "SET" | "SETN" | "PRE" | "PREN" | "SN" | "PST"
    )
}

#[inline]
fn is_input_pin_name(base_up: &str) -> bool {
    matches!(
        base_up,
        "A" | "A0"
            | "A1"
            | "A2"
            | "A3"
            | "A4"
            | "B"
            | "B0"
            | "B1"
            | "B2"
            | "B3"
            | "C"
            | "C0"
            | "C1"
            | "D"
            | "D0"
            | "D1"
            | "DA"
            | "DB"
            | "DI"
            | "DIN"
            | "I"
            | "I0"
            | "I1"
            | "I2"
            | "I3"
            | "IN"
            | "IN0"
            | "IN1"
            | "SI"
            | "SCAN_IN"
            | "TI"
    )
}

pub(crate) fn infer_pin_meta(pin_name: &str, logic_kind: &str) -> (&'static str, &'static str) {
    let base = pin_name.split('[').next().unwrap_or("").trim();
    let u = base.to_ascii_uppercase();
    let us = u.as_str();
    if logic_kind == "TIE_HI" || logic_kind == "TIE_LO" {
        return ("OUTPUT", "TIE");
    }
    if logic_kind == "ICG" {
        if is_clock_pin_name(us) || matches!(us, "CP" | "CK" | "CLK") {
            return ("INPUT", "CLOCK");
        }
        if matches!(us, "Q" | "GCLK" | "ECK" | "Z" | "Y" | "QCLK" | "CLKOUT") {
            return ("OUTPUT", "DATA_OUT");
        }
        if is_enable_pin_name(us) || matches!(us, "E" | "EN" | "TE" | "SE") {
            return ("INPUT", "ENABLE");
        }
    }
    if logic_kind == "FF" || logic_kind == "LATCH" {
        if is_clock_pin_name(us) || (logic_kind == "LATCH" && matches!(us, "G" | "GN" | "EN")) {
            return ("INPUT", "CLOCK");
        }
        if is_reset_pin_name(us) {
            return ("INPUT", "RESET");
        }
        if is_set_pin_name(us) {
            return ("INPUT", "SET");
        }
        if matches!(us, "Q" | "QN" | "QB" | "Q_N" | "SO" | "S_OUT") {
            return ("OUTPUT", "DATA_OUT");
        }
        if matches!(us, "SE" | "TE" | "EN" | "CE") {
            return ("INPUT", "ENABLE");
        }
        if is_input_pin_name(us) || matches!(us, "D" | "SI" | "NEXT_STATE") {
            return ("INPUT", "DATA_IN");
        }
    }
    if logic_kind == "MUX" {
        if is_select_pin_name(us) {
            return ("INPUT", "SELECT");
        }
        if is_output_pin_name(us) {
            return ("OUTPUT", "DATA_OUT");
        }
        if is_input_pin_name(us) {
            return ("INPUT", "DATA_IN");
        }
    }
    if is_output_pin_name(us) {
        return ("OUTPUT", "DATA_OUT");
    }
    if is_clock_pin_name(us) {
        return ("INPUT", "CLOCK");
    }
    if is_reset_pin_name(us) {
        return ("INPUT", "RESET");
    }
    if is_set_pin_name(us) {
        return ("INPUT", "SET");
    }
    if is_select_pin_name(us) {
        return ("INPUT", "SELECT");
    }
    if is_enable_pin_name(us) {
        return ("INPUT", "ENABLE");
    }
    if is_input_pin_name(us) {
        return ("INPUT", "DATA_IN");
    }
    if us.contains("OUT") || us.contains("_Q") || us.contains("RDATA") || us.contains("DOUT") {
        return ("OUTPUT", "DATA_OUT");
    }
    if us.contains("CLK") || us.contains("CK") {
        return ("INPUT", "CLOCK");
    }
    if us.contains("RST") || us.contains("RESET") || us.contains("CLR") {
        return ("INPUT", "RESET");
    }
    if us.contains("IN")
        || us.contains("ADDR")
        || us.contains("WDATA")
        || us.contains("DIN")
        || us.contains("WE")
        || us.contains("ME")
        || us.contains("CS")
        || us.contains("CE")
    {
        return ("INPUT", "DATA_IN");
    }
    ("INPUT", "DATA_IN")
}

// ---------------------------------------------------------------------------
// Verilog lexical & structural parser (exact parity with verilog_parser.py)
// ---------------------------------------------------------------------------

#[inline]
fn normalize_identifier(raw: &str) -> String {
    let s = raw.trim();
    if let Some(stripped) = s.strip_prefix('\\') {
        stripped.trim_end().to_string()
    } else {
        s.to_string()
    }
}

fn strip_comments_verilog(text: &str) -> String {
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut out = Vec::with_capacity(n);
    let mut i = 0usize;
    while i < n {
        let c = bytes[i];
        if c == b'/' && i + 1 < n {
            let nxt = bytes[i + 1];
            if nxt == b'/' {
                match memchr::memchr(b'\n', &bytes[i + 2..]) {
                    Some(rel) => {
                        out.push(b'\n');
                        i = i + 2 + rel + 1;
                    }
                    None => break,
                }
                continue;
            }
            if nxt == b'*' {
                match memmem::find(&bytes[i + 2..], b"*/") {
                    Some(rel) => {
                        out.push(b' ');
                        i = i + 2 + rel + 2;
                    }
                    None => break,
                }
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    // SAFETY: We only drop ASCII `//...\n` or `/*...*/` and insert ASCII `\n`/` `, preserving UTF-8.
    unsafe { String::from_utf8_unchecked(out) }
}

fn split_top_level(text: &str, sep: u8) -> Vec<&str> {
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let mut depth_paren = 0i32;
    let mut depth_brace = 0i32;
    let mut depth_bracket = 0i32;
    let mut in_escape = false;
    let mut i = 0usize;
    while i < n {
        let b = bytes[i];
        if in_escape {
            if b.is_ascii_whitespace() {
                in_escape = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\\' => in_escape = true,
            b'(' => depth_paren += 1,
            b')' => depth_paren = (depth_paren - 1).max(0),
            b'{' => depth_brace += 1,
            b'}' => depth_brace = (depth_brace - 1).max(0),
            b'[' => depth_bracket += 1,
            b']' => depth_bracket = (depth_bracket - 1).max(0),
            c if c == sep && depth_paren == 0 && depth_brace == 0 && depth_bracket == 0 => {
                parts.push(text[start..i].trim());
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail = text[start..].trim();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn split_statements(body: &str) -> Vec<&str> {
    let bytes = body.as_bytes();
    let n = bytes.len();
    let mut stmts: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let mut in_escape = false;
    let mut i = 0usize;
    while i < n {
        let b = bytes[i];
        if in_escape {
            if b.is_ascii_whitespace() {
                in_escape = false;
            }
            i += 1;
            continue;
        }
        if b == b'\\' {
            in_escape = true;
        } else if b == b';' {
            let s = body[start..i].trim();
            if !s.is_empty() {
                stmts.push(s);
            }
            start = i + 1;
        }
        i += 1;
    }
    stmts
}

fn is_const_zero(s: &str) -> bool {
    if s == "0" {
        return true;
    }
    let b = s.as_bytes();
    let Some(q) = memchr::memchr(b'\'', b) else {
        return false;
    };
    if !b[..q].iter().all(|c| c.is_ascii_digit()) {
        return false;
    }
    if q + 2 >= b.len() {
        return false;
    }
    if !matches!(b[q + 1], b'b' | b'B' | b'h' | b'H' | b'd' | b'D') {
        return false;
    }
    b[q + 2..].iter().all(|&c| c == b'0')
}

fn is_const_one(s: &str) -> bool {
    if s == "1" {
        return true;
    }
    let b = s.as_bytes();
    let Some(q) = memchr::memchr(b'\'', b) else {
        return false;
    };
    if !b[..q].iter().all(|c| c.is_ascii_digit()) {
        return false;
    }
    if q + 2 >= b.len() {
        return false;
    }
    if !matches!(b[q + 1], b'b' | b'B' | b'h' | b'H' | b'd' | b'D') {
        return false;
    }
    let digs = &b[q + 2..];
    digs[digs.len() - 1] == b'1' && digs[..digs.len() - 1].iter().all(|&c| c == b'0')
}

fn parse_expr_signals(expr: &str, out: &mut Vec<String>) {
    let s = expr.trim();
    if s.is_empty() {
        return;
    }
    if s.starts_with('{') && s.ends_with('}') && s.len() >= 2 {
        for sub in split_top_level(&s[1..s.len() - 1], b',') {
            parse_expr_signals(sub, out);
        }
        return;
    }
    if is_const_zero(s) {
        out.push("__CONST_0__".to_string());
        return;
    }
    if is_const_one(s) {
        out.push("__CONST_1__".to_string());
        return;
    }
    out.push(normalize_identifier(s));
}

fn parse_leading_range(s: &str) -> Option<((i32, i32), &str)> {
    let bytes = s.as_bytes();
    if bytes.first().copied() != Some(b'[') {
        return None;
    }
    let mut i = 1usize;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let m0 = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == m0 {
        return None;
    }
    let msb: i32 = s[m0..i].parse().ok()?;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let l0 = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == l0 {
        return None;
    }
    let lsb: i32 = s[l0..i].parse().ok()?;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b']' {
        return None;
    }
    Some(((msb, lsb), s[i + 1..].trim()))
}

fn expand_vector_name(name: &str, range: Option<(i32, i32)>) -> Vec<String> {
    let Some((msb, lsb)) = range else {
        return vec![name.to_string()];
    };
    let count = (msb - lsb).unsigned_abs() as usize + 1;
    if count > 262_144 {
        return vec![name.to_string()];
    }
    let mut out = Vec::with_capacity(count);
    let step = if msb >= lsb { -1 } else { 1 };
    let mut cur = msb;
    for _ in 0..count {
        out.push(format!("{name}[{cur}]"));
        cur += step;
    }
    out
}

fn strip_leading_kw<'a>(s: &'a str, kws: &[&str]) -> Option<(&'a str, &'a str)> {
    let b = s.as_bytes();
    for &kw in kws {
        let kb = kw.as_bytes();
        if b.len() >= kb.len()
            && &b[..kb.len()] == kb
            && (b.len() == kb.len() || !is_ident_char(b[kb.len()]))
        {
            return Some((&s[..kb.len()], &s[kb.len()..]));
        }
    }
    None
}

struct RawInst {
    master: String,
    inst_name: String,
    connections: Vec<(String, String)>,
}

struct RawMod {
    name: String,
    // Ordered insertion map matching Python dict semantics
    ports_order: Vec<(String, &'static str)>,
    ports_idx: FxHashMap<String, usize>,
    port_vectors: FxHashMap<String, (i32, i32)>,
    assigns: Vec<(String, String)>,
    instances: Vec<RawInst>,
}

impl RawMod {
    fn new(name: String) -> Self {
        Self {
            name,
            ports_order: Vec::new(),
            ports_idx: FxHashMap::default(),
            port_vectors: FxHashMap::default(),
            assigns: Vec::new(),
            instances: Vec::new(),
        }
    }

    fn set_port(&mut self, pname: String, dir: &'static str) {
        if let Some(&idx) = self.ports_idx.get(&pname) {
            self.ports_order[idx].1 = dir;
        } else {
            let idx = self.ports_order.len();
            self.ports_idx.insert(pname.clone(), idx);
            self.ports_order.push((pname, dir));
        }
    }
}

fn dir_kw_to_upper(kw: &str) -> &'static str {
    match kw {
        "input" => "INPUT",
        "output" => "OUTPUT",
        "inout" => "INOUT",
        _ => "UNKNOWN",
    }
}

fn parse_port_header(m: &mut RawMod, header: &str) {
    if header.trim().is_empty() {
        return;
    }
    let mut cur_dir: Option<&'static str> = None;
    let mut cur_range: Option<(i32, i32)> = None;
    for tok in split_top_level(header, b',') {
        let s = tok.trim();
        if s.is_empty() {
            continue;
        }
        let pname = if let Some((kw, rest0)) = strip_leading_kw(s, &["input", "output", "inout"]) {
            cur_dir = Some(dir_kw_to_upper(kw));
            let mut rest = rest0.trim();
            if let Some((_, after_ty)) = strip_leading_kw(rest, &["wire", "reg", "logic"]) {
                rest = after_ty.trim();
            }
            if let Some((rng, after_rng)) = parse_leading_range(rest) {
                cur_range = Some(rng);
                rest = after_rng;
            } else {
                cur_range = None;
            }
            normalize_identifier(rest)
        } else {
            let mut rest = s;
            if let Some((rng, after_rng)) = parse_leading_range(rest) {
                cur_range = Some(rng);
                rest = after_rng;
            }
            normalize_identifier(rest)
        };
        if pname.is_empty() {
            continue;
        }
        if let Some(d) = cur_dir {
            if let Some(rng) = cur_range {
                m.port_vectors.insert(pname.clone(), rng);
                for bit in expand_vector_name(&pname, Some(rng)) {
                    m.set_port(bit, d);
                }
            } else {
                m.set_port(pname, d);
            }
        }
    }
}

fn parse_verilog_ident_token(s: &str, allow_brackets: bool) -> Option<(String, &str)> {
    let b = s.as_bytes();
    if b.is_empty() {
        return None;
    }
    if b[0] == b'\\' {
        let mut i = 1usize;
        while i < b.len() && !b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i <= 1 || i >= b.len() {
            return None;
        }
        let name = s[1..i].trim_end().to_string();
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        return Some((name, &s[i..]));
    }
    if !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return None;
    }
    let mut i = 1usize;
    while i < b.len()
        && (b[i].is_ascii_alphanumeric()
            || b[i] == b'_'
            || b[i] == b'$'
            || (allow_brackets && (b[i] == b'[' || b[i] == b']')))
    {
        i += 1;
    }
    let name = s[..i].to_string();
    Some((name, &s[i..]))
}

fn parse_named_conn(entry: &str) -> Option<(String, String)> {
    let s = entry.trim();
    let rest = s.strip_prefix('.')?.trim_start();
    let (pin, after_pin) = parse_verilog_ident_token(rest, true)?;
    let after_ws = after_pin.trim_start();
    if !after_ws.starts_with('(') || !after_ws.ends_with(')') {
        return None;
    }
    let expr = after_ws[1..after_ws.len() - 1].trim().to_string();
    Some((pin, expr))
}

fn parse_inst_stmt(stmt: &str) -> Option<RawInst> {
    let (master, mut rest) = parse_verilog_ident_token(stmt, false)?;
    // Must have at least one whitespace separator after master (unless master was escaped, which already consumed ws)
    if !stmt.starts_with('\\') {
        if rest.is_empty() || !rest.as_bytes()[0].is_ascii_whitespace() {
            return None;
        }
    }
    rest = rest.trim_start();
    // Optional `#(...)` parameter override
    if let Some(after_hash) = rest.strip_prefix('#') {
        let ah = after_hash.trim_start();
        if ah.starts_with('(') {
            let b = ah.as_bytes();
            let mut k = 1usize;
            while k < b.len() && b[k] != b')' {
                k += 1;
            }
            if k >= b.len() {
                return None;
            }
            rest = ah[k + 1..].trim_start();
        }
    }
    let (inst_name, after_inst) = parse_verilog_ident_token(rest, true)?;
    let conn_part = after_inst.trim();
    if !conn_part.starts_with('(') || !conn_part.ends_with(')') {
        return None;
    }
    let conn_blob = conn_part[1..conn_part.len() - 1].trim();
    let mut conns = Vec::new();
    if !conn_blob.is_empty() {
        for entry in split_top_level(conn_blob, b',') {
            if let Some(pair) = parse_named_conn(entry) {
                conns.push(pair);
            }
        }
    }
    Some(RawInst {
        master,
        inst_name,
        connections: conns,
    })
}

fn parse_module_statements(m: &mut RawMod, stmts: &[&str]) {
    let mut lhs_buf = Vec::new();
    let mut rhs_buf = Vec::new();
    for &stmt in stmts {
        if stmt.starts_with('`')
            || stmt.starts_with("parameter ")
            || stmt.starts_with("localparam ")
            || stmt.starts_with("defparam ")
            || stmt.starts_with("specparam ")
        {
            continue;
        }
        if let Some((kw, rest0)) = strip_leading_kw(
            stmt,
            &["input", "output", "inout", "wire", "tri", "supply0", "supply1"],
        ) {
            let mut rest = rest0.trim();
            if let Some((_, after_ty)) =
                strip_leading_kw(rest, &["wire", "reg", "logic", "signed", "unsigned"])
            {
                rest = after_ty.trim_start();
            }
            let mut rng: Option<(i32, i32)> = None;
            if let Some((r, after_rng)) = parse_leading_range(rest) {
                rng = Some(r);
                rest = after_rng;
            }
            for item in split_top_level(rest, b',') {
                let raw_nm = item.split('=').next().unwrap_or("");
                let nm = normalize_identifier(raw_nm);
                if nm.is_empty() {
                    continue;
                }
                match kw {
                    "input" | "output" | "inout" => {
                        let d = dir_kw_to_upper(kw);
                        if let Some(r) = rng {
                            m.port_vectors.insert(nm.clone(), r);
                            for bit in expand_vector_name(&nm, Some(r)) {
                                m.set_port(bit, d);
                            }
                        } else {
                            m.set_port(nm, d);
                        }
                    }
                    "supply0" => {
                        for bit in expand_vector_name(&nm, rng) {
                            m.assigns.push((bit, "__CONST_0__".to_string()));
                        }
                    }
                    "supply1" => {
                        for bit in expand_vector_name(&nm, rng) {
                            m.assigns.push((bit, "__CONST_1__".to_string()));
                        }
                    }
                    _ => {}
                }
            }
            continue;
        }

        if let Some((_, rest0)) = strip_leading_kw(stmt, &["assign"]) {
            if !rest0.is_empty() && rest0.as_bytes()[0].is_ascii_whitespace() {
                if let Some(eq_pos) = rest0.find('=') {
                    let lhs_s = rest0[..eq_pos].trim();
                    let rhs_s = rest0[eq_pos + 1..].trim();
                    if !lhs_s.is_empty() && !rhs_s.is_empty() {
                        lhs_buf.clear();
                        rhs_buf.clear();
                        parse_expr_signals(lhs_s, &mut lhs_buf);
                        parse_expr_signals(rhs_s, &mut rhs_buf);
                        for (l, r) in lhs_buf.iter().zip(rhs_buf.iter()) {
                            m.assigns.push((l.clone(), r.clone()));
                        }
                        continue;
                    }
                }
            }
        }

        if let Some(inst) = parse_inst_stmt(stmt) {
            m.instances.push(inst);
        }
    }
}

fn parse_verilog_modules_str(text: &str) -> Vec<RawMod> {
    let clean = strip_comments_verilog(text);
    let bytes = clean.as_bytes();
    let n = bytes.len();
    let mut out = Vec::new();
    let mut pos = 0usize;

    while pos < n {
        let Some(rel) = memmem::find(&bytes[pos..n], b"module") else {
            break;
        };
        let mstart = pos + rel;
        let prev_ok = mstart == 0 || !is_ident_char(bytes[mstart - 1]);
        let after_kw = mstart + 6;
        let next_ok = after_kw < n && bytes[after_kw].is_ascii_whitespace();
        if !prev_ok || !next_ok {
            pos = mstart + 6;
            continue;
        }
        let mut p = after_kw;
        while p < n && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        let Some((mod_name, rest_after_name)) = parse_verilog_ident_token(&clean[p..], false) else {
            pos = after_kw;
            continue;
        };
        let mut idx = n - rest_after_name.len();
        while idx < n && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        // Skip optional #(parameters)
        if idx < n && bytes[idx] == b'#' {
            if let Some(po_rel) = memchr::memchr(b'(', &bytes[idx..n]) {
                idx = idx + po_rel + 1;
                let mut depth = 1usize;
                while idx < n && depth > 0 {
                    if bytes[idx] == b'(' {
                        depth += 1;
                    } else if bytes[idx] == b')' {
                        depth -= 1;
                    }
                    idx += 1;
                }
                while idx < n && bytes[idx].is_ascii_whitespace() {
                    idx += 1;
                }
            }
        }
        // Optional port header (...)
        let mut header = "";
        if idx < n && bytes[idx] == b'(' {
            let start_h = idx + 1;
            idx += 1;
            let mut depth = 1usize;
            while idx < n && depth > 0 {
                if bytes[idx] == b'(' {
                    depth += 1;
                } else if bytes[idx] == b')' {
                    depth -= 1;
                }
                idx += 1;
            }
            header = &clean[start_h..idx.saturating_sub(1)];
        }
        let Some(semi_rel) = memchr::memchr(b';', &bytes[idx..n]) else {
            break;
        };
        let body_start = idx + semi_rel + 1;

        // Find matching `\bendmodule\b`
        let mut em_pos = body_start;
        let mut body_end_opt: Option<(usize, usize)> = None;
        while let Some(erel) = memmem::find(&bytes[em_pos..n], b"endmodule") {
            let ep = em_pos + erel;
            let p_ok = ep == 0 || !is_ident_char(bytes[ep - 1]);
            let a_ok = ep + 9 >= n || !is_ident_char(bytes[ep + 9]);
            if p_ok && a_ok {
                body_end_opt = Some((ep, ep + 9));
                break;
            }
            em_pos = ep + 9;
        }
        let Some((body_end, after_em)) = body_end_opt else {
            break;
        };

        let mut mod_obj = RawMod::new(mod_name);
        parse_port_header(&mut mod_obj, header);
        let stmts = split_statements(&clean[body_start..body_end]);
        parse_module_statements(&mut mod_obj, &stmts);
        out.push(mod_obj);
        pos = after_em;
    }
    out
}

// ---------------------------------------------------------------------------
// Fast integer Union-Find matching Python _UnionFind canonical tie-breaker
// ---------------------------------------------------------------------------

struct NetUnionFind {
    names: Vec<String>,
    slashes: Vec<u32>,
    char_lens: Vec<usize>,
    to_id: FxHashMap<String, u32>,
    parent: Vec<u32>,
}

impl NetUnionFind {
    fn new() -> Self {
        let mut uf = Self {
            names: Vec::with_capacity(1024),
            slashes: Vec::with_capacity(1024),
            char_lens: Vec::with_capacity(1024),
            to_id: FxHashMap::default(),
            parent: Vec::with_capacity(1024),
        };
        uf.intern("__CONST_0__");
        uf.intern("__CONST_1__");
        uf
    }

    fn intern(&mut self, s: &str) -> u32 {
        if let Some(&id) = self.to_id.get(s) {
            return id;
        }
        let id = self.names.len() as u32;
        let slashes = s.bytes().filter(|&b| b == b'/').count() as u32;
        let clen = if s.is_ascii() { s.len() } else { s.chars().count() };
        let owned = s.to_string();
        self.names.push(owned.clone());
        self.slashes.push(slashes);
        self.char_lens.push(clen);
        self.to_id.insert(owned, id);
        self.parent.push(id);
        id
    }

    fn find(&mut self, mut x: u32) -> u32 {
        let mut root = x;
        while self.parent[root as usize] != root {
            root = self.parent[root as usize];
        }
        while self.parent[x as usize] != root {
            let nxt = self.parent[x as usize];
            self.parent[x as usize] = root;
            x = nxt;
        }
        root
    }

    fn union(&mut self, a: u32, b: u32) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra == rb {
            return;
        }
        if ra <= 1 {
            self.parent[rb as usize] = ra;
        } else if rb <= 1 {
            self.parent[ra as usize] = rb;
        } else {
            let ia = ra as usize;
            let ib = rb as usize;
            let cmp = (self.slashes[ia], self.char_lens[ia], self.names[ia].as_str())
                .cmp(&(self.slashes[ib], self.char_lens[ib], self.names[ib].as_str()));
            if cmp != std::cmp::Ordering::Greater {
                self.parent[ib] = ra;
            } else {
                self.parent[ia] = rb;
            }
        }
    }
}

struct CellMetaOverride {
    logic_kind: String,
    pins: FxHashMap<String, (String, String)>,
}

struct CellResolver {
    overrides: FxHashMap<String, CellMetaOverride>,
    inferred_kind: FxHashMap<String, &'static str>,
}

impl CellResolver {
    fn new(raw_overrides: HashMap<String, (String, Vec<(String, String, String)>)>) -> Self {
        let mut overrides: FxHashMap<String, CellMetaOverride> = FxHashMap::default();
        overrides.reserve(raw_overrides.len());
        for (master, (lk, pins_vec)) in raw_overrides {
            let eff_lk = if lk == "UNKNOWN" {
                infer_logic_kind_from_master(&master).to_string()
            } else {
                lk
            };
            let mut pins = FxHashMap::default();
            for (pn, dir, role) in pins_vec {
                pins.insert(pn, (dir, role));
            }
            overrides.insert(master, CellMetaOverride { logic_kind: eff_lk, pins });
        }
        Self {
            overrides,
            inferred_kind: FxHashMap::default(),
        }
    }

    fn logic_kind(&mut self, master: &str) -> String {
        if let Some(ov) = self.overrides.get(master) {
            return ov.logic_kind.clone();
        }
        if let Some(&lk) = self.inferred_kind.get(master) {
            return lk.to_string();
        }
        let lk = infer_logic_kind_from_master(master);
        self.inferred_kind.insert(master.to_string(), lk);
        lk.to_string()
    }

    fn pin_meta(&mut self, master: &str, pin_name: &str, logic_kind: &str) -> (String, String) {
        if let Some(ov) = self.overrides.get(master) {
            let found = ov.pins.get(pin_name).or_else(|| {
                let base = pin_name.split('[').next().unwrap_or("");
                ov.pins.get(base)
            });
            if let Some((dir, role)) = found {
                if dir != "UNKNOWN" {
                    if role == "UNKNOWN" {
                        let (inf_d, inf_r) = infer_pin_meta(pin_name, logic_kind);
                        let eff_r = if inf_d == dir.as_str() {
                            inf_r
                        } else if dir == "OUTPUT" {
                            "DATA_OUT"
                        } else if dir == "INOUT" {
                            "INOUT"
                        } else {
                            "DATA_IN"
                        };
                        return (dir.clone(), eff_r.to_string());
                    }
                    return (dir.clone(), role.clone());
                }
            }
        }
        let (d, r) = infer_pin_meta(pin_name, logic_kind);
        (d.to_string(), r.to_string())
    }
}

struct ElabPinRec {
    pin_name: String,
    direction: String,
    role: String,
    net_id: u32,
}

struct ElabInstRec {
    inst_name: String,
    master: String,
    logic_kind: String,
    parent_hier: String,
    pins: Vec<ElabPinRec>,
}

struct ElabOutput {
    top_module: String,
    ports: Vec<(String, String, String)>,
    instances: Vec<(String, String, String, String, Vec<(String, String, String, String)>)>,
    net_constants: FxHashMap<String, i32>,
    hierarchy_counts: FxHashMap<String, usize>,
    logic_kind_counts: FxHashMap<String, usize>,
    cell_master_counts: FxHashMap<String, usize>,
}

fn qualify_sig(prefix: &str, sig: &str) -> String {
    if sig == "__CONST_0__" || sig == "__CONST_1__" || prefix.is_empty() {
        sig.to_string()
    } else {
        format!("{prefix}/{sig}")
    }
}

fn elaborate_modules_inner(
    raw_mods: Vec<RawMod>,
    explicit_top: Option<String>,
    cell_overrides: HashMap<String, (String, Vec<(String, String, String)>)>,
) -> Result<ElabOutput, String> {
    if raw_mods.is_empty() {
        return Err("No Verilog modules found in input.".to_string());
    }
    // Preserve Python dict insertion order (later duplicate overrides earlier value at original slot)
    let mut mod_order: Vec<String> = Vec::with_capacity(raw_mods.len());
    let mut modules: FxHashMap<String, RawMod> = FxHashMap::default();
    for m in raw_mods {
        if !modules.contains_key(&m.name) {
            mod_order.push(m.name.clone());
        }
        modules.insert(m.name.clone(), m);
    }

    let top_name = if let Some(et) = explicit_top {
        if !modules.contains_key(&et) {
            return Err(format!("Top module '{et}' not found in Verilog netlist."));
        }
        et
    } else {
        let mut instantiated: FxHashSet<&str> = FxHashSet::default();
        for m in modules.values() {
            for inst in &m.instances {
                if modules.contains_key(&inst.master) {
                    instantiated.insert(inst.master.as_str());
                }
            }
        }
        mod_order
            .iter()
            .find(|name| !instantiated.contains(name.as_str()))
            .cloned()
            .unwrap_or_else(|| mod_order[0].clone())
    };

    let mut uf = NetUnionFind::new();
    let mut resolver = CellResolver::new(cell_overrides);
    let mut leaf_insts: Vec<ElabInstRec> = Vec::new();
    let mut sig_buf: Vec<String> = Vec::new();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        mod_name: &str,
        prefix: &str,
        depth: usize,
        modules: &FxHashMap<String, RawMod>,
        uf: &mut NetUnionFind,
        resolver: &mut CellResolver,
        leaf_insts: &mut Vec<ElabInstRec>,
        sig_buf: &mut Vec<String>,
    ) {
        if depth > 64 {
            return;
        }
        let Some(cur_mod) = modules.get(mod_name) else {
            return;
        };
        for (lhs, rhs) in &cur_mod.assigns {
            let qa = qualify_sig(prefix, lhs);
            let qb = qualify_sig(prefix, rhs);
            let ia = uf.intern(&qa);
            let ib = uf.intern(&qb);
            uf.union(ia, ib);
        }
        for inst in &cur_mod.instances {
            let child_prefix = if prefix.is_empty() {
                inst.inst_name.clone()
            } else {
                format!("{prefix}/{}", inst.inst_name)
            };
            if let Some(sub_mod) = modules.get(&inst.master) {
                for (pin_name, raw_expr) in &inst.connections {
                    sig_buf.clear();
                    parse_expr_signals(raw_expr, sig_buf);
                    if sig_buf.is_empty() {
                        continue;
                    }
                    if let Some(&(msb, lsb)) = sub_mod.port_vectors.get(pin_name) {
                        let sub_bits = expand_vector_name(pin_name, Some((msb, lsb)));
                        let parent_sigs: Vec<String> = if sig_buf.len() == 1
                            && sub_bits.len() > 1
                            && !sig_buf[0].contains('[')
                            && !sig_buf[0].starts_with("__CONST_")
                        {
                            expand_vector_name(&sig_buf[0], Some((msb, lsb)))
                        } else {
                            sig_buf.clone()
                        };
                        for (sb, ps) in sub_bits.iter().zip(parent_sigs.iter()) {
                            let qa = qualify_sig(&child_prefix, sb);
                            let qb = qualify_sig(prefix, ps);
                            let ia = uf.intern(&qa);
                            let ib = uf.intern(&qb);
                            uf.union(ia, ib);
                        }
                    } else {
                        let qa = qualify_sig(&child_prefix, pin_name);
                        let qb = qualify_sig(prefix, &sig_buf[0]);
                        let ia = uf.intern(&qa);
                        let ib = uf.intern(&qb);
                        uf.union(ia, ib);
                    }
                }
                walk(
                    &inst.master,
                    &child_prefix,
                    depth + 1,
                    modules,
                    uf,
                    resolver,
                    leaf_insts,
                    sig_buf,
                );
            } else {
                let lk = resolver.logic_kind(&inst.master);
                let mut pins = Vec::with_capacity(inst.connections.len());
                for (pin_name, raw_expr) in &inst.connections {
                    sig_buf.clear();
                    parse_expr_signals(raw_expr, sig_buf);
                    if sig_buf.is_empty() {
                        continue;
                    }
                    let (pdir, prole) = resolver.pin_meta(&inst.master, pin_name, &lk);
                    if sig_buf.len() == 1 {
                        let qn = qualify_sig(prefix, &sig_buf[0]);
                        let nid = uf.intern(&qn);
                        pins.push(ElabPinRec {
                            pin_name: pin_name.clone(),
                            direction: pdir,
                            role: prole,
                            net_id: nid,
                        });
                    } else {
                        for (bit_i, sig) in sig_buf.iter().enumerate() {
                            let qn = qualify_sig(prefix, sig);
                            let nid = uf.intern(&qn);
                            pins.push(ElabPinRec {
                                pin_name: format!("{pin_name}[{bit_i}]"),
                                direction: pdir.clone(),
                                role: prole.clone(),
                                net_id: nid,
                            });
                        }
                    }
                }
                leaf_insts.push(ElabInstRec {
                    inst_name: child_prefix,
                    master: inst.master.clone(),
                    logic_kind: lk,
                    parent_hier: prefix.to_string(),
                    pins,
                });
            }
        }
    }

    walk(
        &top_name,
        "",
        0,
        &modules,
        &mut uf,
        &mut resolver,
        &mut leaf_insts,
        &mut sig_buf,
    );

    let mut net_constants: FxHashMap<String, i32> = FxHashMap::default();
    let mut ports: Vec<(String, String, String)> = Vec::new();
    let mut seen_ports: FxHashSet<String> = FxHashSet::default();
    if let Some(top_mod) = modules.get(&top_name) {
        for (pname, pdir) in &top_mod.ports_order {
            if !seen_ports.insert(pname.clone()) {
                continue;
            }
            let pid = uf.intern(pname);
            let root = uf.find(pid);
            let canon = if root == 0 {
                net_constants.insert(pname.clone(), 0);
                pname.clone()
            } else if root == 1 {
                net_constants.insert(pname.clone(), 1);
                pname.clone()
            } else {
                uf.names[root as usize].clone()
            };
            ports.push((pname.clone(), (*pdir).to_string(), canon));
        }
    }

    let mut hier_counts: FxHashMap<String, usize> = FxHashMap::default();
    let mut kind_counts: FxHashMap<String, usize> = FxHashMap::default();
    let mut master_counts: FxHashMap<String, usize> = FxHashMap::default();
    let mut out_insts = Vec::with_capacity(leaf_insts.len());

    for inst in leaf_insts {
        let hier_key = if inst.parent_hier.is_empty() {
            "<top>".to_string()
        } else {
            inst.parent_hier.clone()
        };
        *hier_counts.entry(hier_key).or_insert(0) += 1;
        *kind_counts.entry(inst.logic_kind.clone()).or_insert(0) += 1;
        *master_counts.entry(inst.master.clone()).or_insert(0) += 1;

        let is_tie_lo = inst.logic_kind == "TIE_LO";
        let is_tie_hi = inst.logic_kind == "TIE_HI";
        let mut out_pins = Vec::with_capacity(inst.pins.len());
        for p in inst.pins {
            let root = uf.find(p.net_id);
            if root == 0 {
                net_constants.insert("__CONST_0__".to_string(), 0);
            } else if root == 1 {
                net_constants.insert("__CONST_1__".to_string(), 1);
            }
            let canon = uf.names[root as usize].clone();
            if is_tie_lo && p.direction == "OUTPUT" {
                net_constants.insert(canon.clone(), 0);
            } else if is_tie_hi && p.direction == "OUTPUT" {
                net_constants.insert(canon.clone(), 1);
            }
            out_pins.push((p.pin_name, p.direction, p.role, canon));
        }
        out_insts.push((
            inst.inst_name,
            inst.master,
            inst.logic_kind,
            inst.parent_hier,
            out_pins,
        ));
    }

    Ok(ElabOutput {
        top_module: top_name,
        ports,
        instances: out_insts,
        net_constants,
        hierarchy_counts: hier_counts,
        logic_kind_counts: kind_counts,
        cell_master_counts: master_counts,
    })
}

fn read_verilog_file_text(path: &Path) -> Result<String, String> {
    let mut fh = File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let mut raw = Vec::new();
    fh.read_to_end(&mut raw)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let bytes = if path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("gz"))
        .unwrap_or(false)
    {
        maybe_gunzip_bytes(&raw, 1024 * 1024 * 1024)?
    } else {
        raw
    };
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn elab_output_to_py<'py>(py: Python<'py>, out: ElabOutput) -> PyResult<Py<PyDict>> {
    let d = PyDict::new(py);
    d.set_item("top_module", out.top_module)?;
    d.set_item("ports", out.ports)?;
    let py_insts = PyList::empty(py);
    for row in out.instances {
        py_insts.append(row)?;
    }
    d.set_item("instances", py_insts)?;
    let py_nc = PyDict::new(py);
    for (k, v) in out.net_constants {
        py_nc.set_item(k, v)?;
    }
    d.set_item("net_constants", py_nc)?;
    let py_hc = PyDict::new(py);
    for (k, v) in out.hierarchy_counts {
        py_hc.set_item(k, v)?;
    }
    d.set_item("hierarchy_counts", py_hc)?;
    let py_kc = PyDict::new(py);
    for (k, v) in out.logic_kind_counts {
        py_kc.set_item(k, v)?;
    }
    d.set_item("logic_kind_counts", py_kc)?;
    let py_mc = PyDict::new(py);
    for (k, v) in out.cell_master_counts {
        py_mc.set_item(k, v)?;
    }
    d.set_item("cell_master_counts", py_mc)?;
    Ok(d.unbind())
}

/// Parse and hierarchically elaborate gate-level Verilog files (`.v`/`.vg`/`.v.gz`) completely in Rust.
#[pyfunction]
#[pyo3(signature = (paths, top_module = None, cell_overrides = None, num_threads = 4))]
pub fn elaborate_verilog_files_rs<'py>(
    py: Python<'py>,
    paths: Vec<String>,
    top_module: Option<String>,
    cell_overrides: Option<HashMap<String, (String, Vec<(String, String, String)>)>>,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let overrides = cell_overrides.unwrap_or_default();
    let res = py
        .allow_threads(|| -> Result<ElabOutput, String> {
            let eff = num_threads.clamp(1, 16);
            let per_file: Vec<Vec<RawMod>> = if paths.len() <= 1 || eff == 1 {
                paths
                    .iter()
                    .map(|p| {
                        let txt = read_verilog_file_text(Path::new(p))?;
                        Ok(parse_verilog_modules_str(&txt))
                    })
                    .collect::<Result<Vec<_>, String>>()?
            } else {
                let pool = build_pool(eff)?;
                pool.install(|| {
                    paths
                        .par_iter()
                        .map(|p| {
                            let txt = read_verilog_file_text(Path::new(p))?;
                            Ok(parse_verilog_modules_str(&txt))
                        })
                        .collect::<Result<Vec<_>, String>>()
                })?
            };
            let flat_mods: Vec<RawMod> = per_file.into_iter().flatten().collect();
            elaborate_modules_inner(flat_mods, top_module, overrides)
        })
        .map_err(PyValueError::new_err)?;
    elab_output_to_py(py, res)
}

/// Parse and hierarchically elaborate gate-level Verilog text completely in Rust.
#[pyfunction]
#[pyo3(signature = (text, top_module = None, cell_overrides = None))]
pub fn elaborate_verilog_text_rs<'py>(
    py: Python<'py>,
    text: String,
    top_module: Option<String>,
    cell_overrides: Option<HashMap<String, (String, Vec<(String, String, String)>)>>,
) -> PyResult<Py<PyDict>> {
    let overrides = cell_overrides.unwrap_or_default();
    let res = py
        .allow_threads(|| -> Result<ElabOutput, String> {
            let mods = parse_verilog_modules_str(&text);
            elaborate_modules_inner(mods, top_module, overrides)
        })
        .map_err(PyValueError::new_err)?;
    elab_output_to_py(py, res)
}
