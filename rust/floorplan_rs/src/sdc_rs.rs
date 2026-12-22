//! High-throughput Rust SDC Parser (`parse_sdc_text_rs` / `parse_sdc_files_rs`) and
//! Fast Native Constraint Query Index (`RsSdcIndex`) for GCA/Floorplan Schematic Cone slicing.
//!
//! Zero external crates beyond workspace `Cargo.toml` (`pyo3`, `rustc-hash`, `memchr`, `flate2`).
//! Preserves 100% parity with `common/circuit/sdc_parser.py`.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::util::maybe_gunzip_bytes;

// ---------------------------------------------------------------------------
// Exact Python `fnmatch.fnmatchcase` glob matcher (ASCII fast-path + UTF-8)
// ---------------------------------------------------------------------------

pub(crate) fn fnmatch_case_bytes(text: &[u8], pat: &[u8]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text.len();
    let plen = pat.len();

    while ti < tlen {
        if pi < plen && pat[pi] == b'*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat[pi] == b'?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat[pi] == b'[' {
            let mut j = pi + 1;
            let negate = j < plen && pat[j] == b'!';
            if negate {
                j += 1;
            }
            if j < plen && pat[j] == b']' {
                j += 1;
            }
            while j < plen && pat[j] != b']' {
                j += 1;
            }
            if j >= plen {
                if text[ti] == b'[' {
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
                let ch = text[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat[k + 1] == b'-' {
                        if ch >= pat[k] && ch <= pat[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if matched ^ negate {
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
        } else if pi < plen && pat[pi] == text[ti] {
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
    while pi < plen && pat[pi] == b'*' {
        pi += 1;
    }
    pi == plen
}

fn fnmatch_case_chars(text: &[char], pat: &[char]) -> bool {
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let tlen = text.len();
    let plen = pat.len();

    while ti < tlen {
        if pi < plen && pat[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < plen && pat[pi] == '?' {
            ti += 1;
            pi += 1;
        } else if pi < plen && pat[pi] == '[' {
            let mut j = pi + 1;
            let negate = j < plen && pat[j] == '!';
            if negate {
                j += 1;
            }
            if j < plen && pat[j] == ']' {
                j += 1;
            }
            while j < plen && pat[j] != ']' {
                j += 1;
            }
            if j >= plen {
                if text[ti] == '[' {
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
                let ch = text[ti];
                let mut k = pi + 1 + usize::from(negate);
                let mut matched = false;
                while k < j {
                    if k + 2 < j && pat[k + 1] == '-' {
                        if ch >= pat[k] && ch <= pat[k + 2] {
                            matched = true;
                        }
                        k += 3;
                    } else {
                        if ch == pat[k] {
                            matched = true;
                        }
                        k += 1;
                    }
                }
                if matched ^ negate {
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
        } else if pi < plen && pat[pi] == text[ti] {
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
    while pi < plen && pat[pi] == '*' {
        pi += 1;
    }
    pi == plen
}

#[inline]
pub(crate) fn fnmatch_case(text: &str, pat: &str) -> bool {
    if text.is_ascii() && pat.is_ascii() {
        fnmatch_case_bytes(text.as_bytes(), pat.as_bytes())
    } else {
        let tc: Vec<char> = text.chars().collect();
        let pc: Vec<char> = pat.chars().collect();
        fnmatch_case_chars(&tc, &pc)
    }
}

#[inline]
pub(crate) fn match_sdc_pattern(pattern: &str, candidate: &str) -> bool {
    let p = pattern.trim().trim_start_matches('/');
    let c = candidate.trim().trim_start_matches('/');
    if p.is_empty() || c.is_empty() {
        return false;
    }
    if p == c {
        return true;
    }
    if p.contains('*') || p.contains('?') || p.contains('[') {
        return fnmatch_case(c, p);
    }
    false
}

// ---------------------------------------------------------------------------
// SDC Data Models & Parser (exact parity with sdc_parser.py)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(crate) struct SdcTargetRec {
    pub kind: String,
    pub pattern: String,
}

#[derive(Clone)]
pub(crate) struct SdcClockRec {
    pub name: String,
    pub period: Option<f64>,
    pub waveform: Vec<f64>,
    pub targets: Vec<SdcTargetRec>,
    pub add: bool,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcGenClockRec {
    pub name: String,
    pub source_pins: Vec<SdcTargetRec>,
    pub master_clock: String,
    pub divide_by: Option<i64>,
    pub multiply_by: Option<i64>,
    pub invert: bool,
    pub combinational: bool,
    pub edges: Vec<i64>,
    pub targets: Vec<SdcTargetRec>,
    pub add: bool,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcClockGroupRec {
    pub relation: String,
    pub groups: Vec<Vec<String>>,
    pub name: String,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcCaseRec {
    pub value: String,
    pub targets: Vec<SdcTargetRec>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcDisableRec {
    pub targets: Vec<SdcTargetRec>,
    pub from_pin: String,
    pub to_pin: String,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcExceptionRec {
    pub kind: String,
    pub value: Option<f64>,
    pub setup: bool,
    pub hold: bool,
    pub start: bool,
    pub end: bool,
    pub from_targets: Vec<SdcTargetRec>,
    pub through_targets: Vec<SdcTargetRec>,
    pub to_targets: Vec<SdcTargetRec>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcIoDelayRec {
    pub direction: String,
    pub clock: String,
    pub value: Option<f64>,
    pub is_min: bool,
    pub is_max: bool,
    pub targets: Vec<SdcTargetRec>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct SdcMiscRec {
    pub command: String,
    pub summary: String,
    pub targets: Vec<SdcTargetRec>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Default)]
struct SdcDataRec {
    clocks: Vec<SdcClockRec>,
    generated_clocks: Vec<SdcGenClockRec>,
    clock_groups: Vec<SdcClockGroupRec>,
    case_analyses: Vec<SdcCaseRec>,
    disable_timings: Vec<SdcDisableRec>,
    exceptions: Vec<SdcExceptionRec>,
    io_delays: Vec<SdcIoDelayRec>,
    misc: Vec<SdcMiscRec>,
}

fn strip_braces(tok: &str) -> &str {
    let s = tok.trim();
    if s.len() >= 2 && s.starts_with('{') && s.ends_with('}') {
        s[1..s.len() - 1].trim()
    } else {
        s
    }
}

fn tokenize_tcl_command(cmd: &str) -> Vec<String> {
    let chars: Vec<char> = cmd.chars().collect();
    let n = chars.len();
    let mut tokens: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut i = 0usize;
    while i < n {
        let ch = chars[i];
        if ch.is_whitespace() {
            if !buf.is_empty() {
                tokens.push(std::mem::take(&mut buf));
            }
            i += 1;
            continue;
        }
        if ch == '{' {
            let mut depth = 1usize;
            let start = i + 1;
            i += 1;
            while i < n && depth > 0 {
                if chars[i] == '\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                if chars[i] == '{' {
                    depth += 1;
                } else if chars[i] == '}' {
                    depth -= 1;
                }
                i += 1;
            }
            let end = i.saturating_sub(1);
            let mut braced = String::with_capacity(end.saturating_sub(start) + 2);
            braced.push('{');
            for &c in &chars[start..end] {
                braced.push(c);
            }
            braced.push('}');
            tokens.push(braced);
            continue;
        }
        if ch == '[' {
            let mut depth = 1usize;
            let start = i;
            i += 1;
            while i < n && depth > 0 {
                if chars[i] == '\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                if chars[i] == '[' {
                    depth += 1;
                } else if chars[i] == ']' {
                    depth -= 1;
                }
                i += 1;
            }
            for &c in &chars[start..i] {
                buf.push(c);
            }
            continue;
        }
        if ch == '"' {
            i += 1;
            let start = i;
            while i < n && chars[i] != '"' {
                if chars[i] == '\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            for &c in &chars[start..i] {
                buf.push(c);
            }
            if i < n {
                i += 1;
            }
            continue;
        }
        if ch == '\\' && i + 1 < n {
            buf.push(chars[i + 1]);
            i += 2;
            continue;
        }
        buf.push(ch);
        i += 1;
    }
    if !buf.is_empty() {
        tokens.push(buf);
    }
    tokens
}

fn substitute_vars(text: &str, env: &FxHashMap<String, String>) -> String {
    if !text.contains('$') || env.is_empty() {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0usize;
    while i < n {
        if bytes[i] == b'$' {
            if i + 1 < n && bytes[i + 1] == b'{' {
                let mut j = i + 2;
                while j < n && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                    j += 1;
                }
                if j > i + 2 && j < n && bytes[j] == b'}' {
                    let vname = &text[i + 2..j];
                    if let Some(val) = env.get(vname) {
                        out.push_str(val);
                    } else {
                        out.push_str(&text[i..=j]);
                    }
                    i = j + 1;
                    continue;
                }
            } else if i + 1 < n && (bytes[i + 1].is_ascii_alphanumeric() || bytes[i + 1] == b'_') {
                let mut j = i + 1;
                while j < n && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                    j += 1;
                }
                let vname = &text[i + 1..j];
                if let Some(val) = env.get(vname) {
                    out.push_str(val);
                } else {
                    out.push_str(&text[i..j]);
                }
                i = j;
                continue;
            }
        }
        // Advance one UTF-8 char
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn query_cmd_kind(qcmd: &str) -> Option<&'static str> {
    match qcmd {
        "get_pins" | "get_pin" => Some("pin"),
        "get_ports" | "get_port" => Some("port"),
        "get_clocks" | "get_clock" => Some("clock"),
        "get_cells" | "get_cell" => Some("cell"),
        "get_nets" | "get_net" => Some("net"),
        "all_inputs" => Some("all_inputs"),
        "all_outputs" => Some("all_outputs"),
        "all_clocks" => Some("all_clocks"),
        _ => None,
    }
}

fn parse_targets(token: &str) -> Vec<SdcTargetRec> {
    let raw = strip_braces(token).trim();
    if raw.is_empty() {
        return Vec::new();
    }
    if raw.contains('[') {
        let mut refs: Vec<SdcTargetRec> = Vec::new();
        let bytes = raw.as_bytes();
        let n = bytes.len();
        let mut pos = 0usize;
        while pos < n {
            let Some(rel) = memchr::memchr(b'[', &bytes[pos..n]) else {
                break;
            };
            let lb = pos + rel;
            let mut depth = 1usize;
            let mut cur = lb + 1;
            while cur < n && depth > 0 {
                if bytes[cur] == b'[' {
                    depth += 1;
                } else if bytes[cur] == b']' {
                    depth -= 1;
                }
                cur += 1;
            }
            let inner = raw[lb + 1..cur.saturating_sub(1)].trim();
            pos = cur;
            let sub_toks = tokenize_tcl_command(inner);
            if sub_toks.is_empty() {
                continue;
            }
            let qcmd = sub_toks[0].to_ascii_lowercase();
            if matches!(
                qcmd.as_str(),
                "list" | "add_to_collection" | "append_to_collection" | "remove_from_collection"
            ) {
                for arg in &sub_toks[1..] {
                    refs.extend(parse_targets(arg));
                }
                continue;
            }
            if let Some(kind) = query_cmd_kind(&qcmd) {
                if matches!(kind, "all_inputs" | "all_outputs" | "all_clocks") {
                    refs.push(SdcTargetRec {
                        kind: kind.to_string(),
                        pattern: format!("[{qcmd}]"),
                    });
                    continue;
                }
                let mut i = 1usize;
                let mut pats: Vec<String> = Vec::new();
                while i < sub_toks.len() {
                    let t = &sub_toks[i];
                    if matches!(t.as_str(), "-filter" | "-of_objects" | "-of" | "-regexp") {
                        i += if t != "-regexp" { 2 } else { 1 };
                        continue;
                    }
                    if t.starts_with('-') {
                        i += 1;
                        continue;
                    }
                    let unwrapped = strip_braces(t);
                    for item in unwrapped.split_whitespace() {
                        if !item.is_empty() {
                            pats.push(item.to_string());
                        }
                    }
                    i += 1;
                }
                if !pats.is_empty() {
                    for p in pats {
                        refs.push(SdcTargetRec {
                            kind: kind.to_string(),
                            pattern: p,
                        });
                    }
                } else {
                    refs.push(SdcTargetRec {
                        kind: kind.to_string(),
                        pattern: "*".to_string(),
                    });
                }
            } else {
                refs.push(SdcTargetRec {
                    kind: "raw".to_string(),
                    pattern: inner.to_string(),
                });
            }
        }
        if !refs.is_empty() {
            return refs;
        }
    }
    let mut out = Vec::new();
    for item in raw.split_whitespace() {
        let cleaned = item.trim_matches(|c| c == '\'' || c == '"');
        if !cleaned.is_empty() {
            out.push(SdcTargetRec {
                kind: "raw".to_string(),
                pattern: cleaned.to_string(),
            });
        }
    }
    out
}

fn safe_float(val: &str) -> Option<f64> {
    let f = strip_braces(val).parse::<f64>().ok()?;
    if f.is_finite() { Some(f) } else { None }
}

fn safe_int(val: &str) -> Option<i64> {
    let f = strip_braces(val).parse::<f64>().ok()?;
    if f.is_finite() { Some(f as i64) } else { None }
}

fn collect_logical_commands(text: &str) -> Vec<(i32, String)> {
    let mut logical: Vec<(i32, String)> = Vec::new();
    let mut buf: Vec<&str> = Vec::new();
    let mut start_line = 0i32;

    for (idx0, raw_line) in text.split('\n').enumerate() {
        let raw_line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let lineno = (idx0 + 1) as i32;
        let stripped = raw_line.trim();
        if buf.is_empty() {
            if stripped.is_empty() || stripped.starts_with('#') {
                continue;
            }
            start_line = lineno;
        }
        let rstripped = raw_line.trim_end();
        if let Some(without_bs) = rstripped.strip_suffix('\\') {
            buf.push(without_bs);
            continue;
        }
        buf.push(raw_line);
        let mut joined = String::new();
        for (pi, part) in buf.iter().enumerate() {
            if pi > 0 {
                joined.push(' ');
            }
            joined.push_str(part.trim());
        }
        let mut brace_depth = 0i32;
        let mut bracket_depth = 0i32;
        for b in joined.bytes() {
            match b {
                b'{' => brace_depth += 1,
                b'}' => brace_depth -= 1,
                b'[' => bracket_depth += 1,
                b']' => bracket_depth -= 1,
                _ => {}
            }
        }
        if brace_depth > 0 || bracket_depth > 0 {
            continue;
        }
        let mut cur_start = 0usize;
        let mut bd = 0i32;
        let mut kd = 0i32;
        let jb = joined.as_bytes();
        for (bi, &ch) in jb.iter().enumerate() {
            match ch {
                b'{' => bd += 1,
                b'}' => bd = (bd - 1).max(0),
                b'[' => kd += 1,
                b']' => kd = (kd - 1).max(0),
                b';' if bd == 0 && kd == 0 => {
                    let piece = joined[cur_start..bi].trim();
                    if !piece.is_empty() && !piece.starts_with('#') {
                        logical.push((start_line, piece.to_string()));
                    }
                    cur_start = bi + 1;
                }
                _ => {}
            }
        }
        let tail = joined[cur_start..].trim();
        if !tail.is_empty() && !tail.starts_with('#') {
            logical.push((start_line, tail.to_string()));
        }
        buf.clear();
    }
    if !buf.is_empty() {
        let mut joined = String::new();
        for (pi, part) in buf.iter().enumerate() {
            if pi > 0 {
                joined.push(' ');
            }
            joined.push_str(part.trim());
        }
        let tail = joined.trim();
        if !tail.is_empty() && !tail.starts_with('#') {
            logical.push((start_line, tail.to_string()));
        }
    }
    logical
}

fn parse_sdc_into(
    text: &str,
    source_file: &str,
    base_dir: Option<&Path>,
    init_env: &FxHashMap<String, String>,
    depth: usize,
    data: &mut SdcDataRec,
) {
    if depth > 8 {
        return;
    }
    let mut env = init_env.clone();

    #[allow(clippy::too_many_arguments)]
    fn process_commands(
        cmds: &[(i32, String)],
        cur_file: &str,
        base_dir: Option<&Path>,
        cur_env: &mut FxHashMap<String, String>,
        depth: usize,
        data: &mut SdcDataRec,
    ) {
        for (line_no_ref, raw_cmd) in cmds {
            let line_no = *line_no_ref;
            let tokens = tokenize_tcl_command(raw_cmd);
            if tokens.is_empty() {
                continue;
            }
            let cmd = tokens[0].as_str();
            if cmd == "set" && tokens.len() >= 3 {
                let var_name = strip_braces(&tokens[1]).to_string();
                let var_val = substitute_vars(strip_braces(&tokens[2]), cur_env);
                cur_env.insert(var_name, var_val);
                continue;
            }
            if cmd == "foreach" && tokens.len() >= 4 {
                let var_name = strip_braces(&tokens[1]).to_string();
                let items_sub = substitute_vars(&tokens[2], cur_env);
                let items: Vec<&str> = strip_braces(&items_sub).split_whitespace().take(256).collect();
                let body = strip_braces(&tokens[3]);
                let sub_cmds = collect_logical_commands(body);
                for item in items {
                    let mut loop_env = cur_env.clone();
                    loop_env.insert(var_name.clone(), item.to_string());
                    process_commands(&sub_cmds, cur_file, base_dir, &mut loop_env, depth, data);
                }
                continue;
            }
            if cmd == "source" && base_dir.is_some() && tokens.len() >= 2 {
                let bd = base_dir.unwrap();
                let rel_sub = substitute_vars(tokens.last().unwrap(), cur_env);
                let rel = strip_braces(&rel_sub);
                let cand = bd.join(rel);
                if let (Ok(canon_base), Ok(canon_cand)) = (bd.canonicalize(), cand.canonicalize()) {
                    if canon_cand.starts_with(&canon_base) && canon_cand.is_file() {
                        if let Ok(bytes) = std::fs::read(&canon_cand) {
                            let sub_txt = String::from_utf8_lossy(&bytes);
                            let fname = canon_cand
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or(cur_file);
                            parse_sdc_into(&sub_txt, fname, base_dir, cur_env, depth + 1, data);
                        }
                    }
                }
                continue;
            }

            let sub_cmd = substitute_vars(raw_cmd, cur_env);
            let toks = tokenize_tcl_command(&sub_cmd);
            if toks.is_empty() {
                continue;
            }
            let name = toks[0].as_str();

            match name {
                "create_clock" => {
                    let mut clk_name = String::new();
                    let mut period: Option<f64> = None;
                    let mut waveform: Vec<f64> = Vec::new();
                    let mut add = false;
                    let mut targets: Vec<SdcTargetRec> = Vec::new();
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if t == "-name" && i + 1 < toks.len() {
                            clk_name = strip_braces(&toks[i + 1]).to_string();
                            i += 2;
                        } else if t == "-period" && i + 1 < toks.len() {
                            period = safe_float(&toks[i + 1]);
                            i += 2;
                        } else if t == "-waveform" && i + 1 < toks.len() {
                            waveform = strip_braces(&toks[i + 1])
                                .split_whitespace()
                                .filter_map(safe_float)
                                .collect();
                            i += 2;
                        } else if t == "-add" {
                            add = true;
                            i += 1;
                        } else if t.starts_with('-') {
                            i += 1;
                        } else {
                            targets.extend(parse_targets(t));
                            i += 1;
                        }
                    }
                    if clk_name.is_empty() && !targets.is_empty() {
                        clk_name = targets[0].pattern.clone();
                    }
                    if !clk_name.is_empty() {
                        data.clocks.push(SdcClockRec {
                            name: clk_name,
                            period,
                            waveform,
                            targets,
                            add,
                            line_no,
                            source_file: cur_file.to_string(),
                        });
                    }
                }
                "create_generated_clock" => {
                    let mut clk_name = String::new();
                    let mut master_clock = String::new();
                    let mut source_pins: Vec<SdcTargetRec> = Vec::new();
                    let mut divide_by: Option<i64> = None;
                    let mut multiply_by: Option<i64> = None;
                    let mut invert = false;
                    let mut combinational = false;
                    let mut add = false;
                    let mut edges: Vec<i64> = Vec::new();
                    let mut targets: Vec<SdcTargetRec> = Vec::new();
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if t == "-name" && i + 1 < toks.len() {
                            clk_name = strip_braces(&toks[i + 1]).to_string();
                            i += 2;
                        } else if t == "-source" && i + 1 < toks.len() {
                            source_pins.extend(parse_targets(&toks[i + 1]));
                            i += 2;
                        } else if t == "-master_clock" && i + 1 < toks.len() {
                            let mrefs = parse_targets(&toks[i + 1]);
                            master_clock = if !mrefs.is_empty() {
                                mrefs[0].pattern.clone()
                            } else {
                                strip_braces(&toks[i + 1]).to_string()
                            };
                            i += 2;
                        } else if t == "-divide_by" && i + 1 < toks.len() {
                            divide_by = safe_int(&toks[i + 1]);
                            i += 2;
                        } else if t == "-multiply_by" && i + 1 < toks.len() {
                            multiply_by = safe_int(&toks[i + 1]);
                            i += 2;
                        } else if t == "-edges" && i + 1 < toks.len() {
                            edges = strip_braces(&toks[i + 1])
                                .split_whitespace()
                                .filter_map(safe_int)
                                .collect();
                            i += 2;
                        } else if t == "-invert" {
                            invert = true;
                            i += 1;
                        } else if t == "-combinational" {
                            combinational = true;
                            i += 1;
                        } else if t == "-add" {
                            add = true;
                            i += 1;
                        } else if t == "-edge_shift" || t == "-duty_cycle" {
                            i += 2;
                        } else if t.starts_with('-') {
                            i += 1;
                        } else {
                            targets.extend(parse_targets(t));
                            i += 1;
                        }
                    }
                    if clk_name.is_empty() && !targets.is_empty() {
                        clk_name = targets[0].pattern.clone();
                    }
                    if !clk_name.is_empty() {
                        data.generated_clocks.push(SdcGenClockRec {
                            name: clk_name,
                            source_pins,
                            master_clock,
                            divide_by,
                            multiply_by,
                            invert,
                            combinational,
                            edges,
                            targets,
                            add,
                            line_no,
                            source_file: cur_file.to_string(),
                        });
                    }
                }
                "set_clock_groups" => {
                    let mut relation = "asynchronous".to_string();
                    let mut groups: Vec<Vec<String>> = Vec::new();
                    let mut grp_name = String::new();
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if t == "-asynchronous" {
                            relation = "asynchronous".to_string();
                            i += 1;
                        } else if t == "-logically_exclusive" {
                            relation = "logically_exclusive".to_string();
                            i += 1;
                        } else if t == "-physically_exclusive" {
                            relation = "physically_exclusive".to_string();
                            i += 1;
                        } else if t == "-name" && i + 1 < toks.len() {
                            grp_name = strip_braces(&toks[i + 1]).to_string();
                            i += 2;
                        } else if t == "-group" && i + 1 < toks.len() {
                            let refs = parse_targets(&toks[i + 1]);
                            groups.push(refs.into_iter().map(|r| r.pattern).collect());
                            i += 2;
                        } else {
                            i += 1;
                        }
                    }
                    if !groups.is_empty() {
                        data.clock_groups.push(SdcClockGroupRec {
                            relation,
                            groups,
                            name: grp_name,
                            line_no,
                            source_file: cur_file.to_string(),
                        });
                    }
                }
                "set_case_analysis" if toks.len() >= 3 => {
                    let raw_val = strip_braces(&toks[1]).to_ascii_lowercase();
                    let norm_val = match raw_val.as_str() {
                        "0" | "zero" => Some("0"),
                        "1" | "one" => Some("1"),
                        "rising" => Some("rising"),
                        "falling" => Some("falling"),
                        _ => None,
                    };
                    if let Some(nv) = norm_val {
                        let mut targets: Vec<SdcTargetRec> = Vec::new();
                        for arg in &toks[2..] {
                            if !arg.starts_with('-') {
                                targets.extend(parse_targets(arg));
                            }
                        }
                        if !targets.is_empty() {
                            data.case_analyses.push(SdcCaseRec {
                                value: nv.to_string(),
                                targets,
                                line_no,
                                source_file: cur_file.to_string(),
                            });
                        }
                    }
                }
                "set_disable_timing" => {
                    let mut from_pin = String::new();
                    let mut to_pin = String::new();
                    let mut targets: Vec<SdcTargetRec> = Vec::new();
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if t == "-from" && i + 1 < toks.len() {
                            from_pin = strip_braces(&toks[i + 1]).to_string();
                            i += 2;
                        } else if t == "-to" && i + 1 < toks.len() {
                            to_pin = strip_braces(&toks[i + 1]).to_string();
                            i += 2;
                        } else if t.starts_with('-') {
                            i += 1;
                        } else {
                            targets.extend(parse_targets(t));
                            i += 1;
                        }
                    }
                    if !targets.is_empty() {
                        data.disable_timings.push(SdcDisableRec {
                            targets,
                            from_pin,
                            to_pin,
                            line_no,
                            source_file: cur_file.to_string(),
                        });
                    }
                }
                "set_false_path" | "set_multicycle_path" | "set_max_delay" | "set_min_delay" => {
                    let kind = match name {
                        "set_false_path" => "false_path",
                        "set_multicycle_path" => "multicycle_path",
                        "set_max_delay" => "max_delay",
                        _ => "min_delay",
                    };
                    let mut from_t: Vec<SdcTargetRec> = Vec::new();
                    let mut through_t: Vec<SdcTargetRec> = Vec::new();
                    let mut to_t: Vec<SdcTargetRec> = Vec::new();
                    let mut val: Option<f64> = None;
                    let mut setup = false;
                    let mut hold = false;
                    let mut start = false;
                    let mut end = false;
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if matches!(t, "-from" | "-rise_from" | "-fall_from") && i + 1 < toks.len() {
                            from_t.extend(parse_targets(&toks[i + 1]));
                            i += 2;
                        } else if matches!(t, "-through" | "-rise_through" | "-fall_through")
                            && i + 1 < toks.len()
                        {
                            through_t.extend(parse_targets(&toks[i + 1]));
                            i += 2;
                        } else if matches!(t, "-to" | "-rise_to" | "-fall_to") && i + 1 < toks.len() {
                            to_t.extend(parse_targets(&toks[i + 1]));
                            i += 2;
                        } else if t == "-setup" {
                            setup = true;
                            i += 1;
                        } else if t == "-hold" {
                            hold = true;
                            i += 1;
                        } else if t == "-start" {
                            start = true;
                            i += 1;
                        } else if t == "-end" {
                            end = true;
                            i += 1;
                        } else if t.starts_with('-') {
                            i += 1;
                        } else {
                            if val.is_none() {
                                if let Some(maybe) = safe_float(t) {
                                    val = Some(maybe);
                                }
                            }
                            i += 1;
                        }
                    }
                    data.exceptions.push(SdcExceptionRec {
                        kind: kind.to_string(),
                        value: val,
                        setup,
                        hold,
                        start,
                        end,
                        from_targets: from_t,
                        through_targets: through_t,
                        to_targets: to_t,
                        line_no,
                        source_file: cur_file.to_string(),
                    });
                }
                "set_input_delay" | "set_output_delay" => {
                    let direction = if name == "set_input_delay" {
                        "input"
                    } else {
                        "output"
                    };
                    let mut clk = String::new();
                    let mut val: Option<f64> = None;
                    let mut is_min = false;
                    let mut is_max = false;
                    let mut targets: Vec<SdcTargetRec> = Vec::new();
                    let mut i = 1usize;
                    while i < toks.len() {
                        let t = toks[i].as_str();
                        if t == "-clock" && i + 1 < toks.len() {
                            let crefs = parse_targets(&toks[i + 1]);
                            clk = if !crefs.is_empty() {
                                crefs[0].pattern.clone()
                            } else {
                                strip_braces(&toks[i + 1]).to_string()
                            };
                            i += 2;
                        } else if t == "-min" {
                            is_min = true;
                            i += 1;
                        } else if t == "-max" {
                            is_max = true;
                            i += 1;
                        } else if t.starts_with('-') {
                            i += 1;
                        } else {
                            if val.is_none() {
                                if let Some(f) = safe_float(t) {
                                    val = Some(f);
                                } else {
                                    targets.extend(parse_targets(t));
                                }
                            } else {
                                targets.extend(parse_targets(t));
                            }
                            i += 1;
                        }
                    }
                    data.io_delays.push(SdcIoDelayRec {
                        direction: direction.to_string(),
                        clock: clk,
                        value: val,
                        is_min,
                        is_max,
                        targets,
                        line_no,
                        source_file: cur_file.to_string(),
                    });
                }
                "set_clock_uncertainty"
                | "set_clock_sense"
                | "set_clock_latency"
                | "set_max_transition"
                | "set_max_capacitance"
                | "set_max_fanout"
                | "set_dont_touch" => {
                    let mut targets: Vec<SdcTargetRec> = Vec::new();
                    for arg in &toks[1..] {
                        if arg.contains('[') {
                            targets.extend(parse_targets(arg));
                        }
                    }
                    let summary: String = sub_cmd.chars().take(220).collect();
                    data.misc.push(SdcMiscRec {
                        command: name.to_string(),
                        summary,
                        targets,
                        line_no,
                        source_file: cur_file.to_string(),
                    });
                }
                _ => {}
            }
        }
    }

    let cmds = collect_logical_commands(text);
    process_commands(&cmds, source_file, base_dir, &mut env, depth, data);
}

// ---------------------------------------------------------------------------
// Zero-dependency UTF-8 JSON serializer for SdcData -> Pydantic model_validate_json
// ---------------------------------------------------------------------------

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

fn push_json_opt_f64(out: &mut String, v: Option<f64>) {
    match v {
        Some(f) if f.is_finite() => {
            use std::fmt::Write;
            let _ = write!(out, "{f}");
        }
        _ => out.push_str("null"),
    }
}

fn push_json_opt_i64(out: &mut String, v: Option<i64>) {
    match v {
        Some(n) => {
            use std::fmt::Write;
            let _ = write!(out, "{n}");
        }
        None => out.push_str("null"),
    }
}

fn push_json_targets(out: &mut String, targets: &[SdcTargetRec]) {
    out.push('[');
    for (i, t) in targets.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"kind\":");
        push_json_str(out, &t.kind);
        out.push_str(",\"pattern\":");
        push_json_str(out, &t.pattern);
        out.push('}');
    }
    out.push(']');
}

fn serialize_sdc_data_json(data: &SdcDataRec) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(4096);
    out.push_str("{\"clocks\":[");
    for (i, c) in data.clocks.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        push_json_str(&mut out, &c.name);
        out.push_str(",\"period\":");
        push_json_opt_f64(&mut out, c.period);
        out.push_str(",\"waveform\":[");
        for (wi, &w) in c.waveform.iter().enumerate() {
            if wi > 0 {
                out.push(',');
            }
            let _ = write!(out, "{w}");
        }
        out.push_str("],\"targets\":");
        push_json_targets(&mut out, &c.targets);
        let _ = write!(out, ",\"add\":{},\"line_no\":{},\"source_file\":", c.add, c.line_no);
        push_json_str(&mut out, &c.source_file);
        out.push('}');
    }
    out.push_str("],\"generated_clocks\":[");
    for (i, g) in data.generated_clocks.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        push_json_str(&mut out, &g.name);
        out.push_str(",\"source_pins\":");
        push_json_targets(&mut out, &g.source_pins);
        out.push_str(",\"master_clock\":");
        push_json_str(&mut out, &g.master_clock);
        out.push_str(",\"divide_by\":");
        push_json_opt_i64(&mut out, g.divide_by);
        out.push_str(",\"multiply_by\":");
        push_json_opt_i64(&mut out, g.multiply_by);
        let _ = write!(out, ",\"invert\":{},\"combinational\":{},\"edges\":[", g.invert, g.combinational);
        for (ei, &e) in g.edges.iter().enumerate() {
            if ei > 0 {
                out.push(',');
            }
            let _ = write!(out, "{e}");
        }
        out.push_str("],\"targets\":");
        push_json_targets(&mut out, &g.targets);
        let _ = write!(out, ",\"add\":{},\"line_no\":{},\"source_file\":", g.add, g.line_no);
        push_json_str(&mut out, &g.source_file);
        out.push('}');
    }
    out.push_str("],\"clock_groups\":[");
    for (i, cg) in data.clock_groups.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"relation\":");
        push_json_str(&mut out, &cg.relation);
        out.push_str(",\"groups\":[");
        for (gi, grp) in cg.groups.iter().enumerate() {
            if gi > 0 {
                out.push(',');
            }
            out.push('[');
            for (pi, p) in grp.iter().enumerate() {
                if pi > 0 {
                    out.push(',');
                }
                push_json_str(&mut out, p);
            }
            out.push(']');
        }
        out.push_str("],\"name\":");
        push_json_str(&mut out, &cg.name);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", cg.line_no);
        push_json_str(&mut out, &cg.source_file);
        out.push('}');
    }
    out.push_str("],\"case_analyses\":[");
    for (i, ca) in data.case_analyses.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"value\":");
        push_json_str(&mut out, &ca.value);
        out.push_str(",\"targets\":");
        push_json_targets(&mut out, &ca.targets);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", ca.line_no);
        push_json_str(&mut out, &ca.source_file);
        out.push('}');
    }
    out.push_str("],\"disable_timings\":[");
    for (i, dt) in data.disable_timings.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"targets\":");
        push_json_targets(&mut out, &dt.targets);
        out.push_str(",\"from_pin\":");
        push_json_str(&mut out, &dt.from_pin);
        out.push_str(",\"to_pin\":");
        push_json_str(&mut out, &dt.to_pin);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", dt.line_no);
        push_json_str(&mut out, &dt.source_file);
        out.push('}');
    }
    out.push_str("],\"exceptions\":[");
    for (i, ex) in data.exceptions.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"kind\":");
        push_json_str(&mut out, &ex.kind);
        out.push_str(",\"value\":");
        push_json_opt_f64(&mut out, ex.value);
        let _ = write!(
            out,
            ",\"setup\":{},\"hold\":{},\"start\":{},\"end\":{},\"from_targets\":",
            ex.setup, ex.hold, ex.start, ex.end
        );
        push_json_targets(&mut out, &ex.from_targets);
        out.push_str(",\"through_targets\":");
        push_json_targets(&mut out, &ex.through_targets);
        out.push_str(",\"to_targets\":");
        push_json_targets(&mut out, &ex.to_targets);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", ex.line_no);
        push_json_str(&mut out, &ex.source_file);
        out.push('}');
    }
    out.push_str("],\"io_delays\":[");
    for (i, iod) in data.io_delays.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"direction\":");
        push_json_str(&mut out, &iod.direction);
        out.push_str(",\"clock\":");
        push_json_str(&mut out, &iod.clock);
        out.push_str(",\"value\":");
        push_json_opt_f64(&mut out, iod.value);
        let _ = write!(out, ",\"is_min\":{},\"is_max\":{},\"targets\":", iod.is_min, iod.is_max);
        push_json_targets(&mut out, &iod.targets);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", iod.line_no);
        push_json_str(&mut out, &iod.source_file);
        out.push('}');
    }
    out.push_str("],\"misc\":[");
    for (i, m) in data.misc.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"command\":");
        push_json_str(&mut out, &m.command);
        out.push_str(",\"summary\":");
        push_json_str(&mut out, &m.summary);
        out.push_str(",\"targets\":");
        push_json_targets(&mut out, &m.targets);
        let _ = write!(out, ",\"line_no\":{},\"source_file\":", m.line_no);
        push_json_str(&mut out, &m.source_file);
        out.push('}');
    }
    out.push_str("]}");
    out
}

