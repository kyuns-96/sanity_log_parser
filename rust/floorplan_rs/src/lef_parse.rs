use memchr::memmem;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList, PyTuple};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::path::Path;

use crate::util::{
    build_pool, eq_ignore_ascii_case, parse_f64_ascii, read_file_bytes_maybe_gz, round3, round5,
    strip_hash_comments, trim_ascii, unescape_def_bytes,
};

const PIN_DIR_INPUT: u8 = 0;
const PIN_DIR_OUTPUT: u8 = 1;
const PIN_DIR_INOUT: u8 = 2;
const PIN_DIR_FEEDTHRU: u8 = 3;

const PIN_USE_SIGNAL: u8 = 0;
const PIN_USE_CLOCK: u8 = 1;
const PIN_USE_ANALOG: u8 = 2;
const PIN_USE_OTHER: u8 = 3;

type RectF = (f64, f64, f64, f64);
type PolyF = Vec<(f64, f64)>;
type LayerGeom = (String, Vec<RectF>, Vec<PolyF>);
type PinShapeRow = (String, u8, u8, Vec<LayerGeom>);

struct ParsedMacro {
    name: String,
    mclass: String,
    msub: String,
    width: f64,
    height: f64,
    units_dbu: f64,
    origin: Option<(f64, f64)>,
    has_explicit_origin: bool,
    obs_body: Option<Vec<u8>>,
    has_sig_pins: bool,
    output_pins: Vec<String>,
    input_pins: Vec<String>,
    cell_kind: &'static str,
    is_sequential: bool,
    pin_centers: Vec<(String, f64, f64, String)>,
    pin_shapes: Vec<PinShapeRow>,
}

