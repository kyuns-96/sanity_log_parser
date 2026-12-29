//! High-throughput Rust/Rayon kernels for Floorplan Scan / DFT (`SCANCHAINS` DEF parser,
//! chain wirelength/MST/macro-crossing metrics, quantized polyline codec, and OCC clustering).

use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList, PyTuple};
use pyo3::IntoPyObjectExt;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::File;
use std::path::Path;

use crate::util::{
    build_pool, parse_comp_placement, quantize_coord_u16_even, read_file_bytes_maybe_gz,
    round_even, split_mmap_semicolon_ranges, stream_def_gz_section_chunks,
    strip_def_comments_and_quotes, trim_ascii, zlib_compress,
};

const SCAN_NODE_FLAG_ORDERED: u8 = 0x01;
const SCAN_NODE_FLAG_CROSS_MACRO: u8 = 0x02;
const SCAN_NODE_FLAG_LONG_HOP: u8 = 0x04;
const SCAN_NODE_FLAG_ENDPOINT: u8 = 0x08;

// ---------------------------------------------------------------------------
// 1. Streaming DEF `SCANCHAINS` Parser (`scan_def_parser.py` parity)
// ---------------------------------------------------------------------------

#[inline]
fn unescape_def_name(token: &str) -> String {
    if !token.contains('\\') {
        return token.to_string();
    }
    let mut out = String::with_capacity(token.len());
    let mut chars = token.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(nxt) = chars.next() {
                out.push(nxt);
            } else {
                out.push('\\');
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Tokenize a single stripped line matching Python `_TOKEN_RE = r"(?:[^\s;()]+|\\.)+|[;()]"`.
fn tokenize_scanchain_line<'a>(line: &'a str, out: &mut Vec<&'a str>) {
    let b = line.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == b';' || c == b'(' || c == b')' {
            out.push(&line[i..i + 1]);
            i += 1;
            continue;
        }
        let start = i;
        while i < n {
            let ch = b[i];
            if ch == b'\\' {
                if i + 1 < n {
                    // Advance past escaped char (handle UTF-8 safely)
                    let next_ch = line[i + 1..].chars().next().unwrap();
                    i += 1 + next_ch.len_utf8();
                    continue;
                } else {
                    i += 1;
                    break;
                }
            }
            if ch.is_ascii_whitespace() || ch == b';' || ch == b'(' || ch == b')' {
                break;
            }
            // Handle non-ASCII whitespace if any
            if ch >= 0x80 {
                let u = line[i..].chars().next().unwrap();
                if u.is_whitespace() {
                    break;
                }
                i += u.len_utf8();
            } else {
                i += 1;
            }
        }
        if i > start {
            out.push(&line[start..i]);
        }
    }
}

fn consume_paren_group<'a>(tokens: &[&'a str], idx: usize) -> (Vec<&'a str>, usize) {
    let n = tokens.len();
    if idx >= n || tokens[idx] != "(" {
        return (Vec::new(), idx);
    }
    let mut depth = 0i32;
    let mut inner = Vec::new();
    let mut i = idx;
    while i < n {
        let t = tokens[i];
        if t == "(" {
            depth += 1;
            if depth > 1 {
                inner.push(t);
            }
        } else if t == ")" {
            depth -= 1;
            if depth <= 0 {
                return (inner, i + 1);
            }
            inner.push(t);
        } else {
            inner.push(t);
        }
        i += 1;
    }
    (inner, i)
}

pub(crate) type ParsedChainRow = (
    String,                  // name
    Option<String>,          // partition
    Option<i64>,             // maxbits
    Option<String>,          // start_inst
    Option<String>,          // start_pin
    bool,                    // start_is_pin
    Option<String>,          // stop_inst
    Option<String>,          // stop_pin
    bool,                    // stop_is_pin
    Vec<(String, bool, i64)>, // nodes: (inst_name, is_ordered, bits)
);

fn parse_single_scanchain_stmt(tokens: &[&str]) -> Option<ParsedChainRow> {
    let n = tokens.len();
    if n < 2 || tokens[0] != "-" {
        return None;
    }
    let chain_name = unescape_def_name(tokens[1]);
    let mut partition: Option<String> = None;
    let mut maxbits: Option<i64> = None;
    let mut start_inst: Option<String> = None;
    let mut start_pin: Option<String> = None;
    let mut start_is_pin = false;
    let mut stop_inst: Option<String> = None;
    let mut stop_pin: Option<String> = None;
    let mut stop_is_pin = false;
    let mut nodes: Vec<(String, bool, i64)> = Vec::new();

    let mut i = 2usize;
    while i < n {
        if tokens[i] != "+" {
            i += 1;
            continue;
        }
        i += 1;
        if i >= n {
            break;
        }
        let kw = tokens[i];
        i += 1;

        if kw.eq_ignore_ascii_case("PARTITION") {
            if i < n && tokens[i] != "+" {
                partition = Some(unescape_def_name(tokens[i]));
                i += 1;
            }
            if i + 1 < n && tokens[i].eq_ignore_ascii_case("MAXBITS") {
                maxbits = tokens[i + 1].parse::<i64>().ok().map(|v| v.max(1));
                i += 2;
            }
        } else if kw.eq_ignore_ascii_case("COMMONSCANPINS") {
            while i < n && tokens[i] != "+" {
                if tokens[i] == "(" {
                    let (_, ni) = consume_paren_group(tokens, i);
                    i = ni;
                } else {
                    i += 1;
                }
            }
        } else if kw.eq_ignore_ascii_case("START") {
            if i < n && tokens[i] != "+" {
                let first = tokens[i];
                i += 1;
                if first.eq_ignore_ascii_case("PIN") {
                    start_is_pin = true;
                    if i < n && tokens[i] != "+" {
                        start_pin = Some(unescape_def_name(tokens[i]));
                        i += 1;
                    }
                } else {
                    start_inst = Some(unescape_def_name(first));
                    if i < n && tokens[i] != "+" {
                        start_pin = Some(unescape_def_name(tokens[i]));
                        i += 1;
                    }
                }
            }
        } else if kw.eq_ignore_ascii_case("STOP") {
            if i < n && tokens[i] != "+" {
                let first = tokens[i];
                i += 1;
                if first.eq_ignore_ascii_case("PIN") {
                    stop_is_pin = true;
                    if i < n && tokens[i] != "+" {
                        stop_pin = Some(unescape_def_name(tokens[i]));
                        i += 1;
                    }
                } else {
                    stop_inst = Some(unescape_def_name(first));
                    if i < n && tokens[i] != "+" {
                        stop_pin = Some(unescape_def_name(tokens[i]));
                        i += 1;
                    }
                }
            }
        } else if kw.eq_ignore_ascii_case("FLOATING") || kw.eq_ignore_ascii_case("ORDERED") {
            let is_ordered = kw.eq_ignore_ascii_case("ORDERED");
            while i < n && tokens[i] != "+" {
                if tokens[i] == "(" {
                    let (_, ni) = consume_paren_group(tokens, i);
                    i = ni;
                    continue;
                }
                let comp_name = unescape_def_name(tokens[i]);
                i += 1;
                let mut bits = 1i64;
                while i < n && tokens[i] == "(" {
                    let (grp, ni) = consume_paren_group(tokens, i);
                    i = ni;
                    if grp.len() >= 2 && grp[0].eq_ignore_ascii_case("BITS") {
                        bits = grp[1].parse::<i64>().map(|v| v.max(1)).unwrap_or(1);
                    }
                }
                if !comp_name.is_empty() {
                    nodes.push((comp_name, is_ordered, bits));
                }
            }
        } else {
            while i < n && tokens[i] != "+" {
                if tokens[i] == "(" {
                    let (_, ni) = consume_paren_group(tokens, i);
                    i = ni;
                } else {
                    i += 1;
                }
            }
        }
    }

    Some((
        chain_name,
        partition,
        maxbits,
        start_inst,
        start_pin,
        start_is_pin,
        stop_inst,
        stop_pin,
        stop_is_pin,
        nodes,
    ))
}