#[pyfunction]
#[pyo3(signature = (text, source_file = "constraints.sdc", base_dir = None))]
pub fn parse_sdc_text_rs<'py>(
    py: Python<'py>,
    text: String,
    source_file: &str,
    base_dir: Option<String>,
) -> PyResult<Py<PyBytes>> {
    let sf = source_file.to_string();
    let json_bytes = py.allow_threads(|| {
        let mut data = SdcDataRec::default();
        let bd = base_dir.as_deref().map(PathBuf::from);
        let env = FxHashMap::default();
        parse_sdc_into(&text, &sf, bd.as_deref(), &env, 0, &mut data);
        serialize_sdc_data_json(&data).into_bytes()
    });
    Ok(PyBytes::new(py, &json_bytes).unbind())
}

#[pyfunction]
#[pyo3(signature = (paths))]
pub fn parse_sdc_files_rs<'py>(py: Python<'py>, paths: Vec<String>) -> PyResult<Py<PyBytes>> {
    let json_bytes = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let mut data = SdcDataRec::default();
            let env = FxHashMap::default();
            for raw_p in &paths {
                let p = Path::new(raw_p);
                let mut fh = File::open(p)
                    .map_err(|e| format!("Failed to open SDC {}: {e}", p.display()))?;
                let mut raw = Vec::new();
                fh.read_to_end(&mut raw)
                    .map_err(|e| format!("Failed to read SDC {}: {e}", p.display()))?;
                let bytes = if p
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("gz"))
                    .unwrap_or(false)
                {
                    maybe_gunzip_bytes(&raw, 512 * 1024 * 1024)?
                } else {
                    raw
                };
                let text = String::from_utf8_lossy(&bytes);
                let fname = p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("constraints.sdc");
                parse_sdc_into(&text, fname, p.parent(), &env, 0, &mut data);
            }
            Ok(serialize_sdc_data_json(&data).into_bytes())
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &json_bytes).unbind())
}