#[inline]
fn is_line_indent(data: &[u8], pos: usize, floor: usize) -> bool {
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

fn find_named_end(data: &[u8], name: &[u8], start: usize, limit: usize) -> Option<(usize, usize)> {
    let mut needle = Vec::with_capacity(4 + name.len());
    needle.extend_from_slice(b"END ");
    needle.extend_from_slice(name);
    let finder = memmem::Finder::new(&needle);
    let mut pos = start;
    while pos < limit {
        if let Some(rel) = finder.find(&data[pos..limit]) {
            let ep = pos + rel;
            let after = ep + needle.len();
            let trail_ok =
                after >= limit || matches!(data[after], b' ' | b'\t' | b'\n' | b'\r' | b';');
            if trail_ok && is_line_indent(data, ep, start.saturating_sub(1)) {
                return Some((ep, after));
            }
            pos = ep + needle.len();
        } else {
            break;
        }
    }
    // Case-insensitive / multi-whitespace line scan fallback
    let mut p = start;
    while p < limit {
        let nl = memchr::memchr(b'\n', &data[p..limit])
            .map(|r| p + r)
            .unwrap_or(limit);
        let line = &data[p..nl];
        let mut i = 0usize;
        while i < line.len() && (line[i] == b' ' || line[i] == b'\t') {
            i += 1;
        }
        if i + 3 <= line.len() && eq_ignore_ascii_case(&line[i..i + 3], b"END") {
            let mut j = i + 3;
            if j < line.len() && (line[j] == b' ' || line[j] == b'\t') {
                while j < line.len() && (line[j] == b' ' || line[j] == b'\t') {
                    j += 1;
                }
                let ns = j;
                while j < line.len()
                    && !matches!(line[j], b' ' | b'\t' | b'\r' | b';')
                {
                    j += 1;
                }
                if eq_ignore_ascii_case(&line[ns..j], name) {
                    return Some((p + i, p + j));
                }
            }
        }
        p = if nl < limit { nl + 1 } else { limit };
    }
    None
}

fn find_pin_end(data: &[u8], name: &[u8], start: usize, limit: usize) -> Option<(usize, usize)> {
    let mut needle = Vec::with_capacity(4 + name.len());
    needle.extend_from_slice(b"END ");
    needle.extend_from_slice(name);
    let finder = memmem::Finder::new(&needle);
    let mut pos = start;
    while pos < limit {
        if let Some(rel) = finder.find(&data[pos..limit]) {
            let ep = pos + rel;
            let lead_ok =
                ep == start || matches!(data[ep - 1], b' ' | b'\t' | b'\n' | b'\r');
            let after = ep + needle.len();
            let trail_ok =
                after >= limit || matches!(data[after], b' ' | b'\t' | b'\n' | b'\r' | b';');
            if lead_ok && trail_ok {
                return Some((ep, after));
            }
            pos = ep + needle.len();
        } else {
            break;
        }
    }
    None
}

fn is_seq_clk_pin_upper(u: &[u8]) -> bool {
    matches!(u, b"CP" | b"CK" | b"CLK" | b"CPN" | b"CKN" | b"CLKN")
}

fn is_ff_data_pin_upper(u: &[u8]) -> bool {
    if matches!(u, b"D" | b"DI" | b"DIN" | b"DA" | b"DB" | b"D0" | b"D1" | b"D0_0") {
        return true;
    }
    u.len() >= 2 && u[0] == b'D' && (u[1].is_ascii_digit() || u[1] == b'[')
}

fn is_ff_q_pin_upper(u: &[u8]) -> bool {
    if matches!(
        u,
        b"Q" | b"QN" | b"QB" | b"Q_N" | b"QA" | b"Q0" | b"Q1" | b"QN0" | b"QN1"
    ) {
        return true;
    }
    if u.len() >= 2 && u[0] == b'Q' && (u[1].is_ascii_digit() || u[1] == b'[') {
        return true;
    }
    u.starts_with(b"QN[") || u.starts_with(b"QB[")
}

fn parse_lef_units_dbu(header: &[u8]) -> f64 {
    let mut pos = 0usize;
    while pos < header.len() {
        let nl = memchr::memchr(b'\n', &header[pos..])
            .map(|r| pos + r)
            .unwrap_or(header.len());
        let line = trim_ascii(&header[pos..nl]);
        pos = if nl < header.len() { nl + 1 } else { header.len() };
        if line.len() < 16 {
            continue;
        }
        let toks: Vec<&[u8]> = line
            .split(|&b| b.is_ascii_whitespace() || b == b';')
            .filter(|t| !t.is_empty())
            .collect();
        for i in 0..toks.len().saturating_sub(2) {
            if eq_ignore_ascii_case(toks[i], b"DATABASE")
                && eq_ignore_ascii_case(toks[i + 1], b"MICRONS")
            {
                if let Some(v) = parse_f64_ascii(toks[i + 2]) {
                    if v > 0.0 {
                        return v;
                    }
                }
            }
        }
    }
    1000.0
}

fn parse_port_geometries(
    body: &[u8],
    ox: f64,
    oy: f64,
    layers_map: &mut FxHashMap<String, (Vec<RectF>, Vec<PolyF>)>,
    layer_order: &mut Vec<String>,
) {
    let mut cur_layer: Option<String> = None;
    let mut pos = 0usize;
    while pos < body.len() {
        let semi = memchr::memchr(b';', &body[pos..])
            .map(|r| pos + r)
            .unwrap_or(body.len());
        let stmt = trim_ascii(&body[pos..semi]);
        pos = if semi < body.len() { semi + 1 } else { body.len() };
        if stmt.is_empty() {
            continue;
        }
        let mut toks = stmt.split(|&b| b.is_ascii_whitespace()).filter(|t| !t.is_empty());
        let first = match toks.next() {
            Some(t) => t,
            None => continue,
        };
        if eq_ignore_ascii_case(first, b"LAYER") {
            if let Some(ln) = toks.next() {
                let s = String::from_utf8_lossy(ln).to_string();
                if !layers_map.contains_key(&s) {
                    layer_order.push(s.clone());
                    layers_map.insert(s.clone(), (Vec::new(), Vec::new()));
                }
                cur_layer = Some(s);
            }
        } else if eq_ignore_ascii_case(first, b"RECT") {
            let Some(ref lname) = cur_layer else {
                continue;
            };
            let rest: Vec<&[u8]> = toks.collect();
            let mut idx = 0usize;
            while idx < rest.len() {
                if idx + 1 < rest.len() && eq_ignore_ascii_case(rest[idx], b"MASK") {
                    idx += 2;
                } else if eq_ignore_ascii_case(rest[idx], b"ITERATE") {
                    idx += 1;
                } else {
                    break;
                }
            }
            if idx + 3 < rest.len() {
                if let (Some(x1), Some(y1), Some(x2), Some(y2)) = (
                    parse_f64_ascii(rest[idx]),
                    parse_f64_ascii(rest[idx + 1]),
                    parse_f64_ascii(rest[idx + 2]),
                    parse_f64_ascii(rest[idx + 3]),
                ) {
                    idx += 4;
                    let (mut nx_rep, mut ny_rep, mut sdx, mut sdy) = (1usize, 1usize, 0.0f64, 0.0f64);
                    if idx + 6 < rest.len()
                        && eq_ignore_ascii_case(rest[idx], b"DO")
                        && eq_ignore_ascii_case(rest[idx + 2], b"BY")
                        && eq_ignore_ascii_case(rest[idx + 4], b"STEP")
                    {
                        if let (Some(nx), Some(ny), Some(dx), Some(dy)) = (
                            crate::util::parse_i64_ascii(rest[idx + 1]),
                            crate::util::parse_i64_ascii(rest[idx + 3]),
                            parse_f64_ascii(rest[idx + 5]),
                            parse_f64_ascii(rest[idx + 6]),
                        ) {
                            nx_rep = (nx.clamp(1, 64)) as usize;
                            ny_rep = (ny.clamp(1, 64)) as usize;
                            sdx = dx;
                            sdy = dy;
                        }
                    }
                    let entry = layers_map.get_mut(lname).unwrap();
                    let rx0 = (x1 + ox).min(x2 + ox);
                    let rx1 = (x1 + ox).max(x2 + ox);
                    let ry0 = (y1 + oy).min(y2 + oy);
                    let ry1 = (y1 + oy).max(y2 + oy);
                    if entry.0.len() + nx_rep * ny_rep <= 2048 {
                        for ix_r in 0..nx_rep {
                            let dx_r = (ix_r as f64) * sdx;
                            for iy_r in 0..ny_rep {
                                let dy_r = (iy_r as f64) * sdy;
                                entry.0.push((
                                    round5(rx0 + dx_r),
                                    round5(ry0 + dy_r),
                                    round5(rx1 + dx_r),
                                    round5(ry1 + dy_r),
                                ));
                            }
                        }
                    }
                }
            }
        } else if eq_ignore_ascii_case(first, b"POLYGON") {
            let Some(ref lname) = cur_layer else {
                continue;
            };
            let rest: Vec<&[u8]> = toks.collect();
            let mut idx = 0usize;
            while idx < rest.len() {
                if idx + 1 < rest.len() && eq_ignore_ascii_case(rest[idx], b"MASK") {
                    idx += 2;
                } else if eq_ignore_ascii_case(rest[idx], b"ITERATE") {
                    idx += 1;
                } else {
                    break;
                }
            }
            let mut pts = Vec::new();
            while idx + 1 < rest.len() {
                if eq_ignore_ascii_case(rest[idx], b"DO") {
                    break;
                }
                if let (Some(px), Some(py)) =
                    (parse_f64_ascii(rest[idx]), parse_f64_ascii(rest[idx + 1]))
                {
                    pts.push((px + ox, py + oy));
                    idx += 2;
                } else {
                    break;
                }
            }
            if pts.len() >= 3 {
                let (mut nx_rep, mut ny_rep, mut sdx, mut sdy) = (1usize, 1usize, 0.0f64, 0.0f64);
                if idx + 6 < rest.len()
                    && eq_ignore_ascii_case(rest[idx], b"DO")
                    && eq_ignore_ascii_case(rest[idx + 2], b"BY")
                    && eq_ignore_ascii_case(rest[idx + 4], b"STEP")
                {
                    if let (Some(nx), Some(ny), Some(dx), Some(dy)) = (
                        crate::util::parse_i64_ascii(rest[idx + 1]),
                        crate::util::parse_i64_ascii(rest[idx + 3]),
                        parse_f64_ascii(rest[idx + 5]),
                        parse_f64_ascii(rest[idx + 6]),
                    ) {
                        nx_rep = (nx.clamp(1, 16)) as usize;
                        ny_rep = (ny.clamp(1, 16)) as usize;
                        sdx = dx;
                        sdy = dy;
                    }
                }
                let entry = layers_map.get_mut(lname).unwrap();
                if entry.1.len() + nx_rep * ny_rep <= 256 {
                    for ix_r in 0..nx_rep {
                        let dx_r = (ix_r as f64) * sdx;
                        for iy_r in 0..ny_rep {
                            let dy_r = (iy_r as f64) * sdy;
                            entry.1.push(
                                pts.iter()
                                    .map(|&(px, py)| (round5(px + dx_r), round5(py + dy_r)))
                                    .collect(),
                            );
                        }
                    }
                }
            }
        }
    }
}

fn extract_pin_ports_geometry(pin_body: &[u8], ox: f64, oy: f64) -> Vec<LayerGeom> {
    if memmem::find(pin_body, b"PORT").is_none() && memmem::find(pin_body, b"port").is_none() {
        return Vec::new();
    }
    let mut layers_map: FxHashMap<String, (Vec<RectF>, Vec<PolyF>)> = FxHashMap::default();
    let mut layer_order: Vec<String> = Vec::new();
    let mut pos = 0usize;
    let n = pin_body.len();
    while pos < n {
        let nl = memchr::memchr(b'\n', &pin_body[pos..n])
            .map(|r| pos + r)
            .unwrap_or(n);
        let line = trim_ascii(&pin_body[pos..nl]);
        let next_line = if nl < n { nl + 1 } else { n };
        if line.len() >= 4
            && eq_ignore_ascii_case(&line[..4], b"PORT")
            && (line.len() == 4 || line[4].is_ascii_whitespace())
        {
            let port_start = next_line;
            let mut p = port_start;
            let mut port_end = n;
            while p < n {
                let pnl = memchr::memchr(b'\n', &pin_body[p..n])
                    .map(|r| p + r)
                    .unwrap_or(n);
                let pline = trim_ascii(&pin_body[p..pnl]);
                if eq_ignore_ascii_case(pline, b"END") || eq_ignore_ascii_case(pline, b"END;") {
                    port_end = p;
                    pos = if pnl < n { pnl + 1 } else { n };
                    break;
                }
                p = if pnl < n { pnl + 1 } else { n };
            }
            if port_end == n {
                pos = n;
            }
            parse_port_geometries(&pin_body[port_start..port_end], ox, oy, &mut layers_map, &mut layer_order);
        } else {
            pos = next_line;
        }
    }
    let mut out = Vec::with_capacity(layer_order.len());
    for ln in layer_order {
        if let Some((r, p)) = layers_map.remove(&ln) {
            if !r.is_empty() || !p.is_empty() {
                out.push((ln, r, p));
            }
        }
    }
    out
}

fn extract_pin_center_fast(pin_body: &[u8], ox: f64, oy: f64) -> Option<(f64, f64)> {
    let port_pos = memmem::find(pin_body, b"PORT")
        .or_else(|| memmem::find(pin_body, b"port"))?;
    let slice = &pin_body[port_pos..(port_pos + 16384).min(pin_body.len())];
    let mut pos = 0usize;
    while pos < slice.len() {
        let semi = memchr::memchr(b';', &slice[pos..])
            .map(|r| pos + r)
            .unwrap_or(slice.len());
        let stmt = trim_ascii(&slice[pos..semi]);
        pos = if semi < slice.len() { semi + 1 } else { slice.len() };
        let toks: Vec<&[u8]> = stmt
            .split(|&b| b.is_ascii_whitespace())
            .filter(|t| !t.is_empty())
            .collect();
        if toks.is_empty() {
            continue;
        }
        if eq_ignore_ascii_case(toks[0], b"RECT") {
            let mut idx = 1usize;
            while idx < toks.len() {
                if idx + 1 < toks.len() && eq_ignore_ascii_case(toks[idx], b"MASK") {
                    idx += 2;
                } else if eq_ignore_ascii_case(toks[idx], b"ITERATE") {
                    idx += 1;
                } else {
                    break;
                }
            }
            if idx + 3 < toks.len() {
                if let (Some(x1), Some(y1), Some(x2), Some(y2)) = (
                    parse_f64_ascii(toks[idx]),
                    parse_f64_ascii(toks[idx + 1]),
                    parse_f64_ascii(toks[idx + 2]),
                    parse_f64_ascii(toks[idx + 3]),
                ) {
                    return Some((round3(0.5 * (x1 + x2) + ox), round3(0.5 * (y1 + y2) + oy)));
                }
            }
        } else if eq_ignore_ascii_case(toks[0], b"POLYGON") {
            let mut idx = 1usize;
            while idx < toks.len() {
                if idx + 1 < toks.len() && eq_ignore_ascii_case(toks[idx], b"MASK") {
                    idx += 2;
                } else if eq_ignore_ascii_case(toks[idx], b"ITERATE") {
                    idx += 1;
                } else {
                    break;
                }
            }
            let mut sx = 0.0f64;
            let mut sy = 0.0f64;
            let mut cnt = 0usize;
            while idx + 1 < toks.len() {
                if eq_ignore_ascii_case(toks[idx], b"DO") {
                    break;
                }
                if let (Some(px), Some(py)) = (parse_f64_ascii(toks[idx]), parse_f64_ascii(toks[idx + 1])) {
                    sx += px + ox;
                    sy += py + oy;
                    cnt += 1;
                    idx += 2;
                } else {
                    break;
                }
            }
            if cnt >= 2 {
                return Some((round3(sx / cnt as f64), round3(sy / cnt as f64)));
            }
        }
    }
    None
}

fn parse_macro_header_fields(hdr: &[u8]) -> (f64, f64, String, String, f64, f64, bool) {
    let mut width = 0.0f64;
    let mut height = 0.0f64;
    let mut mclass = String::from("CORE");
    let mut msub = String::new();
    let mut seen_class = false;
    let mut ox = 0.0f64;
    let mut oy = 0.0f64;
    let mut has_explicit_origin = false;
    let mut p = 0usize;
    while p < hdr.len() {
        let nl = memchr::memchr(b'\n', &hdr[p..])
            .map(|r| p + r)
            .unwrap_or(hdr.len());
        let line = trim_ascii(&hdr[p..nl]);
        p = if nl < hdr.len() { nl + 1 } else { hdr.len() };
        if line.len() < 3 || line[0] == b'#' {
            continue;
        }
        let toks: Vec<&[u8]> = line
            .split(|&b| b.is_ascii_whitespace() || b == b';')
            .filter(|t| !t.is_empty())
            .collect();
        if toks.is_empty() {
            continue;
        }
        // Stop before PIN / OBS sections so PORT `CLASS NONE ;` never overwrites MACRO CLASS
        if eq_ignore_ascii_case(toks[0], b"PIN") || eq_ignore_ascii_case(toks[0], b"OBS") {
            break;
        }
        if width == 0.0
            && toks.len() >= 4
            && eq_ignore_ascii_case(toks[0], b"SIZE")
            && eq_ignore_ascii_case(toks[2], b"BY")
        {
            if let (Some(w), Some(h)) = (parse_f64_ascii(toks[1]), parse_f64_ascii(toks[3])) {
                width = w;
                height = h;
            }
        } else if !seen_class && toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"CLASS") {
            seen_class = true;
            mclass = String::from_utf8_lossy(toks[1]).to_ascii_uppercase();
            msub = if toks.len() >= 3 {
                String::from_utf8_lossy(toks[2]).to_ascii_uppercase()
            } else {
                String::new()
            };
        } else if !has_explicit_origin && toks.len() >= 3 && eq_ignore_ascii_case(toks[0], b"ORIGIN") {
            if let (Some(x), Some(y)) = (parse_f64_ascii(toks[1]), parse_f64_ascii(toks[2])) {
                ox = x;
                oy = y;
                has_explicit_origin = true;
            }
        }
    }
    (width, height, mclass, msub, ox, oy, has_explicit_origin)
}