fn parse_scanchains_body_str(text: &str, full_def_mode: bool) -> Vec<ParsedChainRow> {
    let mut chains: Vec<ParsedChainRow> = Vec::new();
    let mut seen_names: FxHashSet<String> = FxHashSet::default();
    let mut in_section = !full_def_mode;
    let mut saw_header_semi = !full_def_mode;
    let mut cur_tokens: Vec<&str> = Vec::new();
    let mut line_toks: Vec<&str> = Vec::new();

    let flush_stmt = |cur_tokens: &mut Vec<&str>,
                      chains: &mut Vec<ParsedChainRow>,
                      seen_names: &mut FxHashSet<String>| {
        if !cur_tokens.is_empty() {
            if let Some(parsed) = parse_single_scanchain_stmt(cur_tokens) {
                if seen_names.insert(parsed.0.clone()) {
                    chains.push(parsed);
                }
            }
            cur_tokens.clear();
        }
    };

    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(h) = line.find('#') {
            line = line[..h].trim();
            if line.is_empty() {
                continue;
            }
        }

        if full_def_mode {
            if !in_section {
                let b = line.as_bytes();
                if b.len() >= 10
                    && b[..10].eq_ignore_ascii_case(b"SCANCHAINS")
                    && (b.len() == 10 || b[10].is_ascii_whitespace() || b[10] == b';')
                {
                    in_section = true;
                    if let Some(semi) = line.find(';') {
                        saw_header_semi = true;
                        let after = line[semi + 1..].trim();
                        if !after.is_empty() {
                            line_toks.clear();
                            tokenize_scanchain_line(after, &mut line_toks);
                            for &tok in &line_toks {
                                if tok == ";" {
                                    flush_stmt(&mut cur_tokens, &mut chains, &mut seen_names);
                                } else {
                                    cur_tokens.push(tok);
                                }
                            }
                        }
                    } else {
                        saw_header_semi = false;
                    }
                }
                continue;
            }

            if !saw_header_semi {
                if let Some(semi) = line.find(';') {
                    saw_header_semi = true;
                    let after = line[semi + 1..].trim();
                    if after.is_empty() {
                        continue;
                    }
                    line = after;
                } else {
                    continue;
                }
            }

            let b = line.as_bytes();
            if b.len() >= 14 && b[..3].eq_ignore_ascii_case(b"END") {
                let mut parts = line.split_whitespace();
                if let (Some(p0), Some(p1)) = (parts.next(), parts.next()) {
                    if p0.eq_ignore_ascii_case("END")
                        && p1.len() >= 10
                        && p1.as_bytes()[..10].eq_ignore_ascii_case(b"SCANCHAINS")
                    {
                        flush_stmt(&mut cur_tokens, &mut chains, &mut seen_names);
                        in_section = false;
                        saw_header_semi = false;
                        continue;
                    }
                }
            }
        }

        line_toks.clear();
        tokenize_scanchain_line(line, &mut line_toks);
        for &tok in &line_toks {
            if tok == ";" {
                flush_stmt(&mut cur_tokens, &mut chains, &mut seen_names);
            } else {
                cur_tokens.push(tok);
            }
        }
    }
    flush_stmt(&mut cur_tokens, &mut chains, &mut seen_names);
    chains
}

#[pyfunction]
pub fn parse_scanchains_from_bytes_rs(
    py: Python<'_>,
    body_bytes: &[u8],
) -> PyResult<Vec<ParsedChainRow>> {
    let owned = body_bytes.to_vec();
    Ok(py.allow_threads(|| {
        let text = String::from_utf8_lossy(&owned);
        parse_scanchains_body_str(&text, false)
    }))
}

#[pyfunction]
pub fn parse_scanchains_from_def_rs(
    py: Python<'_>,
    path: &str,
) -> PyResult<Vec<ParsedChainRow>> {
    let p = path.to_string();
    py.allow_threads(|| -> Result<Vec<ParsedChainRow>, String> {
        let bytes = read_file_bytes_maybe_gz(Path::new(&p))?;
        let text = String::from_utf8_lossy(&bytes);
        Ok(parse_scanchains_body_str(&text, true))
    })
    .map_err(PyValueError::new_err)
}

// ---------------------------------------------------------------------------
// 2. Scan Chain Polyline Codec (`scan_pack.py` parity)
// ---------------------------------------------------------------------------

pub(crate) fn encode_scan_chain_polyline_inner(
    coords: &[(f64, f64)],
    flags: &[u8],
    die_bbox: (f64, f64, f64, f64),
) -> Result<Vec<u8>, String> {
    let n = coords.len();
    if flags.len() != n {
        return Err("flags length must equal coords_um length.".to_string());
    }
    let (x0, y0, x1, y1) = die_bbox;
    let mut raw = Vec::with_capacity(6 + n * 5);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    raw.extend_from_slice(&1u16.to_le_bytes());
    for &(cx, _) in coords {
        raw.extend_from_slice(&quantize_coord_u16_even(cx, x0, x1).to_le_bytes());
    }
    for &(_, cy) in coords {
        raw.extend_from_slice(&quantize_coord_u16_even(cy, y0, y1).to_le_bytes());
    }
    raw.extend_from_slice(flags);
    zlib_compress(&raw, 6)
}

#[pyfunction]
pub fn encode_scan_chain_polyline_rs<'py>(
    py: Python<'py>,
    coords_um: Vec<(f64, f64)>,
    flags: Vec<u8>,
    die_bbox_um: (f64, f64, f64, f64),
) -> PyResult<Py<PyBytes>> {
    let out = py
        .allow_threads(|| encode_scan_chain_polyline_inner(&coords_um, &flags, die_bbox_um))
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out).unbind())
}