// ---------------------------------------------------------------------------
// Native Rust `RsSdcIndex` (zero-FFI direct borrowing from `cone_rs.rs`)
// ---------------------------------------------------------------------------

struct TargetLookup {
    exact: FxHashMap<String, Vec<usize>>,
    wild: Vec<(usize, String)>,
}

impl TargetLookup {
    fn build(target_lists: &[Vec<String>]) -> Self {
        let mut exact: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        let mut wild: Vec<(usize, String)> = Vec::new();
        for (idx, pats) in target_lists.iter().enumerate() {
            for raw_p in pats {
                let p = raw_p.trim().trim_start_matches('/');
                if p.is_empty() {
                    continue;
                }
                exact.entry(p.to_string()).or_default().push(idx);
                if p.contains('*') || p.contains('?') || p.contains('[') {
                    wild.push((idx, p.to_string()));
                }
            }
        }
        Self { exact, wild }
    }

    fn query(&self, target_name: &str) -> Vec<usize> {
        let c = target_name.trim().trim_start_matches('/');
        if c.is_empty() {
            return Vec::new();
        }
        let mut hits = BTreeSet::new();
        if let Some(ex) = self.exact.get(c) {
            for &idx in ex {
                hits.insert(idx);
            }
        }
        for (idx, pat) in &self.wild {
            if !hits.contains(idx) && fnmatch_case(c, pat) {
                hits.insert(*idx);
            }
        }
        hits.into_iter().collect()
    }