fn parse_single_macro(
    name: String,
    body: &[u8],
    units_dbu: f64,
    extract_pin_shapes: bool,
) -> Option<ParsedMacro> {
    let probe_end = body.len().min(8192);
    let (mut width, mut height, mut mclass, mut msub, mut ox, mut oy, mut has_explicit_origin) =
        parse_macro_header_fields(&body[..probe_end]);
    if width <= 0.0 && probe_end < body.len() {
        (width, height, mclass, msub, ox, oy, has_explicit_origin) = parse_macro_header_fields(body);
    }
    if width <= 0.0 || height <= 0.0 {
        return None;
    }

    let is_candidate_macro = matches!(mclass.as_str(), "BLOCK" | "RING" | "COVER" | "PAD")
        || (width.min(height) >= 5.0 && (width * height) >= 25.0)
        || memmem::find(body, b"OVERLAP").is_some()
        || memmem::find(body, b"overlap").is_some();

    let obs_body = if is_candidate_macro
        && (memmem::find(body, b"OBS").is_some() || memmem::find(body, b"obs").is_some())
    {
        Some(body.to_vec())
    } else {
        None
    };

    // Parse PIN blocks
    let mut output_pins = Vec::new();
    let mut input_pins = Vec::new();
    let mut seen_out: FxHashSet<String> = FxHashSet::default();
    let mut seen_in: FxHashSet<String> = FxHashSet::default();
    let mut seen_shape: FxHashSet<String> = FxHashSet::default();
    let mut seen_center: FxHashSet<String> = FxHashSet::default();
    let mut pin_centers: Vec<(String, f64, f64, String)> = Vec::new();
    let mut pin_shapes: Vec<PinShapeRow> = Vec::new();

    let mut has_signal_pins = false;
    let mut has_clk = false;
    let mut has_true_clk_pin = false;
    let mut has_d = false;
    let mut has_q_out = false;
    let mut has_g = false;
    let mut has_te = false;
    let mut has_gclk_out = false;

    let mut pos = 0usize;
    let blen = body.len();
    while pos < blen {
        let nl = memchr::memchr(b'\n', &body[pos..blen])
            .map(|r| pos + r)
            .unwrap_or(blen);
        let line = trim_ascii(&body[pos..nl]);
        let next_pos = if nl < blen { nl + 1 } else { blen };
        if line.len() >= 4
            && eq_ignore_ascii_case(&line[..3], b"PIN")
            && (line[3] == b' ' || line[3] == b'\t')
        {
            let rest = trim_ascii(&line[3..]);
            let mut ne = 0usize;
            while ne < rest.len() && !matches!(rest[ne], b' ' | b'\t' | b';' | b'\r') {
                ne += 1;
            }
            if ne == 0 {
                pos = next_pos;
                continue;
            }
            let raw_pname = &rest[..ne];
            let p_start = next_pos;
            let (p_end, after_pin) = match find_pin_end(body, raw_pname, p_start, blen) {
                Some((pe, ae)) => (pe, ae),
                None => {
                    // Find next top-level PIN or OBS
                    let mut scan = p_start;
                    let mut found_end = blen;
                    while scan < blen {
                        let snl = memchr::memchr(b'\n', &body[scan..blen])
                            .map(|r| scan + r)
                            .unwrap_or(blen);
                        let sl = trim_ascii(&body[scan..snl]);
                        if (sl.len() >= 4
                            && eq_ignore_ascii_case(&sl[..3], b"PIN")
                            && (sl[3] == b' ' || sl[3] == b'\t'))
                            || eq_ignore_ascii_case(sl, b"OBS")
                        {
                            found_end = scan;
                            break;
                        }
                        scan = if snl < blen { snl + 1 } else { blen };
                    }
                    (found_end, found_end)
                }
            };
            let pin_slice = &body[p_start..p_end];

            // Extract DIRECTION and USE from pin lines outside PORT ... END blocks (LEF 5.8 allows them after PORT)
            let mut dir_up: Vec<u8> = Vec::new();
            let mut use_up: Vec<u8> = Vec::new();
            let mut pp = 0usize;
            let mut in_port = false;
            while pp < pin_slice.len() {
                let pnl = memchr::memchr(b'\n', &pin_slice[pp..])
                    .map(|r| pp + r)
                    .unwrap_or(pin_slice.len());
                let pl = trim_ascii(&pin_slice[pp..pnl]);
                pp = if pnl < pin_slice.len() { pnl + 1 } else { pin_slice.len() };
                if pl.is_empty() || pl[0] == b'#' {
                    continue;
                }
                if in_port {
                    if eq_ignore_ascii_case(pl, b"END") || eq_ignore_ascii_case(pl, b"END;") {
                        in_port = false;
                    }
                    continue;
                }
                if pl.len() >= 4
                    && eq_ignore_ascii_case(&pl[..4], b"PORT")
                    && (pl.len() == 4 || pl[4].is_ascii_whitespace())
                {
                    if !dir_up.is_empty() && !use_up.is_empty() {
                        break;
                    }
                    in_port = true;
                    continue;
                }
                let toks: Vec<&[u8]> = pl
                    .split(|&b| b.is_ascii_whitespace() || b == b';')
                    .filter(|t| !t.is_empty())
                    .collect();
                if toks.len() >= 2 {
                    if dir_up.is_empty() && eq_ignore_ascii_case(toks[0], b"DIRECTION") {
                        dir_up = toks[1].to_ascii_uppercase();
                    } else if use_up.is_empty() && eq_ignore_ascii_case(toks[0], b"USE") {
                        use_up = toks[1].to_ascii_uppercase();
                    }
                }
            }

            // Skip POWER/GROUND pins
            if matches!(use_up.as_slice(), b"POWER" | b"GROUND") {
                pos = after_pin;
                continue;
            }
            if matches!(
                dir_up.as_slice(),
                b"INPUT" | b"OUTPUT" | b"INOUT" | b"FEEDTHRU"
            ) {
                has_signal_pins = true;
            }
            let clean_pname = unescape_def_bytes(raw_pname);
            let p_up = clean_pname.to_ascii_uppercase();
            let p_str = String::from_utf8_lossy(&clean_pname).into_owned();
            let dir_str = if dir_up.is_empty() {
                "INOUT".to_string()
            } else {
                String::from_utf8_lossy(&dir_up).into_owned()
            };
            let dir_code = match dir_up.as_slice() {
                b"INPUT" => PIN_DIR_INPUT,
                b"OUTPUT" => PIN_DIR_OUTPUT,
                b"FEEDTHRU" => PIN_DIR_FEEDTHRU,
                _ => PIN_DIR_INOUT,
            };
            let use_code = match use_up.as_slice() {
                b"CLOCK" => PIN_USE_CLOCK,
                b"ANALOG" => PIN_USE_ANALOG,
                b"" | b"SIGNAL" => PIN_USE_SIGNAL,
                _ => PIN_USE_OTHER,
            };

            if extract_pin_shapes && !seen_shape.contains(&p_str) && pin_shapes.len() < 20_000 {
                let lg = extract_pin_ports_geometry(pin_slice, ox, oy);
                if !lg.is_empty() {
                    if is_candidate_macro && !seen_center.contains(&p_str) && pin_centers.len() < 20_000 {
                        if let Some(first_rect) = lg[0].1.first() {
                            seen_center.insert(p_str.clone());
                            pin_centers.push((
                                p_str.clone(),
                                round3(0.5 * (first_rect.0 + first_rect.2)),
                                round3(0.5 * (first_rect.1 + first_rect.3)),
                                dir_str.clone(),
                            ));
                        } else if let Some(first_poly) = lg[0].2.first() {
                            if !first_poly.is_empty() {
                                let sx: f64 = first_poly.iter().map(|pt| pt.0).sum();
                                let sy: f64 = first_poly.iter().map(|pt| pt.1).sum();
                                seen_center.insert(p_str.clone());
                                pin_centers.push((
                                    p_str.clone(),
                                    round3(sx / first_poly.len() as f64),
                                    round3(sy / first_poly.len() as f64),
                                    dir_str.clone(),
                                ));
                            }
                        }
                    }
                    seen_shape.insert(p_str.clone());
                    pin_shapes.push((p_str.clone(), dir_code, use_code, lg));
                }
            } else if is_candidate_macro && !seen_center.contains(&p_str) && pin_centers.len() < 20_000 {
                if let Some((cx, cy)) = extract_pin_center_fast(pin_slice, ox, oy) {
                    seen_center.insert(p_str.clone());
                    pin_centers.push((p_str.clone(), cx, cy, dir_str.clone()));
                }
            }

            if dir_up.as_slice() == b"OUTPUT" {
                if seen_out.insert(p_str.clone()) {
                    output_pins.push(p_str);
                }
                if is_ff_q_pin_upper(&p_up) {
                    has_q_out = true;
                } else if matches!(
                    p_up.as_slice(),
                    b"GCLK" | b"ECK" | b"QCK" | b"CLKO" | b"CLKOUT"
                ) {
                    has_gclk_out = true;
                }
            } else {
                if dir_up.is_empty()
                    || matches!(dir_up.as_slice(), b"INPUT" | b"INOUT" | b"FEEDTHRU")
                {
                    if seen_in.insert(p_str.clone()) {
                        input_pins.push(p_str);
                    }
                }
                if dir_up.is_empty() || dir_up.as_slice() == b"INPUT" {
                    if is_seq_clk_pin_upper(&p_up) {
                        has_clk = true;
                        has_true_clk_pin = true;
                    } else if matches!(
                        p_up.as_slice(),
                        b"G" | b"GN" | b"GATE" | b"LE" | b"EN" | b"E" | b"ENA"
                    ) {
                        has_g = true;
                        if use_up.as_slice() == b"CLOCK" {
                            has_clk = true;
                        }
                    } else if use_up.as_slice() == b"CLOCK" {
                        has_clk = true;
                        has_true_clk_pin = true;
                    } else if is_ff_data_pin_upper(&p_up) {
                        has_d = true;
                    } else if matches!(p_up.as_slice(), b"TE" | b"SE" | b"TEST_EN") {
                        has_te = true;
                    }
                }
            }
            pos = after_pin;
        } else {
            pos = next_pos;
        }
    }

    let is_icg_pins = has_true_clk_pin
        && !has_d
        && (has_gclk_out || (has_g && has_te) || (has_g && has_q_out));
    let is_ff_pins = !is_icg_pins && has_true_clk_pin && (has_d || has_q_out);
    let is_lat_pins = !is_icg_pins && !has_true_clk_pin && has_d && has_g && has_q_out;
    let is_sequential = has_clk || is_ff_pins || is_lat_pins;
    let cell_kind = if is_ff_pins {
        "ff"
    } else if is_lat_pins {
        "lat"
    } else {
        "std"
    };

    Some(ParsedMacro {
        name,
        mclass,
        msub,
        width,
        height,
        units_dbu,
        origin: if ox != 0.0 || oy != 0.0 {
            Some((ox, oy))
        } else {
            None
        },
        has_explicit_origin,
        obs_body,
        has_sig_pins: has_signal_pins,
        output_pins,
        input_pins,
        cell_kind,
        is_sequential,
        pin_centers,
        pin_shapes,
    })
}