// ---------------------------------------------------------------------------
// 3. Scan Chain Physical Metrics, MST Lower Bound & Polyline Builder (Rayon)
// ---------------------------------------------------------------------------

#[inline]
fn segment_intersects_aabb(
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    bx0: f64,
    by0: f64,
    bx1: f64,
    by1: f64,
) -> bool {
    if x0.max(x1) <= bx0 || x0.min(x1) >= bx1 || y0.max(y1) <= by0 || y0.min(y1) >= by1 {
        return false;
    }
    let dx = x1 - x0;
    let dy = y1 - y0;
    let mut t0 = 0.0f64;
    let mut t1 = 1.0f64;
    let checks = [(-dx, x0 - bx0), (dx, bx1 - x0), (-dy, y0 - by0), (dy, by1 - y0)];
    for (p, q) in checks {
        if p.abs() < 1e-12 {
            if q <= 0.0 {
                return false;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                if r > t1 {
                    return false;
                }
                if r > t0 {
                    t0 = r;
                }
            } else {
                if r < t0 {
                    return false;
                }
                if r < t1 {
                    t1 = r;
                }
            }
        }
    }
    t1 > t0 + 1e-9
}

fn compute_mst_manhattan_lb(coords: &[(f64, f64)]) -> f64 {
    let n = coords.len();
    if n <= 1 {
        return 0.0;
    }
    if n <= 512 {
        let mut in_tree = vec![false; n];
        let mut min_d = vec![f64::INFINITY; n];
        min_d[0] = 0.0;
        let mut total = 0.0f64;
        for _ in 0..n {
            let mut u = usize::MAX;
            let mut best = f64::INFINITY;
            for i in 0..n {
                if !in_tree[i] && min_d[i] < best {
                    best = min_d[i];
                    u = i;
                }
            }
            if u == usize::MAX {
                break;
            }
            in_tree[u] = true;
            total += best;
            let (ux, uy) = coords[u];
            for v in 0..n {
                if !in_tree[v] {
                    let d = (ux - coords[v].0).abs() + (uy - coords[v].1).abs();
                    if d < min_d[v] {
                        min_d[v] = d;
                    }
                }
            }
        }
        return total;
    }

    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for &(cx, cy) in coords {
        if cx < min_x { min_x = cx; }
        if cx > max_x { max_x = cx; }
        if cy < min_y { min_y = cy; }
        if cy > max_y { max_y = cy; }
    }
    let span = (max_x - min_x).max(max_y - min_y).max(1.0);
    let cell = (span / (n as f64).sqrt()).max(1.0);
    let mut buckets: FxHashMap<(i64, i64), Vec<usize>> = FxHashMap::default();
    buckets.reserve(n);
    for (i, &(cx, cy)) in coords.iter().enumerate() {
        let gx = (cx / cell).floor() as i64;
        let gy = (cy / cell).floor() as i64;
        buckets.entry((gx, gy)).or_default().push(i);
    }
    let mut nn_sum = 0.0f64;
    for (i, &(cx, cy)) in coords.iter().enumerate() {
        let gx = (cx / cell).floor() as i64;
        let gy = (cy / cell).floor() as i64;
        let mut best = f64::INFINITY;
        for r in [1i64, 2, 4] {
            for dx in -r..=r {
                for dy in -r..=r {
                    if let Some(cand) = buckets.get(&(gx + dx, gy + dy)) {
                        for &j in cand {
                            if j == i {
                                continue;
                            }
                            let d = (cx - coords[j].0).abs() + (cy - coords[j].1).abs();
                            if d < best {
                                best = d;
                            }
                        }
                    }
                }
            }
            if best < f64::INFINITY {
                break;
            }
        }
        if best < f64::INFINITY {
            nn_sum += best;
        }
    }
    nn_sum / 1.15
}

type ChainSummaryRow = (
    usize,                             // id
    String,                            // name
    Option<String>,                    // partition
    Option<String>,                    // start_name
    Option<String>,                    // stop_name
    usize,                             // node_count
    usize,                             // ff_count
    i64,                               // bit_count
    usize,                             // ordered_count
    usize,                             // floating_count
    usize,                             // unresolved_count
    Option<(f64, f64, f64, f64)>,      // bbox_um
    f64,                               // total_wl_um
    f64,                               // mst_lb_um
    f64,                               // detour_ratio
    f64,                               // mean_hop_um
    f64,                               // p95_hop_um
    f64,                               // max_hop_um
    usize,                             // long_hop_count
    usize,                             // cross_macro_hop_count
    Option<Vec<u8>>,                   // poly_bytes
);

type LongHopRow = (
    usize,          // chain_id
    String,         // chain_name
    usize,          // hop_index
    f64,            // x0_um
    f64,            // y0_um
    f64,            // x1_um
    f64,            // y1_um
    f64,            // manhattan_um
    bool,           // crosses_macro
    Option<String>, // crossed_macro_name
);