    fn query_two(&self, c1: &str, c2: &str) -> Vec<usize> {
        if c1.is_empty() && c2.is_empty() {
            return Vec::new();
        }
        let mut hits = BTreeSet::new();
        for cand in [c1, c2] {
            if cand.is_empty() {
                continue;
            }
            if let Some(ex) = self.exact.get(cand) {
                for &idx in ex {
                    hits.insert(idx);
                }
            }
        }
        for (idx, pat) in &self.wild {
            if hits.contains(idx) {
                continue;
            }
            if (!c1.is_empty() && fnmatch_case(c1, pat))
                || (!c2.is_empty() && fnmatch_case(c2, pat))
            {
                hits.insert(*idx);
            }
        }
        hits.into_iter().collect()
    }
}

#[derive(Clone)]
pub(crate) struct BadgeOut {
    pub kind: &'static str,
    pub label: String,
    pub detail: String,
    pub value: String,
    pub line_ref: String,
}

#[inline]
pub(crate) fn format_py_g(v: f64) -> String {
    // Emulates Python `f"{v:g}"` for typical SDC float periods/delays (e.g., 1.25 -> "1.25", 2.0 -> "2")
    let abs = v.abs();
    if abs == 0.0 {
        return "0".to_string();
    }
    if !(1e-4..1e6).contains(&abs) {
        let s = format!("{v:.5e}");
        if let Some(ep) = s.find('e') {
            let mant = s[..ep].trim_end_matches('0').trim_end_matches('.');
            let exp_n: i32 = s[ep + 1..].parse().unwrap_or(0);
            return format!("{mant}e{exp_n:+03}");
        }
        return s;
    }
    // 6 significant digits
    let log10 = abs.log10().floor() as i32;
    let dec = (5 - log10).max(0) as usize;
    let s = format!("{v:.dec$}");
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

#[inline]
fn format_py_float(v: f64) -> String {
    if v.is_nan() {
        return "nan".to_string();
    }
    if v.is_infinite() {
        return if v.is_sign_negative() { "-inf" } else { "inf" }.to_string();
    }
    let abs = v.abs();
    if abs != 0.0 && !(1e-4..1e16).contains(&abs) {
        let s = format!("{v:e}");
        if let Some(ep) = s.find('e') {
            let mant = &s[..ep];
            let exp_n: i32 = s[ep + 1..].parse().unwrap_or(0);
            return format!("{mant}e{exp_n:+03}");
        }
        return s;
    }
    let s = format!("{v}");
    if s.contains('.') || s.contains('e') || s.contains('E') {
        s
    } else {
        format!("{s}.0")
    }
}

#[derive(Clone)]
pub(crate) struct IdxClock {
    pub name: String,
    pub period: Option<f64>,
    pub line_no: i32,
    pub source_file: String,
    pub targets: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct IdxGenClock {
    pub name: String,
    pub master_clock: String,
    pub divide_by: Option<i64>,
    pub multiply_by: Option<i64>,
    pub line_no: i32,
    pub source_file: String,
    pub targets: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct IdxCase {
    pub value: String,
    pub line_no: i32,
    pub source_file: String,
    pub targets: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct IdxDisable {
    pub from_pin: String,
    pub to_pin: String,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct IdxIoDelay {
    pub direction: String,
    pub clock: String,
    pub value: Option<f64>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct IdxException {
    pub kind: String,
    pub all_refs: Vec<(String, String)>, // (kind, pattern)
    pub from_patterns: Vec<String>,
    pub to_patterns: Vec<String>,
    pub line_no: i32,
    pub source_file: String,
}

#[derive(Clone)]
pub(crate) struct IdxClockGroup {
    pub groups: Vec<Vec<String>>,
}

#[pyclass]
pub struct RsSdcIndex {
    pub(crate) clocks: Vec<IdxClock>,
    pub(crate) gen_clocks: Vec<IdxGenClock>,
    pub(crate) cases: Vec<IdxCase>,
    pub(crate) disables: Vec<IdxDisable>,
    pub(crate) io_delays: Vec<IdxIoDelay>,
    pub(crate) exceptions: Vec<IdxException>,
    pub(crate) clock_groups: Vec<IdxClockGroup>,
    ca_lookup: TargetLookup,
    clk_lookup: TargetLookup,
    gclk_lookup: TargetLookup,
    dt_lookup: TargetLookup,
    io_lookup: TargetLookup,
}

impl RsSdcIndex {
    pub(crate) fn case_value_for_inner(&self, target_name: &str) -> (Option<i8>, Option<&IdxCase>) {
        let hits = self.ca_lookup.query(target_name);
        if hits.is_empty() {
            return (None, None);
        }
        let ca = &self.cases[hits[0]];
        let v = match ca.value.as_str() {
            "0" => Some(0),
            "1" => Some(1),
            _ => None,
        };
        (v, Some(ca))
    }

    pub(crate) fn clocks_defined_on_inner(&self, target_name: &str) -> Vec<&IdxClock> {
        self.clk_lookup
            .query(target_name)
            .into_iter()
            .map(|i| &self.clocks[i])
            .collect()
    }

    pub(crate) fn gen_clocks_defined_on_inner(&self, target_name: &str) -> Vec<&IdxGenClock> {
        self.gclk_lookup
            .query(target_name)
            .into_iter()
            .map(|i| &self.gen_clocks[i])
            .collect()
    }

    pub(crate) fn disable_timings_on_inner(
        &self,
        inst_name: &str,
        pin_name: Option<&str>,
    ) -> Vec<&IdxDisable> {
        let c1 = inst_name.trim().trim_start_matches('/');
        let c2_owned = match pin_name {
            Some(p) if !p.is_empty() => format!("{inst_name}/{p}")
                .trim()
                .trim_start_matches('/')
                .to_string(),
            _ => String::new(),
        };
        self.dt_lookup
            .query_two(c1, &c2_owned)
            .into_iter()
            .map(|i| &self.disables[i])
            .collect()
    }

    pub(crate) fn io_delays_on_inner(&self, target_name: &str) -> Vec<&IdxIoDelay> {
        self.io_lookup
            .query(target_name)
            .into_iter()
            .map(|i| &self.io_delays[i])
            .collect()
    }

    pub(crate) fn badges_for_object_inner(&self, name: &str, is_port: bool) -> Vec<BadgeOut> {
        let mut badges = Vec::new();
        for clk in self.clocks_defined_on_inner(name) {
            let pstr = match clk.period {
                Some(p) => format!("{}ns", format_py_g(p)),
                None => "?".to_string(),
            };
            let line_ref = if clk.line_no != 0 {
                format!("{}:{}", clk.source_file, clk.line_no)
            } else {
                String::new()
            };
            badges.push(BadgeOut {
                kind: "clock",
                label: format!("CLK {} ({pstr})", clk.name),
                detail: format!("create_clock -name {} -period {pstr}", clk.name),
                value: clk.name.clone(),
                line_ref,
            });
        }
        for gclk in self.gen_clocks_defined_on_inner(name) {
            let ratio = if let Some(d) = gclk.divide_by.filter(|&x| x != 0) {
                format!("/{d}")
            } else if let Some(m) = gclk.multiply_by.filter(|&x| x != 0) {
                format!("*{m}")
            } else {
                String::new()
            };
            let mc = if gclk.master_clock.is_empty() {
                "?"
            } else {
                gclk.master_clock.as_str()
            };
            let line_ref = if gclk.line_no != 0 {
                format!("{}:{}", gclk.source_file, gclk.line_no)
            } else {
                String::new()
            };
            badges.push(BadgeOut {
                kind: "generated_clock",
                label: format!("GEN {}{ratio}", gclk.name),
                detail: format!("create_generated_clock -name {} (master={mc}{ratio})", gclk.name),
                value: gclk.name.clone(),
                line_ref,
            });
        }
        let (_, ca_opt) = self.case_value_for_inner(name);
        if let Some(ca) = ca_opt {
            let line_ref = if ca.line_no != 0 {
                format!("{}:{}", ca.source_file, ca.line_no)
            } else {
                String::new()
            };
            badges.push(BadgeOut {
                kind: "case_analysis",
                label: format!("CASE={}", ca.value),
                detail: format!("set_case_analysis {} on {name}", ca.value),
                value: ca.value.clone(),
                line_ref,
            });
        }
        for dt in self.disable_timings_on_inner(name, None) {
            let arc = if !dt.from_pin.is_empty() || !dt.to_pin.is_empty() {
                format!("{}->{}", dt.from_pin, dt.to_pin)
            } else {
                "cell".to_string()
            };
            let line_ref = if dt.line_no != 0 {
                format!("{}:{}", dt.source_file, dt.line_no)
            } else {
                String::new()
            };
            badges.push(BadgeOut {
                kind: "disable_timing",
                label: format!("DISABLE ({arc})"),
                detail: format!("set_disable_timing {arc} on {name}"),
                value: arc,
                line_ref,
            });
        }
        if is_port {
            for iod in self.io_delays_on_inner(name) {
                let vstr = match iod.value {
                    Some(v) => format!("{}ns", format_py_g(v)),
                    None => "?".to_string(),
                };
                let ck = if iod.clock.is_empty() {
                    "?"
                } else {
                    iod.clock.as_str()
                };
                let line_ref = if iod.line_no != 0 {
                    format!("{}:{}", iod.source_file, iod.line_no)
                } else {
                    String::new()
                };
                badges.push(BadgeOut {
                    kind: "io_delay",
                    label: format!("{}_DLY {vstr} ({ck})", iod.direction.to_ascii_uppercase()),
                    detail: format!("set_{}_delay {vstr} -clock {ck}", iod.direction),
                    value: vstr,
                    line_ref,
                });
            }
        }
        badges
    }

    pub(crate) fn exceptions_touching_indices(
        &self,
        candidates: &[String],
        clock_names: &[String],
    ) -> Vec<usize> {
        let cands: Vec<&str> = candidates
            .iter()
            .map(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .collect();
        let clks: FxHashSet<&str> = clock_names.iter().map(|s| s.as_str()).collect();
        let mut out = Vec::new();
        for (idx, ex) in self.exceptions.iter().enumerate() {
            let mut hit = false;
            for (rkind, rpat) in &ex.all_refs {
                if rkind == "clock" && clks.iter().any(|cn| match_sdc_pattern(rpat, cn)) {
                    hit = true;
                    break;
                }
                if cands.iter().any(|c| match_sdc_pattern(rpat, c)) {
                    hit = true;
                    break;
                }
            }
            if hit {
                out.push(idx);
            }
        }
        out
    }

    pub(crate) fn clock_groups_for_indices(&self, clock_names: &FxHashSet<String>) -> Vec<usize> {
        if clock_names.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (idx, cg) in self.clock_groups.iter().enumerate() {
            let hit = cg.groups.iter().any(|grp| {
                grp.iter()
                    .any(|pat| clock_names.iter().any(|cn| match_sdc_pattern(pat, cn)))
            });
            if hit {
                out.push(idx);
            }
        }
        out
    }
}

type ClockRowIn = (String, Option<f64>, i32, String, Vec<String>);
type GenClockRowIn = (String, String, Option<i64>, Option<i64>, i32, String, Vec<String>);
type CaseRowIn = (String, i32, String, Vec<String>);
type DisableRowIn = (String, String, i32, String, Vec<String>);
type IoDelayRowIn = (String, String, Option<f64>, i32, String, Vec<String>);
type ExceptionRowIn = (String, Vec<(String, String)>, Vec<String>, Vec<String>, i32, String);
type ClockGroupRowIn = Vec<Vec<String>>;

#[pymethods]
impl RsSdcIndex {
    #[new]
    #[pyo3(signature = (clocks, gen_clocks, cases, disables, io_delays, exceptions, clock_groups))]
    fn new(
        clocks: Vec<ClockRowIn>,
        gen_clocks: Vec<GenClockRowIn>,
        cases: Vec<CaseRowIn>,
        disables: Vec<DisableRowIn>,
        io_delays: Vec<IoDelayRowIn>,
        exceptions: Vec<ExceptionRowIn>,
        clock_groups: Vec<ClockGroupRowIn>,
    ) -> Self {
        let ca_pats: Vec<Vec<String>> = cases.iter().map(|c| c.3.clone()).collect();
        let clk_pats: Vec<Vec<String>> = clocks.iter().map(|c| c.4.clone()).collect();
        let gclk_pats: Vec<Vec<String>> = gen_clocks.iter().map(|g| g.6.clone()).collect();
        let dt_pats: Vec<Vec<String>> = disables.iter().map(|d| d.4.clone()).collect();
        let io_pats: Vec<Vec<String>> = io_delays.iter().map(|d| d.5.clone()).collect();

        Self {
            clocks: clocks
                .into_iter()
                .map(|(name, period, line_no, source_file, targets)| IdxClock {
                    name,
                    period,
                    line_no,
                    source_file,
                    targets,
                })
                .collect(),
            gen_clocks: gen_clocks
                .into_iter()
                .map(
                    |(name, master_clock, divide_by, multiply_by, line_no, source_file, targets)| {
                        IdxGenClock {
                            name,
                            master_clock,
                            divide_by,
                            multiply_by,
                            line_no,
                            source_file,
                            targets,
                        }
                    },
                )
                .collect(),
            cases: cases
                .into_iter()
                .map(|(value, line_no, source_file, targets)| IdxCase {
                    value,
                    line_no,
                    source_file,
                    targets,
                })
                .collect(),
            disables: disables
                .into_iter()
                .map(|(from_pin, to_pin, line_no, source_file, _targets)| IdxDisable {
                    from_pin,
                    to_pin,
                    line_no,
                    source_file,
                })
                .collect(),
            io_delays: io_delays
                .into_iter()
                .map(|(direction, clock, value, line_no, source_file, _targets)| IdxIoDelay {
                    direction,
                    clock,
                    value,
                    line_no,
                    source_file,
                })
                .collect(),
            exceptions: exceptions
                .into_iter()
                .map(
                    |(kind, all_refs, from_patterns, to_patterns, line_no, source_file)| {
                        IdxException {
                            kind,
                            all_refs,
                            from_patterns,
                            to_patterns,
                            line_no,
                            source_file,
                        }
                    },
                )
                .collect(),
            clock_groups: clock_groups
                .into_iter()
                .map(|groups| IdxClockGroup { groups })
                .collect(),
            ca_lookup: TargetLookup::build(&ca_pats),
            clk_lookup: TargetLookup::build(&clk_pats),
            gclk_lookup: TargetLookup::build(&gclk_pats),
            dt_lookup: TargetLookup::build(&dt_pats),
            io_lookup: TargetLookup::build(&io_pats),
        }
    }

    fn case_index_for(&self, target_name: &str) -> Option<usize> {
        self.ca_lookup.query(target_name).into_iter().next()
    }

    fn clock_indices_for(&self, target_name: &str) -> Vec<usize> {
        self.clk_lookup.query(target_name)
    }

    fn gen_clock_indices_for(&self, target_name: &str) -> Vec<usize> {
        self.gclk_lookup.query(target_name)
    }

    #[pyo3(signature = (inst_name, pin_name = None))]
    fn disable_indices_for(&self, inst_name: &str, pin_name: Option<&str>) -> Vec<usize> {
        let c1 = inst_name.trim().trim_start_matches('/');
        let c2_owned = match pin_name {
            Some(p) if !p.is_empty() => format!("{inst_name}/{p}")
                .trim()
                .trim_start_matches('/')
                .to_string(),
            _ => String::new(),
        };
        self.dt_lookup.query_two(c1, &c2_owned)
    }

    fn io_delay_indices_for(&self, target_name: &str) -> Vec<usize> {
        self.io_lookup.query(target_name)
    }

    #[pyo3(signature = (candidates, clock_names = None))]
    fn exception_indices_touching(
        &self,
        py: Python<'_>,
        candidates: Vec<String>,
        clock_names: Option<Vec<String>>,
    ) -> Vec<usize> {
        let clks = clock_names.unwrap_or_default();
        py.allow_threads(|| self.exceptions_touching_indices(&candidates, &clks))
    }

    fn clock_group_indices_for(&self, py: Python<'_>, clock_names: Vec<String>) -> Vec<usize> {
        py.allow_threads(|| {
            let set: FxHashSet<String> = clock_names.into_iter().collect();
            self.clock_groups_for_indices(&set)
        })
    }

    #[pyo3(signature = (query, limit = 30))]
    fn search_rs<'py>(&self, py: Python<'py>, query: &str, limit: usize) -> PyResult<Py<PyList>> {
        let q = query.trim().to_lowercase();
        if q.is_empty() || limit == 0 {
            return Ok(PyList::empty(py).unbind());
        }
        let hits: Vec<(String, String, String, String)> = py.allow_threads(|| {
            let mut out = Vec::new();
            for c in &self.clocks {
                if c.name.to_lowercase().contains(&q)
                    || c.targets.iter().any(|t| t.to_lowercase().contains(&q))
                {
                    let p_str = match c.period {
                        Some(p) => format_py_float(p),
                        None => "None".to_string(),
                    };
                    let t_str = fmt_py_str_list(&c.targets);
                    out.push((
                        "sdc_clock".to_string(),
                        c.name.clone(),
                        format!("period={p_str}ns targets={t_str}"),
                        format!("{}:{}", c.source_file, c.line_no),
                    ));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
            for g in &self.gen_clocks {
                if g.name.to_lowercase().contains(&q)
                    || g.targets.iter().any(|t| t.to_lowercase().contains(&q))
                {
                    let d_str = match g.divide_by {
                        Some(d) => format!("{d}"),
                        None => "None".to_string(),
                    };
                    let t_str = fmt_py_str_list(&g.targets);
                    out.push((
                        "sdc_generated_clock".to_string(),
                        g.name.clone(),
                        format!("master={} div={d_str} targets={t_str}", g.master_clock),
                        format!("{}:{}", g.source_file, g.line_no),
                    ));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
            for ca in &self.cases {
                let tag = format!("case={}", ca.value);
                if ca.targets.iter().any(|t| t.to_lowercase().contains(&q)) || tag.contains(&q) {
                    let t_str = fmt_py_str_list(&ca.targets);
                    out.push((
                        "sdc_case_analysis".to_string(),
                        format!("CASE={}", ca.value),
                        format!("targets={t_str}"),
                        format!("{}:{}", ca.source_file, ca.line_no),
                    ));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
            for ex in &self.exceptions {
                if ex.kind.to_lowercase().contains(&q)
                    || ex.all_refs.iter().any(|(_, p)| p.to_lowercase().contains(&q))
                {
                    let f_str = fmt_py_str_list(&ex.from_patterns);
                    let to_str = fmt_py_str_list(&ex.to_patterns);
                    out.push((
                        format!("sdc_{}", ex.kind),
                        ex.kind.clone(),
                        format!("from={f_str} to={to_str}"),
                        format!("{}:{}", ex.source_file, ex.line_no),
                    ));
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
            out
        });

        let py_out = PyList::empty(py);
        for (kind, name, detail, line_ref) in hits {
            let d = PyDict::new(py);
            d.set_item("kind", kind)?;
            d.set_item("name", name)?;
            d.set_item("detail", detail)?;
            d.set_item("line_ref", line_ref)?;
            py_out.append(d)?;
        }
        Ok(py_out.unbind())
    }
}

fn fmt_py_str_list(items: &[String]) -> String {
    let mut s = String::from("[");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            s.push_str(", ");
        }
        s.push('\'');
        for ch in item.chars() {
            if ch == '\'' || ch == '\\' {
                s.push('\\');
            }
            s.push(ch);
        }
        s.push('\'');
    }
    s.push(']');
    s
}