#[pyfunction]
#[pyo3(signature = (lef_paths, extract_pin_shapes, num_threads))]
pub fn parse_lef_macros_rs<'py>(
    py: Python<'py>,
    lef_paths: Vec<String>,
    extract_pin_shapes: bool,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let parsed_all: Vec<ParsedMacro> = py
        .allow_threads(|| -> Result<Vec<ParsedMacro>, String> {
            let pool = build_pool(num_threads)?;
            let mut results: Vec<ParsedMacro> = Vec::new();
            for p_str in &lef_paths {
                let p = Path::new(p_str);
                if !p.is_file() {
                    continue;
                }
                let raw = read_file_bytes_maybe_gz(p)?;
                let stripped = strip_hash_comments(&raw);
                let data: &[u8] = &stripped;
                let n = data.len();
                let first_macro = memmem::find(data, b"MACRO ").unwrap_or(n.min(65536));
                let units_dbu = parse_lef_units_dbu(&data[..first_macro.min(65536)]);

                // Collect all MACRO (name, body_start, body_end) spans in a fast single scan
                let mut macro_spans: Vec<(String, usize, usize)> = Vec::new();
                let mut pos = 0usize;
                while pos < n {
                    let nl = memchr::memchr(b'\n', &data[pos..n])
                        .map(|r| pos + r)
                        .unwrap_or(n);
                    let line = trim_ascii(&data[pos..nl]);
                    let next_pos = if nl < n { nl + 1 } else { n };
                    if line.len() >= 19 && eq_ignore_ascii_case(&line[..19], b"PROPERTYDEFINITIONS") {
                        if let Some((_, ae)) = find_named_end(data, b"PROPERTYDEFINITIONS", next_pos, n) {
                            pos = ae;
                            continue;
                        }
                    } else if line.len() >= 6
                        && eq_ignore_ascii_case(&line[..5], b"MACRO")
                        && (line[5] == b' ' || line[5] == b'\t')
                    {
                        let rest = trim_ascii(&line[5..]);
                        let mut ne = 0usize;
                        while ne < rest.len() && !matches!(rest[ne], b' ' | b'\t' | b';' | b'\r') {
                            ne += 1;
                        }
                        if ne > 0 {
                            let name_b = &rest[..ne];
                            let body_start = next_pos;
                            if let Some((end_pos, after_end)) = find_named_end(data, name_b, body_start, n) {
                                macro_spans.push((
                                    String::from_utf8_lossy(name_b).into_owned(),
                                    body_start,
                                    end_pos,
                                ));
                                pos = after_end;
                                continue;
                            }
                        }
                    }
                    pos = next_pos;
                }

                let file_macros: Vec<ParsedMacro> = pool.install(|| {
                    macro_spans
                        .par_iter()
                        .filter_map(|(mname, bs, be)| {
                            parse_single_macro(
                                mname.clone(),
                                &data[*bs..*be],
                                units_dbu,
                                extract_pin_shapes,
                            )
                        })
                        .collect()
                });
                results.extend(file_macros);
            }
            Ok(results)
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    for m in parsed_all {
        let entry = PyDict::new(py);
        entry.set_item("class", m.mclass)?;
        entry.set_item("subclass", m.msub)?;
        entry.set_item("width", m.width)?;
        entry.set_item("height", m.height)?;
        entry.set_item("lef_units_dbu", m.units_dbu)?;
        if let Some((ox, oy)) = m.origin {
            entry.set_item("origin", (ox, oy))?;
        }
        if let Some(obs) = m.obs_body {
            entry.set_item("_obs_body_rs", PyBytes::new(py, &obs))?;
            entry.set_item("_has_explicit_origin_rs", m.has_explicit_origin)?;
        }
        if m.has_sig_pins {
            entry.set_item("has_pins", true)?;
            if !m.output_pins.is_empty() {
                entry.set_item("output_pins", PyTuple::new(py, &m.output_pins)?)?;
            }
            entry.set_item("input_pins", PyTuple::new(py, &m.input_pins)?)?;
            entry.set_item("cell_kind", m.cell_kind)?;
        }
        if !m.pin_centers.is_empty() {
            let pcd = PyDict::new(py);
            for (pn, cx, cy, d) in m.pin_centers {
                pcd.set_item(pn, (cx, cy, d))?;
            }
            entry.set_item("pin_centers", pcd)?;
        }
        if !m.pin_shapes.is_empty() {
            let ps_list = PyList::empty(py);
            for (pn, dc, uc, lgs) in m.pin_shapes {
                let lg_list = PyList::empty(py);
                for (ln, rects, polys) in lgs {
                    lg_list.append((ln, rects, polys))?;
                }
                ps_list.append((pn, dc, uc, lg_list))?;
            }
            entry.set_item("pin_shapes", ps_list)?;
        }
        if m.is_sequential {
            entry.set_item("is_sequential", true)?;
        }
        out.set_item(m.name, entry)?;
    }
    Ok(out.unbind())
}

fn parse_via_layer_names_rs(body: &[u8]) -> Vec<String> {
    let mut names = Vec::new();
    let mut pos = 0usize;
    while pos < body.len() {
        let semi = memchr::memchr(b';', &body[pos..])
            .map(|r| pos + r)
            .unwrap_or(body.len());
        let stmt = trim_ascii(&body[pos..semi]);
        pos = if semi < body.len() { semi + 1 } else { body.len() };
        let toks: Vec<&[u8]> = stmt
            .split(|&b| b.is_ascii_whitespace())
            .filter(|t| !t.is_empty())
            .collect();
        if toks.len() >= 4 && eq_ignore_ascii_case(toks[0], b"LAYERS") {
            for &t in &[toks[1], toks[3]] {
                let s = String::from_utf8_lossy(t).trim().to_string();
                if !s.is_empty() && !names.contains(&s) {
                    names.push(s);
                }
            }
        } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"LAYER") {
            let s = String::from_utf8_lossy(toks[1]).trim().to_string();
            if !s.is_empty() && !names.contains(&s) {
                names.push(s);
            }
        }
    }
    names
}