type PartitionRow = (
    String,
    usize,
    usize,
    i64,
    f64,
    Option<(f64, f64, f64, f64)>,
);

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    chains,
    inst_coords,
    pin_coords,
    hard_macros_strict,
    die_bbox,
    long_hop_thresh,
    num_threads = 0
))]
pub fn compute_scan_chains_metrics_rs<'py>(
    py: Python<'py>,
    chains: Vec<ParsedChainRow>,
    inst_coords: HashMap<String, (f64, f64)>,
    pin_coords: HashMap<String, (f64, f64)>,
    hard_macros_strict: Vec<(f64, f64, f64, f64, String)>,
    die_bbox: (f64, f64, f64, f64),
    long_hop_thresh: f64,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    struct PerChainRes {
        summary: ChainSummaryRow,
        long_hops: Vec<LongHopRow>,
        hop_dists: Vec<f64>,
        matched_ffs: Vec<String>,
        chain_bits: i64,
        raw_wl: f64,
        raw_detour: Option<f64>,
        unresolved_cnt: usize,
        ch_long: usize,
        ch_cross: usize,
        part_name: String,
        ff_cnt: usize,
        cbbox: Option<(f64, f64, f64, f64)>,
    }

    let built = py
        .allow_threads(|| -> Result<_, String> {
            let inst_fx: FxHashMap<String, (f64, f64)> = inst_coords.into_iter().collect();
            let pin_fx: FxHashMap<String, (f64, f64)> = pin_coords.into_iter().collect();

            let process_one = |(cid, ch): (usize, &ParsedChainRow)| -> Result<PerChainRes, String> {
                let (
                    ch_name,
                    ch_part,
                    _maxbits,
                    start_inst,
                    start_pin,
                    start_is_pin,
                    stop_inst,
                    stop_pin,
                    stop_is_pin,
                    nodes,
                ) = ch;

                let mut poly_coords: Vec<(f64, f64)> = Vec::with_capacity(nodes.len() + 2);
                let mut poly_flags: Vec<u8> = Vec::with_capacity(nodes.len() + 2);
                let mut matched_ffs: Vec<String> = Vec::with_capacity(nodes.len());

                let mut start_label: Option<String> = None;
                if *start_is_pin {
                    if let Some(ref sp) = start_pin {
                        if !sp.is_empty() {
                            start_label = Some(format!("PIN:{sp}"));
                            if let Some(&xy) = pin_fx.get(sp) {
                                poly_coords.push(xy);
                                poly_flags.push(SCAN_NODE_FLAG_ENDPOINT);
                            }
                        }
                    }
                } else if let Some(ref si) = start_inst {
                    if !si.is_empty() {
                        start_label = Some(si.clone());
                        if let Some(&xy) = inst_fx.get(si) {
                            poly_coords.push(xy);
                            poly_flags.push(SCAN_NODE_FLAG_ENDPOINT);
                        }
                    }
                }

                let mut ordered_cnt = 0usize;
                let mut floating_cnt = 0usize;
                let mut unresolved_cnt = 0usize;
                let mut chain_bits = 0i64;

                for (iname, is_ord, bits) in nodes {
                    chain_bits += *bits;
                    if *is_ord {
                        ordered_cnt += 1;
                    } else {
                        floating_cnt += 1;
                    }
                    if let Some(&xy) = inst_fx.get(iname) {
                        matched_ffs.push(iname.clone());
                        poly_coords.push(xy);
                        poly_flags.push(if *is_ord { SCAN_NODE_FLAG_ORDERED } else { 0 });
                    } else {
                        unresolved_cnt += 1;
                    }
                }

                let mut stop_label: Option<String> = None;
                if *stop_is_pin {
                    if let Some(ref sp) = stop_pin {
                        if !sp.is_empty() {
                            stop_label = Some(format!("PIN:{sp}"));
                            if let Some(&xy) = pin_fx.get(sp) {
                                poly_coords.push(xy);
                                poly_flags.push(SCAN_NODE_FLAG_ENDPOINT);
                            }
                        }
                    }
                } else if let Some(ref si) = stop_inst {
                    if !si.is_empty() {
                        stop_label = Some(si.clone());
                        if let Some(&xy) = inst_fx.get(si) {
                            poly_coords.push(xy);
                            poly_flags.push(SCAN_NODE_FLAG_ENDPOINT);
                        }
                    }
                }

                let n_hops = poly_coords.len().saturating_sub(1);
                let mut hop_dists: Vec<f64> = Vec::with_capacity(n_hops);
                let mut long_hops: Vec<LongHopRow> = Vec::new();
                let mut ch_wl = 0.0f64;
                let mut ch_long = 0usize;
                let mut ch_cross = 0usize;

                for h_idx in 0..n_hops {
                    let (x0, y0) = poly_coords[h_idx];
                    let (x1, y1) = poly_coords[h_idx + 1];
                    let d_man = (x1 - x0).abs() + (y1 - y0).abs();
                    ch_wl += d_man;
                    hop_dists.push(d_man);

                    let mut crossed_name: Option<String> = None;
                    if !hard_macros_strict.is_empty() && d_man > 2.0 {
                        for (mx0, my0, mx1, my1, mname) in &hard_macros_strict {
                            if segment_intersects_aabb(x0, y0, x1, y1, *mx0, *my0, *mx1, *my1) {
                                crossed_name = Some(mname.clone());
                                break;
                            }
                        }
                    }
                    let is_cross = crossed_name.is_some();
                    let is_long = d_man >= long_hop_thresh;
                    if is_cross {
                        ch_cross += 1;
                        poly_flags[h_idx] |= SCAN_NODE_FLAG_CROSS_MACRO;
                    }
                    if is_long {
                        ch_long += 1;
                        poly_flags[h_idx] |= SCAN_NODE_FLAG_LONG_HOP;
                    }
                    if is_long || is_cross {
                        long_hops.push((
                            cid,
                            ch_name.clone(),
                            h_idx,
                            round_even(x0, 100.0),
                            round_even(y0, 100.0),
                            round_even(x1, 100.0),
                            round_even(y1, 100.0),
                            round_even(d_man, 100.0),
                            is_cross,
                            crossed_name,
                        ));
                    }
                }

                let mst_lb = if poly_coords.len() >= 2 {
                    compute_mst_manhattan_lb(&poly_coords)
                } else {
                    0.0
                };
                let detour = if poly_coords.len() >= 2 && ch_wl > 0.0 {
                    round_even((ch_wl / mst_lb.max(1.0)).max(1.0), 100.0)
                } else {
                    1.0
                };
                let raw_detour = if poly_coords.len() >= 2 {
                    Some(detour)
                } else {
                    None
                };

                let mean_hop = if !hop_dists.is_empty() {
                    ch_wl / (hop_dists.len() as f64)
                } else {
                    0.0
                };
                let (p95_hop, max_hop) = if !hop_dists.is_empty() {
                    let mut sh = hop_dists.clone();
                    sh.sort_unstable_by(|a, b| a.total_cmp(b));
                    let p95_idx = ((0.95 * ((sh.len() - 1) as f64)) as usize).min(sh.len() - 1);
                    (sh[p95_idx], *sh.last().unwrap())
                } else {
                    (0.0, 0.0)
                };

                let cbbox = if !poly_coords.is_empty() {
                    let mut x0 = f64::INFINITY;
                    let mut y0 = f64::INFINITY;
                    let mut x1 = f64::NEG_INFINITY;
                    let mut y1 = f64::NEG_INFINITY;
                    for &(cx, cy) in &poly_coords {
                        if cx < x0 { x0 = cx; }
                        if cx > x1 { x1 = cx; }
                        if cy < y0 { y0 = cy; }
                        if cy > y1 { y1 = cy; }
                    }
                    Some((
                        round_even(x0, 100.0),
                        round_even(y0, 100.0),
                        round_even(x1, 100.0),
                        round_even(y1, 100.0),
                    ))
                } else {
                    None
                };

                let poly_bytes = if poly_coords.len() >= 2 {
                    Some(encode_scan_chain_polyline_inner(&poly_coords, &poly_flags, die_bbox)?)
                } else {
                    None
                };

                let part_name = ch_part
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default")
                    .to_string();

                let summary: ChainSummaryRow = (
                    cid,
                    ch_name.chars().take(200).collect(),
                    ch_part
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(160).collect()),
                    start_label.map(|s| s.chars().take(200).collect()),
                    stop_label.map(|s| s.chars().take(200).collect()),
                    poly_coords.len(),
                    nodes.len(),
                    chain_bits,
                    ordered_cnt,
                    floating_cnt,
                    unresolved_cnt,
                    cbbox,
                    round_even(ch_wl, 100.0),
                    round_even(mst_lb, 100.0),
                    detour,
                    round_even(mean_hop, 100.0),
                    round_even(p95_hop, 100.0),
                    round_even(max_hop, 100.0),
                    ch_long,
                    ch_cross,
                    poly_bytes,
                );

                Ok(PerChainRes {
                    summary,
                    long_hops,
                    hop_dists,
                    matched_ffs,
                    chain_bits,
                    raw_wl: ch_wl,
                    raw_detour,
                    unresolved_cnt,
                    ch_long,
                    ch_cross,
                    part_name,
                    ff_cnt: nodes.len(),
                    cbbox,
                })
            };

            let eff_w = if num_threads == 0 {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .min(16)
            } else {
                num_threads.clamp(1, 32)
            };

            let per_chain: Vec<PerChainRes> = if eff_w <= 1 || chains.len() <= 2 {
                chains
                    .iter()
                    .enumerate()
                    .map(process_one)
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                let pool = build_pool(eff_w)?;
                pool.install(|| {
                    chains
                        .par_iter()
                        .enumerate()
                        .map(process_one)
                        .collect::<Result<Vec<_>, _>>()
                })?
            };

            let mut summaries: Vec<ChainSummaryRow> = Vec::with_capacity(per_chain.len());
            let mut all_hop_dists: Vec<f64> = Vec::new();
            let mut long_hop_candidates: Vec<LongHopRow> = Vec::new();
            let mut matched_scan_ff_set: FxHashSet<String> = FxHashSet::default();
            let mut part_acc: FxHashMap<String, (usize, usize, i64, f64, Option<[f64; 4]>)> =
                FxHashMap::default();
            let mut unresolved_total = 0usize;
            let mut total_scan_bits = 0i64;
            let mut total_wl = 0.0f64;
            let mut total_long_hops = 0usize;
            let mut total_cross_macro = 0usize;
            let mut chain_bit_counts: Vec<i64> = Vec::new();
            let mut detour_list: Vec<f64> = Vec::new();

            for r in per_chain {
                summaries.push(r.summary);
                all_hop_dists.extend(r.hop_dists);
                long_hop_candidates.extend(r.long_hops);
                for ff in r.matched_ffs {
                    matched_scan_ff_set.insert(ff);
                }
                unresolved_total += r.unresolved_cnt;
                total_scan_bits += r.chain_bits;
                if r.chain_bits > 0 {
                    chain_bit_counts.push(r.chain_bits);
                }
                total_wl += r.raw_wl;
                total_long_hops += r.ch_long;
                total_cross_macro += r.ch_cross;
                if let Some(d) = r.raw_detour {
                    detour_list.push(d);
                }
                let pa = part_acc
                    .entry(r.part_name)
                    .or_insert((0, 0, 0, 0.0, None));
                pa.0 += 1;
                pa.1 += r.ff_cnt;
                pa.2 += r.chain_bits;
                pa.3 += r.raw_wl;
                if let Some((bx0, by0, bx1, by1)) = r.cbbox {
                    match &mut pa.4 {
                        Some(pb) => {
                            if bx0 < pb[0] { pb[0] = bx0; }
                            if by0 < pb[1] { pb[1] = by0; }
                            if bx1 > pb[2] { pb[2] = bx1; }
                            if by1 > pb[3] { pb[3] = by1; }
                        }
                        None => pa.4 = Some([bx0, by0, bx1, by1]),
                    }
                }
            }

            long_hop_candidates.sort_by(|a, b| {
                (u8::from(!a.8))
                    .cmp(&u8::from(!b.8))
                    .then_with(|| b.7.total_cmp(&a.7))
            });
            long_hop_candidates.truncate(400);

            let mut part_entries: Vec<(String, usize, usize, i64, f64, Option<[f64; 4]>)> =
                part_acc
                    .into_iter()
                    .map(|(k, (c, f, b, w, bb))| (k, c, f, b, w, bb))
                    .collect();
            part_entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let partitions: Vec<PartitionRow> = part_entries
                .into_iter()
                .map(|(pname, c, f, b, w, bb)| {
                    (
                        pname.chars().take(160).collect(),
                        c,
                        f,
                        b,
                        round_even(w, 100.0),
                        bb.map(|a| {
                            (
                                round_even(a[0], 100.0),
                                round_even(a[1], 100.0),
                                round_even(a[2], 100.0),
                                round_even(a[3], 100.0),
                            )
                        }),
                    )
                })
                .collect();

            let (min_bits, median_bits, max_bits, imbalance_pct) = if !chain_bit_counts.is_empty() {
                chain_bit_counts.sort_unstable();
                let min_b = chain_bit_counts[0];
                let max_b = *chain_bit_counts.last().unwrap();
                let mid = chain_bit_counts.len() / 2;
                let med = if chain_bit_counts.len() % 2 == 1 {
                    chain_bit_counts[mid] as f64
                } else {
                    0.5 * ((chain_bit_counts[mid - 1] + chain_bit_counts[mid]) as f64)
                };
                let imb = if max_b > 0 {
                    round_even(((max_b - min_b) as f64 / (max_b as f64)) * 100.0, 100.0)
                } else {
                    0.0
                };
                (min_b, round_even(med, 10.0), max_b, imb)
            } else {
                (0, 0.0, 0, 0.0)
            };

            let (g_p95, g_max) = if !all_hop_dists.is_empty() {
                all_hop_dists.sort_unstable_by(|a, b| a.total_cmp(b));
                let idx = ((0.95 * ((all_hop_dists.len() - 1) as f64)) as usize)
                    .min(all_hop_dists.len() - 1);
                (
                    round_even(all_hop_dists[idx], 100.0),
                    round_even(*all_hop_dists.last().unwrap(), 100.0),
                )
            } else {
                (0.0, 0.0)
            };

            let mean_detour = if !detour_list.is_empty() {
                round_even(
                    detour_list.iter().sum::<f64>() / (detour_list.len() as f64),
                    100.0,
                )
            } else {
                1.0
            };

            Ok((
                summaries,
                long_hop_candidates,
                partitions,
                matched_scan_ff_set.len(),
                unresolved_total,
                total_scan_bits,
                min_bits,
                median_bits,
                max_bits,
                imbalance_pct,
                round_even(total_wl, 100.0),
                mean_detour,
                g_p95,
                g_max,
                total_long_hops,
                total_cross_macro,
            ))
        })
        .map_err(PyValueError::new_err)?;

    let (
        summaries,
        long_hops,
        partitions,
        matched_ff_count,
        unresolved_total,
        total_scan_bits,
        min_bits,
        median_bits,
        max_bits,
        imbalance_pct,
        total_wl,
        mean_detour,
        g_p95,
        g_max,
        total_long_hops,
        total_cross_macro,
    ) = built;

    let py_out = PyDict::new(py);
    let py_chains = PyList::empty(py);
    for c in summaries {
        let poly_obj: PyObject = match c.20 {
            Some(ref b) => PyBytes::new(py, b).into_py_any(py)?,
            None => py.None(),
        };
        let items: [PyObject; 21] = [
            c.0.into_py_any(py)?,
            c.1.into_py_any(py)?,
            c.2.into_py_any(py)?,
            c.3.into_py_any(py)?,
            c.4.into_py_any(py)?,
            c.5.into_py_any(py)?,
            c.6.into_py_any(py)?,
            c.7.into_py_any(py)?,
            c.8.into_py_any(py)?,
            c.9.into_py_any(py)?,
            c.10.into_py_any(py)?,
            c.11.into_py_any(py)?,
            c.12.into_py_any(py)?,
            c.13.into_py_any(py)?,
            c.14.into_py_any(py)?,
            c.15.into_py_any(py)?,
            c.16.into_py_any(py)?,
            c.17.into_py_any(py)?,
            c.18.into_py_any(py)?,
            c.19.into_py_any(py)?,
            poly_obj,
        ];
        py_chains.append(PyTuple::new(py, items)?)?;
    }
    py_out.set_item("chains", py_chains)?;
    py_out.set_item("long_hops", long_hops)?;
    py_out.set_item("partitions", partitions)?;
    py_out.set_item("matched_ff_count", matched_ff_count)?;
    py_out.set_item("unresolved_total", unresolved_total)?;
    py_out.set_item("total_scan_bits", total_scan_bits)?;
    py_out.set_item("min_bits", min_bits)?;
    py_out.set_item("median_bits", median_bits)?;
    py_out.set_item("max_bits", max_bits)?;
    py_out.set_item("imbalance_pct", imbalance_pct)?;
    py_out.set_item("total_wl", total_wl)?;
    py_out.set_item("mean_detour", mean_detour)?;
    py_out.set_item("g_p95", g_p95)?;
    py_out.set_item("g_max", g_max)?;
    py_out.set_item("total_long_hops", total_long_hops)?;
    py_out.set_item("total_cross_macro", total_cross_macro)?;
    Ok(py_out.unbind())
}