fn parse_layer_width_pitch(body: &[u8]) -> (bool, Option<f64>, Option<f64>) {
    let mut is_routing = false;
    let mut width: Option<f64> = None;
    let mut minwidth: Option<f64> = None;
    let mut pitch: Option<f64> = None;
    let mut pos = 0usize;
    while pos < body.len() {
        let semi = memchr::memchr(b';', &body[pos..])
            .map(|r| pos + r)
            .unwrap_or(body.len());
        let stmt = trim_ascii(&body[pos..semi]);
        pos = if semi < body.len() { semi + 1 } else { body.len() };
        let toks: Vec<&[u8]> = stmt
            .split(|&b| b.is_ascii_whitespace())
            .filter(|t| !t.is_empty())
            .collect();
        if toks.len() < 2 {
            continue;
        }
        if eq_ignore_ascii_case(toks[0], b"TYPE") && eq_ignore_ascii_case(toks[1], b"ROUTING") {
            is_routing = true;
        } else if width.is_none() && eq_ignore_ascii_case(toks[0], b"WIDTH") {
            if let Some(v) = parse_f64_ascii(toks[1]) {
                if v > 0.0 {
                    width = Some(round5(v));
                }
            }
        } else if minwidth.is_none() && eq_ignore_ascii_case(toks[0], b"MINWIDTH") {
            if let Some(v) = parse_f64_ascii(toks[1]) {
                if v > 0.0 {
                    minwidth = Some(round5(v));
                }
            }
        } else if pitch.is_none() && eq_ignore_ascii_case(toks[0], b"PITCH") {
            if let Some(v) = parse_f64_ascii(toks[1]) {
                if v > 0.0 {
                    pitch = Some(round5(v));
                }
            }
        }
    }
    (is_routing, width.or(minwidth), pitch)
}

#[pyfunction]
#[pyo3(signature = (lef_paths))]
pub fn parse_lef_tech_routing_rules_rs(
    py: Python<'_>,
    lef_paths: Vec<String>,
) -> PyResult<(
    HashMap<String, f64>,
    HashMap<String, f64>,
    HashMap<String, HashMap<String, f64>>,
    HashMap<String, Vec<String>>,
    Vec<String>,
)> {
    py.allow_threads(|| -> Result<_, String> {
        let mut layer_widths: HashMap<String, f64> = HashMap::new();
        let mut layer_pitches: HashMap<String, f64> = HashMap::new();
        let mut ndr_widths: HashMap<String, HashMap<String, f64>> = HashMap::new();
        let mut raw_via_layers: HashMap<String, Vec<String>> = HashMap::new();
        let mut routing_layers: FxHashSet<String> = FxHashSet::default();

        for p_str in &lef_paths {
            let p = Path::new(p_str);
            if !p.is_file() {
                continue;
            }
            let raw = read_file_bytes_maybe_gz(p)?;
            let stripped = strip_hash_comments(&raw);
            let data: &[u8] = &stripped;
            let n = data.len();

            let mut scan_end = n;
            let first_macro = memmem::find(data, b"\nMACRO ")
                .or_else(|| memmem::find(data, b"\nMACRO\t"));
            if let Some(fm) = first_macro {
                let tail = &data[fm..];
                let has_after = memmem::find(tail, b"TYPE ROUTING").is_some()
                    || memmem::find(tail, b"TYPE  ROUTING").is_some()
                    || memmem::find(tail, b"type routing").is_some()
                    || memmem::find(tail, b"NONDEFAULTRULE").is_some()
                    || memmem::find(tail, b"nondefaultrule").is_some();
                if !has_after {
                    scan_end = fm;
                }
            }

            let mut pos = 0usize;
            while pos < scan_end {
                let nl = memchr::memchr(b'\n', &data[pos..scan_end])
                    .map(|r| pos + r)
                    .unwrap_or(scan_end);
                let line = trim_ascii(&data[pos..nl]);
                let next_pos = if nl < scan_end { nl + 1 } else { scan_end };
                let toks: Vec<&[u8]> = line
                    .split(|&b| b.is_ascii_whitespace() || b == b';')
                    .filter(|t| !t.is_empty())
                    .collect();
                if toks.is_empty() {
                    pos = next_pos;
                    continue;
                }
                if eq_ignore_ascii_case(toks[0], b"PROPERTYDEFINITIONS") {
                    if let Some((_, ae)) = find_named_end(data, b"PROPERTYDEFINITIONS", next_pos, scan_end) {
                        pos = ae;
                        continue;
                    }
                } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"MACRO") {
                    if let Some((_, ae)) = find_named_end(data, toks[1], next_pos, scan_end) {
                        pos = ae;
                        continue;
                    }
                } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"VIARULE") {
                    if let Some((_, ae)) = find_named_end(data, toks[1], next_pos, scan_end) {
                        pos = ae;
                        continue;
                    }
                } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"LAYER") {
                    if let Some((ep, ae)) = find_named_end(data, toks[1], next_pos, scan_end) {
                        let (is_rt, w_opt, p_opt) = parse_layer_width_pitch(&data[next_pos..ep]);
                        if is_rt {
                            let ln = String::from_utf8_lossy(toks[1]).trim().to_string();
                            if !ln.is_empty() {
                                routing_layers.insert(ln.clone());
                                if let Some(w) = w_opt {
                                    layer_widths.entry(ln.clone()).or_insert(w);
                                }
                                if let Some(pv) = p_opt {
                                    layer_pitches.entry(ln).or_insert(pv);
                                }
                            }
                        }
                        pos = ae;
                        continue;
                    }
                } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"VIA") {
                    if let Some((ep, ae)) = find_named_end(data, toks[1], next_pos, scan_end) {
                        let vn = String::from_utf8_lossy(toks[1]).trim().to_string();
                        if !vn.is_empty() {
                            raw_via_layers
                                .entry(vn)
                                .or_insert_with(|| parse_via_layer_names_rs(&data[next_pos..ep]));
                        }
                        pos = ae;
                        continue;
                    }
                } else if toks.len() >= 2 && eq_ignore_ascii_case(toks[0], b"NONDEFAULTRULE") {
                    if let Some((ndr_end, ae)) = find_named_end(data, toks[1], next_pos, scan_end) {
                        let rname = String::from_utf8_lossy(toks[1]).trim().to_string();
                        if !rname.is_empty() {
                            let mut np = next_pos;
                            while np < ndr_end {
                                let nnl = memchr::memchr(b'\n', &data[np..ndr_end])
                                    .map(|r| np + r)
                                    .unwrap_or(ndr_end);
                                let nl_line = trim_ascii(&data[np..nnl]);
                                let n_next = if nnl < ndr_end { nnl + 1 } else { ndr_end };
                                let ntoks: Vec<&[u8]> = nl_line
                                    .split(|&b| b.is_ascii_whitespace() || b == b';')
                                    .filter(|t| !t.is_empty())
                                    .collect();
                                if ntoks.len() >= 2 && eq_ignore_ascii_case(ntoks[0], b"VIA") {
                                    if let Some((vep, vae)) = find_named_end(data, ntoks[1], n_next, ndr_end) {
                                        let vn = String::from_utf8_lossy(ntoks[1]).trim().to_string();
                                        if !vn.is_empty() {
                                            raw_via_layers
                                                .entry(vn)
                                                .or_insert_with(|| parse_via_layer_names_rs(&data[n_next..vep]));
                                        }
                                        np = vae;
                                        continue;
                                    }
                                } else if ntoks.len() >= 2 && eq_ignore_ascii_case(ntoks[0], b"LAYER") {
                                    if let Some((lep, lae)) = find_named_end(data, ntoks[1], n_next, ndr_end) {
                                        let (_, w_opt, _) = parse_layer_width_pitch(&data[n_next..lep]);
                                        if let Some(w) = w_opt {
                                            let nlname = String::from_utf8_lossy(ntoks[1]).trim().to_string();
                                            if !nlname.is_empty() {
                                                ndr_widths
                                                    .entry(rname.clone())
                                                    .or_default()
                                                    .entry(nlname)
                                                    .or_insert(w);
                                            }
                                        }
                                        np = lae;
                                        continue;
                                    }
                                }
                                np = n_next;
                            }
                        }
                        pos = ae;
                        continue;
                    }
                }
                pos = next_pos;
            }
        }

        let mut rt_vec: Vec<String> = routing_layers.into_iter().collect();
        rt_vec.sort();
        Ok((layer_widths, layer_pitches, ndr_widths, raw_via_layers, rt_vec))
    })
    .map_err(PyValueError::new_err)
}