// ---------------------------------------------------------------------------
// 4. Inter-OCC Single-Linkage Clustering (`scan_pack.py` parity)
// ---------------------------------------------------------------------------

type OccInputRow = (
    i64,                  // id
    f64,                  // cx_um
    f64,                  // cy_um
    (f64, f64, f64, f64), // bbox_um
    Option<String>,       // clock_domain
);

type OccClusterRow = (
    usize,                // cluster_id
    Vec<i64>,             // occ_ids
    usize,                // size
    (f64, f64, f64, f64), // bbox_um
    f64,                  // cx_um
    f64,                  // cy_um
    f64,                  // span_um
    f64,                  // mean_pair_um
    f64,                  // min_pair_um
    Vec<String>,          // clock_domains
);

#[pyfunction]
#[pyo3(signature = (occ_elements, die_bbox_um, threshold_um = None))]
pub fn compute_occ_clustering_rs<'py>(
    py: Python<'py>,
    occ_elements: Vec<OccInputRow>,
    die_bbox_um: (f64, f64, f64, f64),
    threshold_um: Option<f64>,
) -> PyResult<Py<PyDict>> {
    let res = py.allow_threads(|| {
        let (x0, y0, x1, y1) = die_bbox_um;
        let die_w = (x1 - x0).max(1e-6);
        let die_h = (y1 - y0).max(1e-6);
        let die_diag = die_w.hypot(die_h);
        let die_area = die_w * die_h;
        let thresh = match threshold_um {
            Some(t) => t.max(1.0),
            None => round_even((die_diag * 0.05).max(20.0), 10.0),
        };
        let n = occ_elements.len();
        if n == 0 {
            return (
                thresh,
                Vec::<(Option<f64>, Option<i64>, Option<usize>)>::new(),
                Vec::<OccClusterRow>::new(),
                0usize,
                0usize,
                None::<f64>,
                None::<f64>,
                None::<f64>,
                None::<(f64, f64, f64, f64)>,
                0.0f64,
            );
        }

        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut nnd_list: Vec<f64> = Vec::with_capacity(n);
        let mut nnd_peer: Vec<Option<i64>> = vec![None; n];
        let mut nnd_val: Vec<Option<f64>> = vec![None; n];
        let mut min_pair: Option<f64> = None;
        let mut max_pair: Option<f64> = None;

        for i in 0..n {
            let mut best_d = f64::INFINITY;
            let mut best_j: Option<i64> = None;
            let xi = occ_elements[i].1;
            let yi = occ_elements[i].2;
            for j in 0..n {
                if i == j {
                    continue;
                }
                let d = (xi - occ_elements[j].1).hypot(yi - occ_elements[j].2);
                if d < best_d {
                    best_d = d;
                    best_j = Some(occ_elements[j].0);
                }
                if j > i {
                    min_pair = Some(match min_pair {
                        Some(m) => m.min(d),
                        None => d,
                    });
                    max_pair = Some(match max_pair {
                        Some(m) => m.max(d),
                        None => d,
                    });
                    if d <= thresh {
                        adj[i].push(j);
                        adj[j].push(i);
                    }
                }
            }
            if let Some(bj) = best_j {
                nnd_val[i] = Some(round_even(best_d, 100.0));
                nnd_peer[i] = Some(bj);
                nnd_list.push(best_d);
            }
        }

        let mut visited = vec![false; n];
        let mut raw_clusters: Vec<Vec<usize>> = Vec::new();
        for i in 0..n {
            if visited[i] {
                continue;
            }
            let mut comp = Vec::new();
            let mut q = VecDeque::new();
            q.push_back(i);
            visited[i] = true;
            while let Some(u) = q.pop_front() {
                comp.push(u);
                for &v in &adj[u] {
                    if !visited[v] {
                        visited[v] = true;
                        q.push_back(v);
                    }
                }
            }
            if comp.len() >= 2 {
                comp.sort_unstable();
                raw_clusters.push(comp);
            }
        }

        let mut cluster_rows: Vec<((isize, f64, i64), Vec<usize>, OccClusterRow)> = Vec::new();
        for comp in raw_clusters {
            let mut bx0 = f64::INFINITY;
            let mut by0 = f64::INFINITY;
            let mut bx1 = f64::NEG_INFINITY;
            let mut by1 = f64::NEG_INFINITY;
            let mut sum_x = 0.0f64;
            let mut sum_y = 0.0f64;
            let mut dom_set: BTreeSet<String> = BTreeSet::new();
            let mut occ_ids: Vec<i64> = Vec::with_capacity(comp.len());
            for &i in &comp {
                let (oid, cx, cy, bb, ref dom) = occ_elements[i];
                bx0 = bx0.min(bb.0);
                by0 = by0.min(bb.1);
                bx1 = bx1.max(bb.2);
                by1 = by1.max(bb.3);
                sum_x += cx;
                sum_y += cy;
                if let Some(d) = dom {
                    if !d.is_empty() {
                        dom_set.insert(d.clone());
                    }
                }
                occ_ids.push(oid);
            }
            let cnt_f = comp.len() as f64;
            let cx = sum_x / cnt_f;
            let cy = sum_y / cnt_f;
            let span = (bx1 - bx0).hypot(by1 - by0);
            let mut p_sum = 0.0f64;
            let mut p_cnt = 0usize;
            let mut min_p = f64::INFINITY;
            for a in 0..comp.len() {
                let ia = comp[a];
                for b in (a + 1)..comp.len() {
                    let ib = comp[b];
                    let d = (occ_elements[ia].1 - occ_elements[ib].1)
                        .hypot(occ_elements[ia].2 - occ_elements[ib].2);
                    p_sum += d;
                    p_cnt += 1;
                    if d < min_p {
                        min_p = d;
                    }
                }
            }
            let mean_p = if p_cnt > 0 { p_sum / (p_cnt as f64) } else { 0.0 };
            let min_p_val = if p_cnt > 0 { min_p } else { 0.0 };
            let domains: Vec<String> = dom_set.into_iter().take(64).collect();
            let key = (-(comp.len() as isize), span, occ_ids[0]);
            let row: OccClusterRow = (
                0,
                occ_ids,
                comp.len(),
                (
                    round_even(bx0, 100.0),
                    round_even(by0, 100.0),
                    round_even(bx1, 100.0),
                    round_even(by1, 100.0),
                ),
                round_even(cx, 100.0),
                round_even(cy, 100.0),
                round_even(span, 100.0),
                round_even(mean_p, 100.0),
                round_even(min_p_val, 100.0),
                domains,
            );
            cluster_rows.push((key, comp, row));
        }

        cluster_rows.sort_by(|a, b| {
            a.0 .0
                .cmp(&b.0 .0)
                .then_with(|| a.0 .1.total_cmp(&b.0 .1))
                .then_with(|| a.0 .2.cmp(&b.0 .2))
        });

        let mut idx_to_cluster: Vec<Option<usize>> = vec![None; n];
        let mut clusters: Vec<OccClusterRow> = Vec::with_capacity(cluster_rows.len());
        let mut clustered_count = 0usize;
        let mut max_cluster_size = 0usize;
        for (cid, (_k, comp, mut row)) in cluster_rows.into_iter().enumerate() {
            row.0 = cid;
            if row.2 > max_cluster_size {
                max_cluster_size = row.2;
            }
            for i in comp {
                idx_to_cluster[i] = Some(cid);
                clustered_count += 1;
            }
            clusters.push(row);
        }

        let per_occ: Vec<(Option<f64>, Option<i64>, Option<usize>)> = (0..n)
            .map(|i| (nnd_val[i], nnd_peer[i], idx_to_cluster[i]))
            .collect();

        let mut hx0 = f64::INFINITY;
        let mut hy0 = f64::INFINITY;
        let mut hx1 = f64::NEG_INFINITY;
        let mut hy1 = f64::NEG_INFINITY;
        for el in &occ_elements {
            hx0 = hx0.min(el.3 .0);
            hy0 = hy0.min(el.3 .1);
            hx1 = hx1.max(el.3 .2);
            hy1 = hy1.max(el.3 .3);
        }
        let hull_area = (hx1 - hx0).max(0.0) * (hy1 - hy0).max(0.0);
        let spread_ratio = if die_area > 0.0 {
            round_even((hull_area / die_area).clamp(0.0, 1.0), 10_000.0)
        } else {
            0.0
        };
        let median_nnd = if !nnd_list.is_empty() {
            nnd_list.sort_unstable_by(|a, b| a.total_cmp(b));
            let mid = nnd_list.len() / 2;
            let raw_m = if nnd_list.len() % 2 == 1 {
                nnd_list[mid]
            } else {
                0.5 * (nnd_list[mid - 1] + nnd_list[mid])
            };
            Some(round_even(raw_m, 100.0))
        } else {
            None
        };

        (
            thresh,
            per_occ,
            clusters,
            clustered_count,
            max_cluster_size,
            min_pair.map(|v| round_even(v, 100.0)),
            median_nnd,
            max_pair.map(|v| round_even(v, 100.0)),
            Some((
                round_even(hx0, 100.0),
                round_even(hy0, 100.0),
                round_even(hx1, 100.0),
                round_even(hy1, 100.0),
            )),
            spread_ratio,
        )
    });

    let py_out = PyDict::new(py);
    py_out.set_item("threshold_um", res.0)?;
    py_out.set_item("per_occ", res.1)?;
    py_out.set_item("clusters", res.2)?;
    py_out.set_item("clustered_occ_count", res.3)?;
    py_out.set_item("max_cluster_size", res.4)?;
    py_out.set_item("min_pair_um", res.5)?;
    py_out.set_item("median_nnd_um", res.6)?;
    py_out.set_item("max_pair_um", res.7)?;
    py_out.set_item("hull_bbox_um", res.8)?;
    py_out.set_item("spread_area_ratio", res.9)?;
    Ok(py_out.unbind())
}