/// Parallel streaming Liberty (`.lib` / `.lib.gz`) cell/pin metadata extractor for `CellMetaLibrary.load_liberty`.
/// Skips `timing` / `internal_power` / `leakage_power` lookup-table blocks via brace depth tracking.
/// Returns `Vec<(cell_name, area_opt, kind_hint, Vec<(pin_name, dir_opt, is_clock)>)>`
/// where `kind_hint`: `0=none, 1=FF, 2=LATCH, 3=ICG`.
#[pyfunction]
#[pyo3(signature = (paths, num_threads))]
pub fn parse_liberty_cells_rs(
    py: Python<'_>,
    paths: Vec<String>,
    num_threads: usize,
) -> PyResult<Vec<(String, Option<f64>, u8, Vec<(String, Option<String>, bool)>)>> {
    type LibCellOut = (String, Option<f64>, u8, Vec<(String, Option<String>, bool)>);

    #[inline]
    fn extract_paren_ident(after_kw: &[u8]) -> Option<(String, usize)> {
        let mut i = 0usize;
        while i < after_kw.len() && after_kw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= after_kw.len() || after_kw[i] != b'(' {
            return None;
        }
        i += 1;
        while i < after_kw.len() && after_kw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < after_kw.len() && after_kw[i] == b'"' {
            i += 1;
        }
        let s = i;
        while i < after_kw.len()
            && after_kw[i] != b'"'
            && after_kw[i] != b')'
            && !after_kw[i].is_ascii_whitespace()
        {
            i += 1;
        }
        if i <= s {
            return None;
        }
        let name = String::from_utf8_lossy(&after_kw[s..i]).into_owned();
        if i < after_kw.len() && after_kw[i] == b'"' {
            i += 1;
        }
        while i < after_kw.len() && after_kw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= after_kw.len() || after_kw[i] != b')' {
            return None;
        }
        i += 1;
        while i < after_kw.len() && after_kw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < after_kw.len() && after_kw[i] == b'{' {
            Some((name, i + 1))
        } else {
            None
        }
    }

    #[inline]
    fn scan_pin_attrs_line(text: &[u8]) -> (Option<String>, bool) {
        let mut dir_out: Option<String> = None;
        let mut is_clk = false;
        let len = text.len();
        let mut i = 0usize;
        while i < len {
            if !text[i].is_ascii_alphabetic() {
                i += 1;
                continue;
            }
            let prev_ok = i == 0 || (!text[i - 1].is_ascii_alphanumeric() && text[i - 1] != b'_');
            let ws = i;
            while i < len && (text[i].is_ascii_alphanumeric() || text[i] == b'_') {
                i += 1;
            }
            if !prev_ok {
                continue;
            }
            let word = &text[ws..i];
            if eq_ignore_ascii_case(word, b"DIRECTION") {
                let mut p = i;
                while p < len && text[p].is_ascii_whitespace() {
                    p += 1;
                }
                if p < len && text[p] == b':' {
                    p += 1;
                    while p < len && (text[p].is_ascii_whitespace() || text[p] == b'"') {
                        p += 1;
                    }
                    let vs = p;
                    while p < len && text[p].is_ascii_alphabetic() {
                        p += 1;
                    }
                    let val = &text[vs..p];
                    let cand = if eq_ignore_ascii_case(val, b"INPUT") {
                        Some("INPUT")
                    } else if eq_ignore_ascii_case(val, b"OUTPUT") {
                        Some("OUTPUT")
                    } else if eq_ignore_ascii_case(val, b"INOUT") {
                        Some("INOUT")
                    } else {
                        None
                    };
                    if let Some(dstr) = cand {
                        while p < len && (text[p] == b'"' || text[p].is_ascii_whitespace()) {
                            p += 1;
                        }
                        if p < len && text[p] == b';' {
                            dir_out = Some(dstr.to_string());
                        }
                    }
                }
            } else if eq_ignore_ascii_case(word, b"CLOCK") {
                let mut p = i;
                while p < len && text[p].is_ascii_whitespace() {
                    p += 1;
                }
                if p < len && text[p] == b':' {
                    p += 1;
                    while p < len && text[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    if p + 4 <= len && eq_ignore_ascii_case(&text[p..p + 4], b"TRUE") {
                        let mut q = p + 4;
                        while q < len && text[q].is_ascii_whitespace() {
                            q += 1;
                        }
                        if q < len && text[q] == b';' {
                            is_clk = true;
                        }
                    }
                }
            }
        }
        (dir_out, is_clk)
    }

    /// Strip `/* ... */` and `// ...` comments from a Liberty line (tracking block-comment &
    /// string state across lines) and record unquoted `{` / `}` positions for exact brace-segment parsing.
    fn clean_liberty_line(
        line_raw: &[u8],
        in_block_comment: &mut bool,
        out: &mut Vec<u8>,
        braces: &mut Vec<(usize, u8)>,
    ) {
        out.clear();
        braces.clear();
        let len = line_raw.len();
        let mut i = 0usize;
        let mut in_quote = false;

        while i < len {
            if *in_block_comment {
                if i + 1 < len && line_raw[i] == b'*' && line_raw[i + 1] == b'/' {
                    *in_block_comment = false;
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            let b = line_raw[i];
            if in_quote {
                out.push(b);
                if b == b'\\' && i + 1 < len {
                    i += 1;
                    out.push(line_raw[i]);
                } else if b == b'"' {
                    in_quote = false;
                }
                i += 1;
                continue;
            }
            if b == b'/' && i + 1 < len {
                if line_raw[i + 1] == b'*' {
                    *in_block_comment = true;
                    out.push(b' ');
                    i += 2;
                    continue;
                }
                if line_raw[i + 1] == b'/' {
                    break;
                }
            }
            if b == b'"' {
                in_quote = true;
                out.push(b);
                i += 1;
                continue;
            }
            if b == b'{' || b == b'}' {
                braces.push((out.len(), b));
            }
            out.push(b);
            i += 1;
        }
    }

    fn parse_one_lib_bytes(data: &[u8]) -> Vec<LibCellOut> {
        let mut cells: Vec<LibCellOut> = Vec::new();
        let n = data.len();
        let mut pos = 0usize;
        let mut depth: i32 = 0;
        let mut cell_depth: Option<i32> = None;
        let mut pin_depth: Option<i32> = None;
        let mut skip_depth: Option<i32> = None;
        let mut in_block_comment = false;
        let mut cleaned_buf: Vec<u8> = Vec::with_capacity(256);
        let mut braces: Vec<(usize, u8)> = Vec::with_capacity(8);

        let mut cur_cell_name: Option<String> = None;
        let mut cur_area: Option<f64> = None;
        let mut cur_kind: u8 = 0; // 0=none, 1=FF, 2=LATCH, 3=ICG
        let mut cur_pins: Vec<(String, Option<String>, bool)> = Vec::new();
        let mut cur_pin_idx: Option<usize> = None;

        let handle_stmt = |stmt_raw: &[u8],
                           opens_block: bool,
                           depth_before: i32,
                           cur_cell_name: &mut Option<String>,
                           cur_area: &mut Option<f64>,
                           cur_kind: &mut u8,
                           cur_pins: &mut Vec<(String, Option<String>, bool)>,
                           cur_pin_idx: &mut Option<usize>,
                           cell_depth: &mut Option<i32>,
                           pin_depth: &mut Option<i32>,
                           skip_depth: &mut Option<i32>| {
            let line = trim_ascii(stmt_raw);
            if line.is_empty() {
                return;
            }
            if cur_cell_name.is_none() {
                if opens_block
                    && line.len() > 5
                    && &line[..4] == b"cell"
                    && (line[4] == b'(' || line[4].is_ascii_whitespace())
                {
                    if let Some((cname, _)) = extract_paren_ident(&line[4..]) {
                        *cur_cell_name = Some(cname);
                        *cur_area = None;
                        *cur_kind = 0;
                        cur_pins.clear();
                        *cell_depth = Some(depth_before + 1);
                    }
                }
            } else if cur_pin_idx.is_none() {
                // Inside cell, outside pin
                if opens_block {
                    if line.len() > 4
                        && (&line[..3] == b"pin" || &line[..3] == b"bus")
                        && (line[3] == b'(' || line[3].is_ascii_whitespace())
                    {
                        if let Some((pname, _)) = extract_paren_ident(&line[3..]) {
                            cur_pins.push((pname, None, false));
                            *cur_pin_idx = Some(cur_pins.len() - 1);
                            *pin_depth = Some(depth_before + 1);
                        }
                    } else if (line.len() >= 3
                        && eq_ignore_ascii_case(&line[..2], b"FF")
                        && trim_ascii(&line[2..]).starts_with(b"("))
                        || (line.len() >= 8
                            && eq_ignore_ascii_case(&line[..7], b"FF_BANK")
                            && trim_ascii(&line[7..]).starts_with(b"("))
                    {
                        if *cur_kind != 3 {
                            *cur_kind = 1; // FF
                        }
                    } else if (line.len() >= 6
                        && eq_ignore_ascii_case(&line[..5], b"LATCH")
                        && trim_ascii(&line[5..]).starts_with(b"("))
                        || (line.len() >= 11
                            && eq_ignore_ascii_case(&line[..10], b"LATCH_BANK")
                            && trim_ascii(&line[10..]).starts_with(b"("))
                    {
                        if *cur_kind == 0 {
                            *cur_kind = 2; // LATCH
                        }
                    } else if line.starts_with(b"leakage_power")
                        || line.starts_with(b"statetable")
                        || line.starts_with(b"test_cell")
                    {
                        *skip_depth = Some(depth_before + 1);
                    }
                } else {
                    // Statement(s) without opening `{`, potentially `;`-separated on same line
                    for sub in line.split(|&b| b == b';') {
                        let s = trim_ascii(sub);
                        if s.is_empty() {
                            continue;
                        }
                        if s.len() > 5
                            && &s[..4] == b"area"
                            && (s[4] == b':' || s[4].is_ascii_whitespace())
                        {
                            if let Some(col) = memchr::memchr(b':', &s[4..]) {
                                let v_str = std::str::from_utf8(trim_ascii(&s[4 + col + 1..])).unwrap_or("");
                                if let Ok(v) = v_str.parse::<f64>() {
                                    if v.is_finite() {
                                        *cur_area = Some(v);
                                    }
                                }
                            }
                        } else if s.len() >= 28
                            && eq_ignore_ascii_case(&s[..28], b"CLOCK_GATING_INTEGRATED_CELL")
                            && trim_ascii(&s[28..]).starts_with(b":")
                        {
                            *cur_kind = 3; // ICG
                        }
                    }
                }
            } else {
                // Inside pin/bus
                if opens_block
                    && (line.starts_with(b"timing")
                        || line.starts_with(b"internal_power")
                        || line.starts_with(b"em_max_toggle_rate")
                        || line.starts_with(b"electromigration"))
                {
                    *skip_depth = Some(depth_before + 1);
                } else if let Some(pidx) = *cur_pin_idx {
                    let (d_opt, is_c) = scan_pin_attrs_line(line);
                    if let Some(d) = d_opt {
                        cur_pins[pidx].1 = Some(d);
                    }
                    if is_c {
                        cur_pins[pidx].2 = true;
                    }
                }
            }
        };

        while pos < n {
            let nl = memchr::memchr(b'\n', &data[pos..n])
                .map(|r| pos + r)
                .unwrap_or(n);
            let line_raw = &data[pos..nl];
            pos = if nl < n { nl + 1 } else { n };

            clean_liberty_line(line_raw, &mut in_block_comment, &mut cleaned_buf, &mut braces);
            if cleaned_buf.is_empty() {
                continue;
            }

            if braces.is_empty() {
                if skip_depth.is_none() {
                    handle_stmt(
                        &cleaned_buf,
                        false,
                        depth,
                        &mut cur_cell_name,
                        &mut cur_area,
                        &mut cur_kind,
                        &mut cur_pins,
                        &mut cur_pin_idx,
                        &mut cell_depth,
                        &mut pin_depth,
                        &mut skip_depth,
                    );
                }
                continue;
            }

            let mut seg_start = 0usize;
            for &(bpos, bch) in &braces {
                if bch == b'{' {
                    if skip_depth.is_none() {
                        handle_stmt(
                            &cleaned_buf[seg_start..=bpos],
                            true,
                            depth,
                            &mut cur_cell_name,
                            &mut cur_area,
                            &mut cur_kind,
                            &mut cur_pins,
                            &mut cur_pin_idx,
                            &mut cell_depth,
                            &mut pin_depth,
                            &mut skip_depth,
                        );
                    }
                    depth += 1;
                    seg_start = bpos + 1;
                } else {
                    if skip_depth.is_none() && bpos > seg_start {
                        handle_stmt(
                            &cleaned_buf[seg_start..bpos],
                            false,
                            depth,
                            &mut cur_cell_name,
                            &mut cur_area,
                            &mut cur_kind,
                            &mut cur_pins,
                            &mut cur_pin_idx,
                            &mut cell_depth,
                            &mut pin_depth,
                            &mut skip_depth,
                        );
                    }
                    depth -= 1;
                    if let Some(sd) = skip_depth {
                        if depth < sd {
                            skip_depth = None;
                        }
                    }
                    if let Some(pd) = pin_depth {
                        if depth < pd {
                            pin_depth = None;
                            cur_pin_idx = None;
                        }
                    }
                    if let Some(cd) = cell_depth {
                        if depth < cd {
                            if let Some(cn) = cur_cell_name.take() {
                                cells.push((cn, cur_area.take(), cur_kind, std::mem::take(&mut cur_pins)));
                            }
                            cur_kind = 0;
                            cell_depth = None;
                        }
                    }
                    seg_start = bpos + 1;
                }
            }
            if seg_start < cleaned_buf.len() && skip_depth.is_none() {
                handle_stmt(
                    &cleaned_buf[seg_start..],
                    false,
                    depth,
                    &mut cur_cell_name,
                    &mut cur_area,
                    &mut cur_kind,
                    &mut cur_pins,
                    &mut cur_pin_idx,
                    &mut cell_depth,
                    &mut pin_depth,
                    &mut skip_depth,
                );
            }
        }
        cells
    }

    let res = py.allow_threads(|| -> Result<Vec<LibCellOut>, String> {
        let valid_paths: Vec<String> = paths
            .into_iter()
            .filter(|p| Path::new(p).is_file())
            .collect();
        if valid_paths.is_empty() {
            return Ok(Vec::new());
        }
        let eff = if num_threads == 0 {
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
        } else {
            num_threads.clamp(1, 32)
        };
        let run_one = |p: &String| -> Result<Vec<LibCellOut>, String> {
            let bytes = read_file_bytes_maybe_gz(Path::new(p))?;
            Ok(parse_one_lib_bytes(&bytes))
        };
        let parts: Vec<Vec<LibCellOut>> = if eff <= 1 || valid_paths.len() <= 1 {
            valid_paths.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
        } else {
            let pool = build_pool(eff)?;
            pool.install(|| valid_paths.par_iter().map(run_one).collect::<Result<Vec<_>, _>>())?
        };
        Ok(parts.into_iter().flatten().collect())
    });
    res.map_err(PyValueError::new_err)
}

/// Fast parallel LEF MACRO/CLASS/PIN/DIRECTION scanner matching `CellMetaLibrary.load_lef` 100%.
/// Returns `Vec<(macro_name, is_block, Vec<(pin_name, direction_upper)>)>`.
#[pyfunction]
#[pyo3(signature = (paths, num_threads))]
pub fn parse_lef_cell_meta_rs(
    py: Python<'_>,
    paths: Vec<String>,
    num_threads: usize,
) -> PyResult<Vec<(String, bool, Vec<(String, String)>)>> {
    type LefMetaOut = (String, bool, Vec<(String, String)>);

    fn parse_one(data: &[u8]) -> Vec<LefMetaOut> {
        let mut out: Vec<LefMetaOut> = Vec::new();
        let n = data.len();
        let mut pos = 0usize;
        let mut cur_macro: Option<String> = None;
        let mut cur_is_block = false;
        let mut cur_pins: Vec<(String, String)> = Vec::new();
        let mut cur_pin: Option<String> = None;
        let mut in_propdefs = false;

        while pos < n {
            let nl = memchr::memchr(b'\n', &data[pos..n])
                .map(|r| pos + r)
                .unwrap_or(n);
            let mut raw_line = &data[pos..nl];
            pos = if nl < n { nl + 1 } else { n };
            // Strip inline `#` comment (at line start or preceded by whitespace)
            if let Some(hpos) = memchr::memchr(b'#', raw_line) {
                if hpos == 0 || raw_line[hpos - 1].is_ascii_whitespace() {
                    raw_line = &raw_line[..hpos];
                }
            }
            let line = trim_ascii(raw_line);
            if line.is_empty() {
                continue;
            }
            let mut it = line
                .split(|&b| b.is_ascii_whitespace() || b == b';')
                .filter(|t| !t.is_empty());
            let Some(kw) = it.next() else {
                continue;
            };
            if in_propdefs {
                if eq_ignore_ascii_case(kw, b"END")
                    && it.next().map_or(false, |t| eq_ignore_ascii_case(t, b"PROPERTYDEFINITIONS"))
                {
                    in_propdefs = false;
                }
                continue;
            }
            if eq_ignore_ascii_case(kw, b"PROPERTYDEFINITIONS") {
                in_propdefs = true;
                continue;
            }
            if eq_ignore_ascii_case(kw, b"MACRO") {
                if let Some(mname_b) = it.next() {
                    if let Some(prev) = cur_macro.take() {
                        out.push((prev, cur_is_block, std::mem::take(&mut cur_pins)));
                    }
                    cur_macro = Some(String::from_utf8_lossy(mname_b).into_owned());
                    cur_is_block = false;
                    cur_pin = None;
                    cur_pins.clear();
                }
                continue;
            }
            let Some(ref cm) = cur_macro else {
                continue;
            };
            if cur_pin.is_none() {
                if eq_ignore_ascii_case(kw, b"CLASS") {
                    if let Some(cls) = it.next() {
                        if eq_ignore_ascii_case(cls, b"BLOCK") {
                            cur_is_block = true;
                        }
                    }
                } else if eq_ignore_ascii_case(kw, b"PIN") {
                    if let Some(pn) = it.next() {
                        cur_pin = Some(String::from_utf8_lossy(pn).into_owned());
                    }
                } else if eq_ignore_ascii_case(kw, b"END") {
                    if let Some(en) = it.next() {
                        if en == cm.as_bytes() {
                            let m = cur_macro.take().unwrap();
                            out.push((m, cur_is_block, std::mem::take(&mut cur_pins)));
                            cur_is_block = false;
                        }
                    }
                }
            } else if eq_ignore_ascii_case(kw, b"DIRECTION") {
                if let Some(d_clean) = it.next() {
                    if eq_ignore_ascii_case(d_clean, b"INPUT") {
                        cur_pins.push((cur_pin.clone().unwrap(), "INPUT".to_string()));
                    } else if eq_ignore_ascii_case(d_clean, b"OUTPUT") {
                        cur_pins.push((cur_pin.clone().unwrap(), "OUTPUT".to_string()));
                    } else if eq_ignore_ascii_case(d_clean, b"INOUT") {
                        cur_pins.push((cur_pin.clone().unwrap(), "INOUT".to_string()));
                    }
                }
            } else if eq_ignore_ascii_case(kw, b"END") {
                if let Some(en) = it.next() {
                    if let Some(ref cp) = cur_pin {
                        if en == cp.as_bytes() {
                            cur_pin = None;
                        }
                    }
                }
            }
        }
        if let Some(prev) = cur_macro {
            out.push((prev, cur_is_block, cur_pins));
        }
        out
    }

    let res = py.allow_threads(|| -> Result<Vec<LefMetaOut>, String> {
        let valid_paths: Vec<String> = paths.into_iter().filter(|p| Path::new(p).is_file()).collect();
        if valid_paths.is_empty() {
            return Ok(Vec::new());
        }
        let eff = if num_threads == 0 {
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
        } else {
            num_threads.clamp(1, 32)
        };
        let run_one = |p: &String| -> Result<Vec<LefMetaOut>, String> {
            let bytes = read_file_bytes_maybe_gz(Path::new(p))?;
            Ok(parse_one(&bytes))
        };
        let parts: Vec<Vec<LefMetaOut>> = if eff <= 1 || valid_paths.len() <= 1 {
            valid_paths.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
        } else {
            let pool = build_pool(eff)?;
            pool.install(|| valid_paths.par_iter().map(run_one).collect::<Result<Vec<_>, _>>())?
        };
        Ok(parts.into_iter().flatten().collect())
    });
    res.map_err(PyValueError::new_err)
}