/// Parallel Rust DEF `COMPONENTS` scanner for `scan_extractor.py`:
/// resolves exact chain instance coordinates + exact/prefix DFT spec bbox/centroid/count accumulators.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (def_path, comp_ranges, dbu, master_half_wh, needed_insts, exact_specs, prefix_specs, num_specs, num_threads))]
pub fn scan_def_components_for_scan_rs(
    py: Python<'_>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    dbu: f64,
    master_half_wh: HashMap<Vec<u8>, (f64, f64)>,
    needed_insts: Vec<Vec<u8>>,
    exact_specs: HashMap<Vec<u8>, Vec<usize>>,
    prefix_specs: HashMap<Vec<u8>, Vec<(Vec<u8>, usize)>>,
    num_specs: usize,
    num_threads: usize,
) -> PyResult<(HashMap<String, (f64, f64)>, Vec<[f64; 7]>)> {
    if needed_insts.is_empty() && exact_specs.is_empty() && prefix_specs.is_empty() {
        return Ok((
            HashMap::new(),
            vec![[0.0, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, 0.0, 0.0]; num_specs],
        ));
    }

    let res = py.allow_threads(|| -> Result<(HashMap<String, (f64, f64)>, Vec<[f64; 7]>), String> {
        let need_set: FxHashSet<Vec<u8>> = needed_insts.into_iter().collect();
        let exact_map: FxHashMap<Vec<u8>, Vec<usize>> = exact_specs.into_iter().collect();
        let pfx_map: FxHashMap<Vec<u8>, Vec<(Vec<u8>, usize)>> = prefix_specs.into_iter().collect();
        let mwh_map: FxHashMap<Vec<u8>, (f64, f64)> = master_half_wh.into_iter().collect();
        let inv_dbu = 1.0 / dbu.max(1.0);

        let empty_acc = || -> Vec<[f64; 7]> {
            vec![[0.0, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, 0.0, 0.0]; num_specs]
        };

        let scan_slice = |raw_slice: &[u8]| -> (Vec<(String, (f64, f64))>, Vec<[f64; 7]>) {
            let cleaned = strip_def_comments_and_quotes(raw_slice);
            let slice: &[u8] = &cleaned;
            let mut found_coords: Vec<(String, (f64, f64))> = Vec::new();
            let mut accs = empty_acc();
            let mut pos = 0usize;
            let slen = slice.len();
            let mut clean_i: Vec<u8> = Vec::with_capacity(256);
            let mut clean_m: Vec<u8> = Vec::with_capacity(128);

            while pos < slen {
                let next_semi = memchr::memchr(b';', &slice[pos..])
                    .map(|r| pos + r)
                    .unwrap_or(slen);
                let st_s = trim_ascii(&slice[pos..next_semi]);
                pos = if next_semi < slen { next_semi + 1 } else { slen };
                if st_s.len() < 6 || st_s[0] != b'-' || !st_s[1].is_ascii_whitespace() {
                    continue;
                }
                let rest = trim_ascii(&st_s[1..]);
                let mut i = 0usize;
                while i < rest.len() && !rest[i].is_ascii_whitespace() {
                    i += 1;
                }
                let raw_inst = &rest[..i];
                let inst_slice: &[u8] = if memchr::memchr(b'\\', raw_inst).is_none() {
                    raw_inst
                } else {
                    clean_i.clear();
                    for &b in raw_inst {
                        if b != b'\\' {
                            clean_i.push(b);
                        }
                    }
                    &clean_i
                };

                let is_needed = need_set.contains(inst_slice);
                let exact_hits = if exact_map.is_empty() {
                    None
                } else {
                    exact_map.get(inst_slice)
                };
                let pfx_cands = if pfx_map.is_empty() {
                    None
                } else {
                    memchr::memchr(b'/', inst_slice)
                        .filter(|&sp| sp > 0)
                        .and_then(|sp| pfx_map.get(&inst_slice[..sp]))
                };
                if !is_needed && exact_hits.is_none() && pfx_cands.is_none() {
                    continue;
                }
                let mut matched_pfx_idxs: Vec<usize> = Vec::new();
                if let Some(cands) = pfx_cands {
                    for (hp_slash, sidx) in cands {
                        if inst_slice.starts_with(hp_slash) {
                            matched_pfx_idxs.push(*sidx);
                        }
                    }
                }
                if !is_needed && exact_hits.is_none() && matched_pfx_idxs.is_empty() {
                    continue;
                }

                while i < rest.len() && rest[i].is_ascii_whitespace() {
                    i += 1;
                }
                let m_start = i;
                while i < rest.len() && !rest[i].is_ascii_whitespace() {
                    i += 1;
                }
                if i <= m_start {
                    continue;
                }
                let raw_master = &rest[m_start..i];
                let Some((xi, yi, _orient)) = parse_comp_placement(&rest[i..]) else {
                    continue;
                };
                let mut cx = (xi as f64) * inv_dbu;
                let mut cy = (yi as f64) * inv_dbu;
                if !mwh_map.is_empty() {
                    let m_slice: &[u8] = if memchr::memchr(b'\\', raw_master).is_none() {
                        raw_master
                    } else {
                        clean_m.clear();
                        for &b in raw_master {
                            if b != b'\\' {
                                clean_m.push(b);
                            }
                        }
                        &clean_m
                    };
                    if let Some(&(hw, hh)) = mwh_map.get(m_slice) {
                        cx += hw;
                        cy += hh;
                    }
                }
                if is_needed {
                    found_coords.push((String::from_utf8_lossy(inst_slice).into_owned(), (cx, cy)));
                }
                let upd = |accs: &mut Vec<[f64; 7]>, sidx: usize| {
                    let a = &mut accs[sidx];
                    a[0] += 1.0;
                    if cx < a[1] { a[1] = cx; }
                    if cy < a[2] { a[2] = cy; }
                    if cx > a[3] { a[3] = cx; }
                    if cy > a[4] { a[4] = cy; }
                    a[5] += cx;
                    a[6] += cy;
                };
                if let Some(eh) = exact_hits {
                    for &sidx in eh {
                        upd(&mut accs, sidx);
                    }
                }
                for sidx in matched_pfx_idxs {
                    upd(&mut accs, sidx);
                }
            }
            (found_coords, accs)
        };

        let merge_acc = |dst: &mut Vec<[f64; 7]>, src: &[[f64; 7]]| {
            for (d, s) in dst.iter_mut().zip(src.iter()) {
                if s[0] > 0.0 {
                    d[0] += s[0];
                    if s[1] < d[1] { d[1] = s[1]; }
                    if s[2] < d[2] { d[2] = s[2]; }
                    if s[3] > d[3] { d[3] = s[3]; }
                    if s[4] > d[4] { d[4] = s[4]; }
                    d[5] += s[5];
                    d[6] += s[6];
                }
            }
        };

        let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
        let mut out_coords: HashMap<String, (f64, f64)> = HashMap::new();
        let mut out_accs = empty_acc();

        if !is_gz && !comp_ranges.is_empty() {
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 {
                return Ok((out_coords, out_accs));
            }
            let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
            let data: &[u8] = &mmap;
            let total: usize = comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
            let n_threads = num_threads.max(1).min(32);
            let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                n_threads * 2
            } else {
                1
            };
            let sub_ranges = split_mmap_semicolon_ranges(
                data,
                &comp_ranges,
                target_slices,
                (total / target_slices.max(1)).max(256 * 1024),
            );
            let pool = build_pool(n_threads)?;
            let parts: Vec<(Vec<(String, (f64, f64))>, Vec<[f64; 7]>)> = pool.install(|| {
                sub_ranges
                    .par_iter()
                    .map(|&(start, end)| scan_slice(&data[start..end]))
                    .collect()
            });
            for (coords, accs) in parts {
                for (k, v) in coords {
                    out_coords.insert(k, v);
                }
                merge_acc(&mut out_accs, &accs);
            }
            return Ok((out_coords, out_accs));
        }

        stream_def_gz_section_chunks(
            Path::new(&def_path),
            b"COMPONENTS",
            4 * 1024 * 1024,
            |sl| {
                let (coords, accs) = scan_slice(sl);
                for (k, v) in coords {
                    out_coords.insert(k, v);
                }
                merge_acc(&mut out_accs, &accs);
                Ok(())
            },
        )?;
        Ok((out_coords, out_accs))
    });
    res.map_err(PyValueError::new_err)
}
