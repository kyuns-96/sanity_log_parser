//! High-throughput Rust CTS Extraction & Pack Assembly Kernels (`cts_extract_rs`):
//!
//! 1. `parse_cts_tsv_dump_rs`: Streaming `.tsv`/`.tsv.gz` CTS dump parser (ICC2/FC/Innovus).
//! 2. `scan_def_sram_recovery_nets_rs`: Parallel mmap/gz DEF `NETS` scanner recovering SRAM CLK
//!    sinks on leaf nets missing `+ USE CLOCK` (eliminates full 5-20 GB pure-Python DEF re-scan).
//! 3. `extract_cts_graph_rs`: Full DEF clock-tree graph construction, SDC `clock_specs` matching,
//!    LEF/routed-wire `_NetSegEndpointIndex` pin coordinate resolution, Kahn topological execution,
//!    `_run_clock_bfs`, and unmatched-net diagnostic BFS completely in GIL-free Rust.
//! 4. `build_cts_pack_rows_rs`: Full `build_cts_pack_from_raw` compute core (32x32 Hard Macro
//!    spatial grid + polygon interior tests, 1000-bound polygon + fnmatch resolution, cycle-safe
//!    multi-parent clock DAG + `CtsClockSet` fusion, node/sink/route deduplication, bottom-up
//!    subtree sink counts, latency/skew/slew histograms, and u16/i32 quantization).

use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyDict, PyList, PyTuple};
use pyo3::IntoPyObjectExt;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::sdc_rs::fnmatch_case;
use crate::util::{
    build_pool, count_preceding_backslashes_pub, eq_ignore_ascii_case, maybe_gunzip_bytes,
    parse_i64_ascii, split_mmap_semicolon_ranges, stream_def_gz_section_chunks,
    strip_def_comments_and_quotes, trim_ascii, unescape_def_bytes, unescape_def_name_str,
};

const CTS_NO_TIMING_I32: i32 = -2_147_483_648;
const CTS_NO_SKEW_I16: i16 = -32_768;
const CTS_NO_BOUND: u16 = 65_535;
const CTS_NO_SKEW_GROUP: u16 = 65_535;

const CTS_ROLE_ROOT: u8 = 0;
const CTS_ROLE_BUF: u8 = 1;
const CTS_ROLE_INV: u8 = 2;
const CTS_ROLE_ICG: u8 = 3;
const CTS_ROLE_MUX: u8 = 4;
const CTS_ROLE_DIV: u8 = 5;
const CTS_ROLE_LOGIC: u8 = 6;

const CTS_NODE_FLAG_RECONVERGENT: u8 = 1 << 0;
const CTS_NODE_FLAG_OUT_OF_BOUND: u8 = 1 << 1;
const CTS_NODE_FLAG_SLEW_VIOL: u8 = 1 << 2;

const CTS_SINK_FLAG_MACRO_CLK: u8 = 1 << 0;
const CTS_SINK_FLAG_LATCH: u8 = 1 << 1;
const CTS_SINK_FLAG_OUT_OF_BOUND: u8 = 1 << 2;
const CTS_SINK_FLAG_SKEW_OUTLIER: u8 = 1 << 3;
const CTS_SINK_FLAG_SLEW_VIOL: u8 = 1 << 4;

const CTS_ROUTE_FLAG_TRUNK: u8 = 1 << 0;
const CTS_ROUTE_FLAG_LEAF: u8 = 1 << 1;
const CTS_ROUTE_FLAG_NDR: u8 = 1 << 2;
const CTS_ROUTE_FLAG_SHIELD: u8 = 1 << 3;

#[inline]
fn round_even(v: f64, scale: f64) -> f64 {
    let r = (v * scale).round_ties_even() / scale;
    if r == 0.0 { 0.0 } else { r }
}

#[inline]
fn quantize_coord_u16(val: f64, lo: f64, hi: f64) -> u16 {
    let span = hi - lo;
    if span <= 1e-9 {
        return 0;
    }
    let q = (((val - lo) / span) * 65535.0).round_ties_even();
    if q <= 0.0 {
        0
    } else if q >= 65535.0 {
        65535
    } else {
        q as u16
    }
}

#[inline]
fn norm_inst_key(name: &str) -> String {
    let cleaned = if name.contains('\\') {
        name.replace('\\', "")
    } else {
        name.to_string()
    };
    cleaned.trim().trim_start_matches('/').to_string()
}

#[inline]
fn is_placeholder_pin(s: &str) -> bool {
    let u = s.trim().to_ascii_uppercase();
    matches!(u.as_str(), "" | "-" | "NA" | "N/A" | "NONE" | "NULL")
}

#[inline]
fn clean_opt_token(s: &str) -> String {
    let t = s.trim();
    if is_placeholder_pin(t) {
        String::new()
    } else {
        t.to_string()
    }
}

#[inline]
fn parse_bool_str(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "y"
    )
}

#[inline]
fn parse_opt_f64(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() || t == "-" || t == "NA" {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

#[inline]
fn role_name_to_id(role: &str) -> u8 {
    match role.to_ascii_lowercase().as_str() {
        "root" => CTS_ROLE_ROOT,
        "buf" | "buffer" => CTS_ROLE_BUF,
        "inv" | "inverter" => CTS_ROLE_INV,
        "icg" | "clock_gate" | "cg" => CTS_ROLE_ICG,
        "mux" => CTS_ROLE_MUX,
        "div" | "divider" => CTS_ROLE_DIV,
        "logic" => CTS_ROLE_LOGIC,
        _ => CTS_ROLE_BUF,
    }
}

#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_scan_clock_leaf(leaf: &str) -> bool {
    // (?:^|[_/-])(?:scan|test|dft|atpg|bist|mbist|jtag|tck|occ|edt|ate)(?:$|[_/-]|\d|clk|clock|mode)
    let low = leaf.to_ascii_lowercase();
    let b = low.as_bytes();
    let kws: &[&[u8]] = &[
        b"mbist", b"scan", b"test", b"atpg", b"bist", b"jtag", b"dft", b"tck", b"occ", b"edt",
        b"ate",
    ];
    for &kw in kws {
        let mut pos = 0usize;
        while let Some(rel) = memmem::find(&b[pos..], kw) {
            let idx = pos + rel;
            let pre_ok = idx == 0 || matches!(b[idx - 1], b'_' | b'/' | b'-');
            let end = idx + kw.len();
            let post_ok = end == b.len()
                || matches!(b[end], b'_' | b'/' | b'-')
                || b[end].is_ascii_digit()
                || b[end..].starts_with(b"clk")
                || b[end..].starts_with(b"clock")
                || b[end..].starts_with(b"mode");
            if pre_ok && post_ok {
                return true;
            }
            pos = idx + 1;
        }
    }
    false
}

fn is_macro_clk_pin(pin: &str) -> bool {
    // ^(?:[ABRW]?CLK\w*|CLK\w*|CK[0-9A-Z_]*|CP[0-9A-Z_]*|GCLK\w*|MECLK\w*|MCLK\w*)$
    let up = pin.to_ascii_uppercase();
    let b = up.as_bytes();
    if b.is_empty() || !b.iter().all(|&c| is_word_byte(c)) {
        return false;
    }
    if b.starts_with(b"CLK")
        || b.starts_with(b"GCLK")
        || b.starts_with(b"MECLK")
        || b.starts_with(b"MCLK")
        || b.starts_with(b"CK")
        || b.starts_with(b"CP")
    {
        return true;
    }
    b.len() >= 4
        && matches!(b[0], b'A' | b'B' | b'R' | b'W')
        && &b[1..4] == b"CLK"
}

fn is_clk_icg_master(master: &str) -> bool {
    // (?:icg|clkgate|cglp|cg_|_cg\b|latch_?cg|cklnqd|cklh|ckg|clkg|lcb)
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    if memmem::find(b, b"icg").is_some()
        || memmem::find(b, b"clkgate").is_some()
        || memmem::find(b, b"cglp").is_some()
        || memmem::find(b, b"cg_").is_some()
        || memmem::find(b, b"latchcg").is_some()
        || memmem::find(b, b"latch_cg").is_some()
        || memmem::find(b, b"cklnqd").is_some()
        || memmem::find(b, b"cklh").is_some()
        || memmem::find(b, b"ckg").is_some()
        || memmem::find(b, b"clkg").is_some()
        || memmem::find(b, b"lcb").is_some()
    {
        return true;
    }
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&b[pos..], b"_cg") {
        let end = pos + rel + 3;
        if end == b.len() || !is_word_byte(b[end]) {
            return true;
        }
        pos = pos + rel + 1;
    }
    false
}

fn is_clk_inv_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkinv").is_some()
        || memmem::find(b, b"ckinv").is_some()
        || memmem::find(b, b"cki_").is_some()
        || memmem::find(b, b"invc").is_some()
        || memmem::find(b, b"clk_inv").is_some()
}

fn is_clk_mux_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkmux").is_some()
        || memmem::find(b, b"ckmux").is_some()
        || memmem::find(b, b"muxc").is_some()
        || memmem::find(b, b"clk_mux").is_some()
}

fn is_clk_div_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkdiv").is_some()
        || memmem::find(b, b"ckdiv").is_some()
        || memmem::find(b, b"divc").is_some()
        || memmem::find(b, b"clk_div").is_some()
}

fn is_clk_buf_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkbuf").is_some()
        || memmem::find(b, b"ckbuf").is_some()
        || memmem::find(b, b"ckb_").is_some()
        || memmem::find(b, b"bufc").is_some()
        || memmem::find(b, b"clk_buf").is_some()
        || memmem::find(b, b"cts_buf").is_some()
        || memmem::find(b, b"cts_inv").is_some()
        || memmem::find(b, b"ckbd").is_some()
        || memmem::find(b, b"cknd").is_some()
}

fn is_latch_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"latch").is_some()
        || memmem::find(b, b"dlh").is_some()
        || memmem::find(b, b"dll").is_some()
}

fn is_clk_cell_master(master: &str) -> bool {
    is_clk_icg_master(master)
        || is_clk_buf_master(master)
        || is_clk_inv_master(master)
        || is_clk_mux_master(master)
        || is_clk_div_master(master)
}

fn is_divider_ff_master(master: &str) -> bool {
    if is_clk_cell_master(master) {
        return false;
    }
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"dff").is_some()
        || memmem::find(b, b"sdff").is_some()
        || memmem::find(b, b"ff_").is_some()
        || memmem::find(b, b"flop").is_some()
        || memmem::find(b, b"dfq").is_some()
        || memmem::find(b, b"sdfq").is_some()
        || memmem::find(b, b"msff").is_some()
}

fn infer_role_from_master(master: &str) -> &'static str {
    if is_clk_icg_master(master) || is_latch_master(master) {
        return "icg";
    }
    if is_clk_mux_master(master) {
        return "mux";
    }
    if is_clk_div_master(master) {
        return "div";
    }
    if is_clk_inv_master(master) {
        return "inv";
    }
    if is_clk_buf_master(master) {
        return "buf";
    }
    "logic"
}

fn is_pll_macro(drv_name: &str, drv_master: &str) -> bool {
    let comb = format!("{drv_name} {drv_master}").to_ascii_lowercase();
    let b = comb.as_bytes();
    memmem::find(b, b"pll").is_some()
        || memmem::find(b, b"dll").is_some()
        || memmem::find(b, b"cmu").is_some()
        || memmem::find(b, b"clkgen").is_some()
        || memmem::find(b, b"osc").is_some()
}

// ---------------------------------------------------------------------------
// Geometry helpers (exact parity with common/floorplan/models.py)
// ---------------------------------------------------------------------------

#[inline]
fn oriented_size(width: f64, height: f64, orient: &str) -> (f64, f64) {
    if matches!(orient, "E" | "W" | "FE" | "FW") {
        (height, width)
    } else {
        (width, height)
    }
}

#[inline]
fn transform_local_point(
    u: f64,
    v: f64,
    width: f64,
    height: f64,
    orient: &str,
    llx: f64,
    lly: f64,
) -> (f64, f64) {
    let (wx, wy) = match orient {
        "N" => (llx + u, lly + v),
        "S" => (llx + width - u, lly + height - v),
        "FN" => (llx + width - u, lly + v),
        "FS" => (llx + u, lly + height - v),
        "W" => (llx + height - v, lly + u),
        "E" => (llx + v, lly + width - u),
        "FW" => (llx + v, lly + u),
        "FE" => (llx + height - v, lly + width - u),
        _ => (llx + u, lly + v),
    };
    (round_even(wx, 10_000.0), round_even(wy, 10_000.0))
}

#[inline]
fn dist_point_to_seg(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let len2 = dx * dx + dy * dy;
    if len2 <= 1e-12 {
        return ((px - ax) * (px - ax) + (py - ay) * (py - ay)).sqrt();
    }
    let t = (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0);
    let cx = ax + t * dx;
    let cy = ay + t * dy;
    ((px - cx) * (px - cx) + (py - cy) * (py - cy)).sqrt()
}

fn point_in_polygon(
    px: f64,
    py: f64,
    poly: &[(f64, f64)],
    include_boundary: bool,
    eps: f64,
) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    for i in 0..n {
        let (ax, ay) = poly[i];
        let (bx, by) = poly[(i + 1) % n];
        if dist_point_to_seg(px, py, ax, ay, bx, by) <= eps {
            return include_boundary;
        }
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = poly[i];
        let (xj, yj) = poly[j];
        if (yi > py) != (yj > py) {
            let x_int = (xj - xi) * (py - yi) / (yj - yi) + xi;
            if px < x_int {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

// ---------------------------------------------------------------------------
// 1. Streaming TSV / TSV.gz CTS Dump Parser (`parse_cts_tsv_dump_rs`)
// ---------------------------------------------------------------------------

fn parse_source_pins_two(extra: &str, root_pin: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen: FxHashSet<String> = FxHashSet::default();
    for raw in [extra, root_pin] {
        for part in raw.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
            let tok = part.trim().trim_matches(|c| c == '{' || c == '}');
            if tok.is_empty() || is_placeholder_pin(tok) {
                continue;
            }
            if seen.insert(tok.to_string()) {
                out.push(tok.to_string());
            }
        }
    }
    out
}

fn extract_comment_kv(line: &str, key_upper: &str) -> Option<String> {
    let up = line.to_ascii_uppercase();
    let b = up.as_bytes();
    let kb = key_upper.as_bytes();
    let rel = memmem::find(b, kb)?;
    let mut p = rel + kb.len();
    while p < b.len() && b[p].is_ascii_whitespace() {
        p += 1;
    }
    if p >= b.len() || b[p] != b'=' {
        return None;
    }
    p += 1;
    while p < b.len() && b[p].is_ascii_whitespace() {
        p += 1;
    }
    let start = p;
    while p < b.len() && !b[p].is_ascii_whitespace() {
        p += 1;
    }
    if p > start {
        Some(line[start..p].to_string())
    } else {
        None
    }
}

type TsvClockRow = (String, String, f64, f64, String, bool, String, Option<f64>, Vec<String>);
type TsvBoundRow = (String, String, Vec<(f64, f64)>, Vec<String>);
type TsvNodeRow = (i64, i64, String, i64, String, f64, f64, Option<f64>, Option<f64>, i64, String, String, String, bool);
type TsvSinkRow = (i64, String, i64, f64, f64, Option<f64>, Option<f64>, Option<f64>, bool, bool, String, String, String, String, String, bool);
type TsvRouteRow = (String, String, i64, f64, f64, f64, f64, f64, bool, bool, bool, bool);

#[pyfunction]
#[pyo3(signature = (path))]
pub fn parse_cts_tsv_dump_rs<'py>(py: Python<'py>, path: String) -> PyResult<Py<PyDict>> {
    struct TsvOut {
        source_tool: String,
        corner: String,
        clocks: Vec<TsvClockRow>,
        bounds: Vec<TsvBoundRow>,
        nodes: Vec<TsvNodeRow>,
        sinks: Vec<TsvSinkRow>,
        routes: Vec<TsvRouteRow>,
    }

    let parsed = py
        .allow_threads(|| -> Result<TsvOut, String> {
            let p = Path::new(&path);
            let mut fh = File::open(p).map_err(|e| format!("Failed to open CTS dump: {e}"))?;
            let mut raw = Vec::new();
            fh.read_to_end(&mut raw)
                .map_err(|e| format!("Failed to read CTS dump: {e}"))?;
            let bytes = if path.to_ascii_lowercase().ends_with(".gz") {
                maybe_gunzip_bytes(&raw, 1024 * 1024 * 1024)?
            } else {
                raw
            };
            let text = String::from_utf8_lossy(&bytes);

            let mut source_tool = "def".to_string();
            let mut corner = String::new();
            let mut clocks: Vec<TsvClockRow> = Vec::new();
            let mut bounds: Vec<TsvBoundRow> = Vec::new();
            let mut nodes: Vec<TsvNodeRow> = Vec::new();
            let mut sinks: Vec<TsvSinkRow> = Vec::new();
            let mut routes: Vec<TsvRouteRow> = Vec::new();

            for raw_line in text.split('\n') {
                let s = raw_line.trim();
                if s.is_empty() {
                    continue;
                }
                if s.starts_with('#') {
                    if let Some(tval) = extract_comment_kv(s, "TOOL") {
                        let tl = tval.to_ascii_lowercase();
                        if matches!(tl.as_str(), "icc2" | "fc" | "innovus" | "def" | "mixed") {
                            source_tool = tl;
                        }
                    }
                    if let Some(cval) = extract_comment_kv(s, "CORNER") {
                        corner = cval.chars().take(120).collect();
                    } else if corner.is_empty() {
                        if let Some(sval) = extract_comment_kv(s, "SCENARIO") {
                            corner = sval.chars().take(120).collect();
                        }
                    }
                    continue;
                }
                let cols: Vec<&str> = s.split('\t').collect();
                if cols.is_empty() {
                    continue;
                }
                let tag = cols[0].to_ascii_uppercase();
                match tag.as_str() {
                    "CLOCK" if cols.len() >= 5 => {
                        let cname = cols[1].trim();
                        if cname.is_empty() {
                            continue;
                        }
                        let raw_rpin = if is_placeholder_pin(cols[2]) {
                            ""
                        } else {
                            cols[2].trim()
                        };
                        let extra_src = if cols.len() > 9 { cols[9].trim() } else { "" };
                        let src_pins = parse_source_pins_two(extra_src, raw_rpin);
                        let resolved_rpin = src_pins
                            .first()
                            .cloned()
                            .unwrap_or_else(|| raw_rpin.to_string());
                        let rx = cols[3]
                            .trim()
                            .parse::<f64>()
                            .map_err(|e| format!("Invalid CLOCK root_x: {e}"))?;
                        let ry = cols[4]
                            .trim()
                            .parse::<f64>()
                            .map_err(|e| format!("Invalid CLOCK root_y: {e}"))?;
                        let parent_clk: String = if cols.len() > 5 && !is_placeholder_pin(cols[5]) {
                            cols[5].trim().chars().take(256).collect()
                        } else {
                            String::new()
                        };
                        let is_gen = (cols.len() > 6 && parse_bool_str(cols[6]))
                            || !parent_clk.is_empty();
                        let gen_rule: String = if cols.len() > 7 && !is_placeholder_pin(cols[7]) {
                            cols[7].trim().chars().take(32).collect()
                        } else {
                            String::new()
                        };
                        let p_ns = if cols.len() > 8 {
                            parse_opt_f64(cols[8]).filter(|&v| v > 0.0)
                        } else {
                            None
                        };
                        clocks.push((
                            cname.to_string(),
                            resolved_rpin,
                            rx,
                            ry,
                            parent_clk,
                            is_gen,
                            gen_rule,
                            p_ns,
                            src_pins,
                        ));
                    }
                    "BOUND" if cols.len() >= 4 => {
                        let bt_raw = cols[2].to_ascii_lowercase();
                        let btype = if matches!(
                            bt_raw.as_str(),
                            "fence" | "guide" | "soft" | "exclusive" | "movebound" | "region"
                        ) {
                            bt_raw
                        } else {
                            "movebound".to_string()
                        };
                        let vals: Vec<f64> = cols[3]
                            .split(',')
                            .filter_map(|v| {
                                let t = v.trim();
                                if t.is_empty() { None } else { t.parse::<f64>().ok() }
                            })
                            .collect();
                        if vals.len() >= 4 {
                            let (x0, y0, x1, y1) = (vals[0], vals[1], vals[2], vals[3]);
                            let pats: Vec<String> = if cols.len() > 4 {
                                cols[4]
                                    .split(',')
                                    .map(|p| p.trim().to_string())
                                    .filter(|p| !p.is_empty())
                                    .take(64)
                                    .collect()
                            } else {
                                Vec::new()
                            };
                            bounds.push((
                                cols[1].chars().take(256).collect(),
                                btype,
                                vec![(x0, y0), (x1, y0), (x1, y1), (x0, y1)],
                                pats,
                            ));
                        }
                    }
                    "NODE" if cols.len() >= 11 => {
                        let nid = cols[1].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let pid = cols[2].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let dep = cols[4].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let x = cols[6].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let y = cols[7].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let arr = parse_opt_f64(cols[8]);
                        let slew = parse_opt_f64(cols[9]);
                        let fo = cols[10].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let sg = if cols.len() > 11 { clean_opt_token(cols[11]) } else { String::new() };
                        let bnd = if cols.len() > 12 { clean_opt_token(cols[12]) } else { String::new() };
                        let hint = if cols.len() > 13 { clean_opt_token(cols[13]) } else { String::new() };
                        let sviol = cols.len() > 14 && parse_bool_str(cols[14]);
                        nodes.push((
                            nid,
                            pid,
                            cols[3].to_string(),
                            dep,
                            cols[5].to_ascii_lowercase(),
                            x,
                            y,
                            arr,
                            slew,
                            fo,
                            sg,
                            bnd,
                            hint,
                            sviol,
                        ));
                    }
                    "SINK" if cols.len() >= 9 => {
                        let pid = cols[1].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let dep = cols[3].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let x = cols[4].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let y = cols[5].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let arr = parse_opt_f64(cols[6]);
                        let slew = parse_opt_f64(cols[7]);
                        let is_mac = parse_bool_str(cols[8]);
                        let col_mac = if cols.len() > 9 { clean_opt_token(cols[9]) } else { String::new() };
                        let col_pin = if cols.len() > 10 { clean_opt_token(cols[10]) } else { String::new() };
                        let col_sg = if cols.len() > 11 { clean_opt_token(cols[11]) } else { String::new() };
                        let col_bnd = if cols.len() > 12 { clean_opt_token(cols[12]) } else { String::new() };
                        let col_hint = if cols.len() > 13 { clean_opt_token(cols[13]) } else { String::new() };
                        let col_skew = if cols.len() > 14 { parse_opt_f64(cols[14]) } else { None };
                        let col_latch = cols.len() > 15 && parse_bool_str(cols[15]);
                        let col_sviol = cols.len() > 16 && parse_bool_str(cols[16]);
                        let pin_name = if col_pin.is_empty() {
                            "CLK".to_string()
                        } else {
                            col_pin
                        };
                        let macro_inst = if is_mac { col_mac.clone() } else { String::new() };
                        let inst_hint = if col_hint.is_empty() { col_mac } else { col_hint };
                        sinks.push((
                            pid,
                            cols[2].to_string(),
                            dep,
                            x,
                            y,
                            arr,
                            col_skew,
                            slew,
                            is_mac,
                            col_latch,
                            macro_inst,
                            pin_name,
                            col_sg,
                            col_bnd,
                            inst_hint,
                            col_sviol,
                        ));
                    }
                    "ROUTE" if cols.len() >= 11 => {
                        let dep = cols[3].trim().parse::<i64>().map_err(|e| e.to_string())?;
                        let x0 = cols[4].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let y0 = cols[5].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let x1 = cols[6].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let y1 = cols[7].trim().parse::<f64>().map_err(|e| e.to_string())?;
                        let w = if cols[8].trim().is_empty() {
                            0.0
                        } else {
                            cols[8].trim().parse::<f64>().map_err(|e| e.to_string())?
                        };
                        let is_trunk = parse_bool_str(cols[9]);
                        let is_leaf = parse_bool_str(cols[10]);
                        let is_ndr = cols.len() > 11 && parse_bool_str(cols[11]);
                        let is_shield = cols.len() > 12 && parse_bool_str(cols[12]);
                        routes.push((
                            cols[1].to_string(),
                            cols[2].to_string(),
                            dep,
                            x0,
                            y0,
                            x1,
                            y1,
                            w,
                            is_trunk,
                            is_leaf,
                            is_ndr,
                            is_shield,
                        ));
                    }
                    _ => {}
                }
            }

            Ok(TsvOut {
                source_tool,
                corner,
                clocks,
                bounds,
                nodes,
                sinks,
                routes,
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    out.set_item("source_tool", parsed.source_tool)?;
    out.set_item("corner", parsed.corner)?;
    out.set_item("clocks", parsed.clocks)?;
    out.set_item("bounds", parsed.bounds)?;
    let py_nodes = PyList::empty(py);
    for r in parsed.nodes {
        let items: [PyObject; 14] = [
            r.0.into_py_any(py)?, r.1.into_py_any(py)?, r.2.into_py_any(py)?, r.3.into_py_any(py)?,
            r.4.into_py_any(py)?, r.5.into_py_any(py)?, r.6.into_py_any(py)?, r.7.into_py_any(py)?,
            r.8.into_py_any(py)?, r.9.into_py_any(py)?, r.10.into_py_any(py)?, r.11.into_py_any(py)?,
            r.12.into_py_any(py)?, r.13.into_py_any(py)?,
        ];
        py_nodes.append(PyTuple::new(py, items)?)?;
    }
    out.set_item("nodes", py_nodes)?;
    let py_sinks = PyList::empty(py);
    for r in parsed.sinks {
        let items: [PyObject; 16] = [
            r.0.into_py_any(py)?, r.1.into_py_any(py)?, r.2.into_py_any(py)?, r.3.into_py_any(py)?,
            r.4.into_py_any(py)?, r.5.into_py_any(py)?, r.6.into_py_any(py)?, r.7.into_py_any(py)?,
            r.8.into_py_any(py)?, r.9.into_py_any(py)?, r.10.into_py_any(py)?, r.11.into_py_any(py)?,
            r.12.into_py_any(py)?, r.13.into_py_any(py)?, r.14.into_py_any(py)?, r.15.into_py_any(py)?,
        ];
        py_sinks.append(PyTuple::new(py, items)?)?;
    }
    out.set_item("sinks", py_sinks)?;
    out.set_item("routes", parsed.routes)?;
    Ok(out.unbind())
}

// ---------------------------------------------------------------------------
// 2. Parallel DEF SRAM-Recovery Scanner (`scan_def_sram_recovery_nets_rs`)
// ---------------------------------------------------------------------------

fn stmt_has_use_clock(stmt: &[u8]) -> bool {
    if memmem::find(stmt, b"CLOCK").is_none() && memmem::find(stmt, b"clock").is_none() {
        return false;
    }
    let mut p = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &stmt[p..]) {
        let mut q = p + rel + 1;
        while q < stmt.len() && stmt[q].is_ascii_whitespace() {
            q += 1;
        }
        if q + 3 <= stmt.len()
            && eq_ignore_ascii_case(&stmt[q..q + 3], b"USE")
            && q + 3 < stmt.len()
            && stmt[q + 3].is_ascii_whitespace()
        {
            q += 3;
            while q < stmt.len() && stmt[q].is_ascii_whitespace() {
                q += 1;
            }
            if q + 5 <= stmt.len()
                && eq_ignore_ascii_case(&stmt[q..q + 5], b"CLOCK")
                && (q + 5 == stmt.len() || !is_word_byte(stmt[q + 5]))
            {
                return true;
            }
        }
        p = p + rel + 1;
    }
    false
}

fn parse_routed_segs_from_stmt(prop_slice: &[u8], inv_dbu: f64) -> Vec<(String, f64, f64, f64, f64)> {
    // Parse `+ ROUTED <layer> (x y)... NEW <layer> ...` up to next net clause
    let mut toks: Vec<&[u8]> = Vec::new();
    let n = prop_slice.len();
    let mut i = 0usize;
    while i < n {
        while i < n && prop_slice[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n {
            break;
        }
        let b = prop_slice[i];
        if b == b'(' || b == b')' {
            toks.push(&prop_slice[i..i + 1]);
            i += 1;
            continue;
        }
        if b == b'+'
            && (i + 1 == n
                || prop_slice[i + 1].is_ascii_whitespace()
                || prop_slice[i + 1].is_ascii_alphabetic())
        {
            toks.push(&prop_slice[i..i + 1]);
            i += 1;
            continue;
        }
        let start = i;
        while i < n {
            let c = prop_slice[i];
            if c == b'\\' && i + 1 < n {
                i += 2;
                continue;
            }
            if c.is_ascii_whitespace() || c == b'(' || c == b')' {
                break;
            }
            i += 1;
        }
        if i > start {
            toks.push(&prop_slice[start..i]);
        }
    }

    let mut segs = Vec::new();
    let mut idx = 0usize;
    let mut cur_layer: Option<String> = None;
    let mut prev_xy: Option<(i64, i64)> = None;
    while idx < toks.len() {
        let t = toks[idx];
        if t == b"+" {
            if idx + 2 < toks.len() && eq_ignore_ascii_case(toks[idx + 1], b"ROUTED") {
                cur_layer = Some(unescape_def_name_str(toks[idx + 2]));
                prev_xy = None;
                idx += 3;
                continue;
            } else {
                cur_layer = None;
                prev_xy = None;
                idx += 1;
                continue;
            }
        }
        if cur_layer.is_some() {
            if eq_ignore_ascii_case(t, b"NEW") && idx + 1 < toks.len() {
                cur_layer = Some(unescape_def_name_str(toks[idx + 1]));
                prev_xy = None;
                idx += 2;
                continue;
            }
            if eq_ignore_ascii_case(t, b"VIRTUAL") {
                prev_xy = None;
                idx += 1;
                continue;
            }
            if eq_ignore_ascii_case(t, b"RECT") {
                idx += 1;
                if idx + 1 < toks.len() && eq_ignore_ascii_case(toks[idx], b"MASK") {
                    idx += 2;
                }
                if idx < toks.len() && toks[idx] == b"(" {
                    let g0 = idx + 1;
                    idx += 1;
                    while idx < toks.len() && toks[idx] != b")" {
                        idx += 1;
                    }
                    let nv = idx - g0;
                    if idx < toks.len() {
                        idx += 1;
                    }
                    if nv == 2 && idx < toks.len() && toks[idx] == b"(" {
                        idx += 1;
                        while idx < toks.len() && toks[idx] != b")" {
                            idx += 1;
                        }
                        if idx < toks.len() {
                            idx += 1;
                        }
                    }
                }
                continue;
            }
            if eq_ignore_ascii_case(t, b"MASK")
                || eq_ignore_ascii_case(t, b"STYLE")
                || eq_ignore_ascii_case(t, b"SHAPE")
                || eq_ignore_ascii_case(t, b"TAPERRULE")
            {
                idx = (idx + 2).min(toks.len());
                continue;
            }
            if t == b"(" {
                let mut close = idx + 1;
                while close < toks.len() && toks[close] != b")" {
                    close += 1;
                }
                if close >= idx + 3 && close < toks.len() {
                    let xt = toks[idx + 1];
                    let yt = toks[idx + 2];
                    let nx = if xt == b"*" {
                        prev_xy.map(|p| p.0)
                    } else {
                        parse_i64_ascii(xt)
                    };
                    let ny = if yt == b"*" {
                        prev_xy.map(|p| p.1)
                    } else {
                        parse_i64_ascii(yt)
                    };
                    if let (Some(x), Some(y)) = (nx, ny) {
                        if let Some((px, py)) = prev_xy {
                            if px != x || py != y {
                                segs.push((
                                    cur_layer.clone().unwrap(),
                                    round_even((px as f64) * inv_dbu, 10_000.0),
                                    round_even((py as f64) * inv_dbu, 10_000.0),
                                    round_even((x as f64) * inv_dbu, 10_000.0),
                                    round_even((y as f64) * inv_dbu, 10_000.0),
                                ));
                            }
                        }
                        prev_xy = Some((x, y));
                    }
                }
                idx = (close + 1).min(toks.len());
                continue;
            }
        }
        idx += 1;
    }
    segs
}

type SramRecoveryHit = (Vec<(String, String)>, Vec<(String, f64, f64, f64, f64)>);

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (def_path, net_ranges, missing_sram_norms, leaf_tokens, dbu, include_routes, num_threads))]
pub fn scan_def_sram_recovery_nets_rs<'py>(
    py: Python<'py>,
    def_path: String,
    net_ranges: Vec<(usize, usize)>,
    missing_sram_norms: Vec<String>,
    leaf_tokens: Vec<Vec<u8>>,
    dbu: f64,
    include_routes: bool,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    if missing_sram_norms.is_empty() {
        return Ok(PyList::empty(py).unbind());
    }
    let hits: Vec<SramRecoveryHit> = py
        .allow_threads(|| -> Result<Vec<SramRecoveryHit>, String> {
            let sram_set: FxHashSet<String> = missing_sram_norms.into_iter().collect();
            let inv_dbu = 1.0 / dbu.max(1.0);
            let use_leaf_filter = !leaf_tokens.is_empty() && leaf_tokens.len() <= 256;

            let scan_slice = |raw_slice: &[u8]| -> Vec<SramRecoveryHit> {
                if use_leaf_filter
                    && !leaf_tokens
                        .iter()
                        .any(|tok| memmem::find(raw_slice, tok).is_some())
                {
                    return Vec::new();
                }
                let cleaned = strip_def_comments_and_quotes(raw_slice);
                let slice: &[u8] = &cleaned;
                let mut found: Vec<SramRecoveryHit> = Vec::new();
                let mut pos = 0usize;
                let slen = slice.len();
                while pos < slen {
                    let next_semi = memchr::memchr(b';', &slice[pos..])
                        .map(|r| pos + r)
                        .unwrap_or(slen);
                    let stmt = &slice[pos..next_semi];
                    pos = if next_semi < slen { next_semi + 1 } else { slen };
                    if stmt.len() < 8 || stmt_has_use_clock(stmt) {
                        continue;
                    }
                    if use_leaf_filter
                        && !leaf_tokens
                            .iter()
                            .any(|tok| memmem::find(stmt, tok).is_some())
                    {
                        continue;
                    }
                    let st = trim_ascii(stmt);
                    if st.len() < 5 || st[0] != b'-' || !st[1].is_ascii_whitespace() {
                        continue;
                    }
                    let rest = trim_ascii(&st[1..]);
                    // Skip net name
                    let mut i = 0usize;
                    while i < rest.len() {
                        if rest[i] == b'\\' && i + 1 < rest.len() {
                            i += 2;
                            continue;
                        }
                        if rest[i].is_ascii_whitespace() || rest[i] == b'(' {
                            break;
                        }
                        i += 1;
                    }
                    let after_name = &rest[i..];
                    let mut conn_end = after_name.len();
                    let mut scan = 0usize;
                    while let Some(rel) = memchr::memchr(b'+', &after_name[scan..]) {
                        let p = scan + rel;
                        if (count_preceding_backslashes_pub(after_name, p) & 1) == 1 {
                            scan = p + 1;
                            continue;
                        }
                        let tail = trim_ascii(&after_name[p + 1..]);
                        if tail.len() >= 11 && eq_ignore_ascii_case(&tail[..11], b"SYNTHESIZED") {
                            scan = p + 1;
                            continue;
                        }
                        conn_end = p;
                        break;
                    }
                    let cslice = &after_name[..conn_end];
                    let mut pairs: Vec<(String, String)> = Vec::new();
                    let mut has_sram_clk = false;
                    let mut cp = 0usize;
                    while let Some(lp_rel) = memchr::memchr(b'(', &cslice[cp..]) {
                        let lp = cp + lp_rel;
                        if (count_preceding_backslashes_pub(cslice, lp) & 1) == 1 {
                            cp = lp + 1;
                            continue;
                        }
                        let mut rp_scan = lp + 1;
                        let mut rp_opt = None;
                        while let Some(rp_rel) = memchr::memchr(b')', &cslice[rp_scan..]) {
                            let cand = rp_scan + rp_rel;
                            if (count_preceding_backslashes_pub(cslice, cand) & 1) == 1 {
                                rp_scan = cand + 1;
                                continue;
                            }
                            rp_opt = Some(cand);
                            break;
                        }
                        let Some(rp) = rp_opt else {
                            break;
                        };
                        let inner = trim_ascii(&cslice[lp + 1..rp]);
                        cp = rp + 1;
                        let mut toks = inner
                            .split(|&b| b.is_ascii_whitespace())
                            .filter(|t| !t.is_empty());
                        if let (Some(ib), Some(pb)) = (toks.next(), toks.next()) {
                            let is = String::from_utf8_lossy(&unescape_def_bytes(ib)).into_owned();
                            let ps = String::from_utf8_lossy(&unescape_def_bytes(pb)).into_owned();
                            if !has_sram_clk && is != "PIN" && is_macro_clk_pin(&ps) {
                                let nk = norm_inst_key(&is);
                                if sram_set.contains(&nk) {
                                    has_sram_clk = true;
                                }
                            }
                            pairs.push((is, ps));
                        }
                    }
                    if !has_sram_clk || pairs.len() < 2 {
                        continue;
                    }
                    let segs = if include_routes {
                        parse_routed_segs_from_stmt(&after_name[conn_end..], inv_dbu)
                    } else {
                        Vec::new()
                    };
                    found.push((pairs, segs));
                }
                found
            };

            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
            if !is_gz && !net_ranges.is_empty() {
                let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                let meta = file.metadata().map_err(|e| e.to_string())?;
                if meta.len() == 0 {
                    return Ok(Vec::new());
                }
                let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                let data: &[u8] = &mmap;
                let total: usize = net_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                let n_threads = num_threads.clamp(1, 32);
                let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                    n_threads * 2
                } else {
                    1
                };
                let sub_ranges = split_mmap_semicolon_ranges(
                    data,
                    &net_ranges,
                    target_slices,
                    (total / target_slices.max(1)).max(256 * 1024),
                );
                let pool = build_pool(n_threads)?;
                let parts: Vec<Vec<SramRecoveryHit>> = pool.install(|| {
                    sub_ranges
                        .par_iter()
                        .map(|&(start, end)| scan_slice(&data[start..end]))
                        .collect()
                });
                return Ok(parts.into_iter().flatten().collect());
            }

            let mut out = Vec::new();
            stream_def_gz_section_chunks(
                Path::new(&def_path),
                b"NETS",
                4 * 1024 * 1024,
                |sl| {
                    out.extend(scan_slice(sl));
                    Ok(())
                },
            )?;
            Ok(out)
        })
        .map_err(PyValueError::new_err)?;

    let py_out = PyList::empty(py);
    for h in hits {
        py_out.append(h)?;
    }
    Ok(py_out.unbind())
}

// ---------------------------------------------------------------------------
// 3. Full DEF Clock Tree BFS & Graph Resolution (`extract_cts_graph_rs`)
// ---------------------------------------------------------------------------

struct NetSegEpIdx {
    segs: Vec<(f64, f64, f64, f64)>,
    buckets: FxHashMap<(i32, i32), Vec<(f64, f64)>>,
    built: bool,
}

impl NetSegEpIdx {
    fn new(segs: &[(String, f64, f64, f64, f64)]) -> Self {
        Self {
            segs: segs.iter().map(|s| (s.1, s.2, s.3, s.4)).collect(),
            buckets: FxHashMap::default(),
            built: false,
        }
    }

    fn ensure_built(&mut self) {
        if self.built {
            return;
        }
        self.built = true;
        let inv = 0.5f64; // 1.0 / 2.0
        for &(x0, y0, x1, y1) in &self.segs {
            self.buckets
                .entry(((x0 * inv) as i32, (y0 * inv) as i32))
                .or_default()
                .push((x0, y0));
            self.buckets
                .entry(((x1 * inv) as i32, (y1 * inv) as i32))
                .or_default()
                .push((x1, y1));
        }
    }

    fn nearest_dist(&mut self, x: f64, y: f64, max_dist_um: f64) -> f64 {
        if self.segs.is_empty() {
            return f64::INFINITY;
        }
        self.ensure_built();
        let inv = 0.5f64;
        let r = ((max_dist_um * inv) as i32 + 1).max(1);
        let cx = (x * inv) as i32;
        let cy = (y * inv) as i32;
        let mut best = f64::INFINITY;
        for gx in (cx - r)..=(cx + r) {
            for gy in (cy - r)..=(cy + r) {
                if let Some(pts) = self.buckets.get(&(gx, gy)) {
                    for &(px, py) in pts {
                        let d = (px - x).abs() + (py - y).abs();
                        if d < best {
                            best = d;
                        }
                    }
                }
            }
        }
        best
    }

    fn endpoints_in_bbox(&mut self, bx0: f64, by0: f64, bx1: f64, by1: f64) -> Vec<(f64, f64)> {
        if self.segs.is_empty() {
            return Vec::new();
        }
        self.ensure_built();
        let inv = 0.5f64;
        let gx0 = (bx0 * inv) as i32 - 1;
        let gx1 = (bx1 * inv) as i32 + 1;
        let gy0 = (by0 * inv) as i32 - 1;
        let gy1 = (by1 * inv) as i32 + 1;
        let mut hits = Vec::new();
        if (gx1 - gx0 + 1) as i64 * (gy1 - gy0 + 1) as i64 > 4096 {
            for &(x0, y0, x1, y1) in &self.segs {
                if bx0 <= x0 && x0 <= bx1 && by0 <= y0 && y0 <= by1 {
                    hits.push((x0, y0));
                    if hits.len() >= 32 {
                        return hits;
                    }
                }
                if bx0 <= x1 && x1 <= bx1 && by0 <= y1 && y1 <= by1 {
                    hits.push((x1, y1));
                    if hits.len() >= 32 {
                        return hits;
                    }
                }
            }
            return hits;
        }
        for gx in gx0..=gx1 {
            for gy in gy0..=gy1 {
                if let Some(pts) = self.buckets.get(&(gx, gy)) {
                    for &(px, py) in pts {
                        if bx0 <= px && px <= bx1 && by0 <= py && py <= by1 {
                            hits.push((px, py));
                            if hits.len() >= 32 {
                                return hits;
                            }
                        }
                    }
                }
            }
        }
        hits
    }
}

struct LefMasterPinInfo {
    width: f64,
    height: f64,
    pins_by_up: FxHashMap<String, ((f64, f64), Vec<(f64, f64)>)>,
    out_pins_up: Vec<String>,
    clk_in_pins_up: Vec<String>,
}

type ClockNetIn = (
    String,
    Vec<(String, String)>,
    Vec<(String, f64, f64, f64, f64)>,
    bool,
    bool,
);
type LefMasterPinIn = (
    f64,
    f64,
    Vec<(String, (f64, f64), Vec<(f64, f64)>)>,
    Vec<String>,
    Vec<String>,
);
type ClockSpecIn = (String, Vec<String>, String, bool, String, Option<f64>);

#[allow(clippy::too_many_arguments)]
fn resolve_pin_world_xy_rs(
    inst: &str,
    pin: &str,
    inst_info: &FxHashMap<String, (f64, f64, String, String)>,
    macro_size_map: &FxHashMap<String, (f64, f64)>,
    lef_pin_lookup: &FxHashMap<String, LefMasterPinInfo>,
    net_ep_index: Option<&mut NetSegEpIdx>,
    want_dir: u8, // 0=in, 1=out, 2=any
    fallback_xy: (f64, f64),
) -> (f64, f64) {
    let info_opt = inst_info
        .get(inst)
        .or_else(|| inst_info.get(&norm_inst_key(inst)));
    let Some((llx, lly, master, orient)) = info_opt else {
        return fallback_xy;
    };
    let (llx, lly) = (*llx, *lly);
    let m_pins = lef_pin_lookup.get(master.as_str());
    let (w, h) = if let Some(mp) = m_pins {
        if mp.width > 0.0 && mp.height > 0.0 {
            (mp.width, mp.height)
        } else {
            macro_size_map
                .get(inst)
                .or_else(|| macro_size_map.get(&norm_inst_key(inst)))
                .copied()
                .unwrap_or((0.0, 0.0))
        }
    } else {
        macro_size_map
            .get(inst)
            .or_else(|| macro_size_map.get(&norm_inst_key(inst)))
            .copied()
            .unwrap_or((0.0, 0.0))
    };

    let pin_up = pin.trim().to_ascii_uppercase();
    let mut ep_opt = net_ep_index;
    if let Some(mp) = m_pins {
        if !pin_up.is_empty() {
            if let Some(&(overall_uv, ref shape_uvs)) = mp.pins_by_up.get(&pin_up) {
                if shape_uvs.len() > 1 {
                    if let Some(ref mut ep) = ep_opt {
                        if !ep.segs.is_empty() {
                            let mut best_xy: Option<(f64, f64)> = None;
                            let mut best_d = 1.0001f64;
                            for &(su, sv) in shape_uvs {
                                let (wx, wy) =
                                    transform_local_point(su, sv, w, h, orient, llx, lly);
                                let d = ep.nearest_dist(wx, wy, 1.0);
                                if d < best_d {
                                    best_d = d;
                                    best_xy = Some((wx, wy));
                                }
                            }
                            if let Some(xy) = best_xy {
                                return xy;
                            }
                        }
                    }
                }
                return transform_local_point(overall_uv.0, overall_uv.1, w, h, orient, llx, lly);
            }
        }
    }

    if w > 0.0 && h > 0.0 {
        if let Some(ref mut ep) = ep_opt {
            if !ep.segs.is_empty() {
                let (ow, oh) = oriented_size(w, h, orient);
                let hits = ep.endpoints_in_bbox(llx - 0.1, lly - 0.1, llx + ow + 0.1, lly + oh + 0.1);
                if !hits.is_empty() {
                    if let Some(mp) = m_pins {
                        if !mp.pins_by_up.is_empty() {
                            let mut best_pin_xy: Option<(f64, f64)> = None;
                            let mut best_pin_d = 0.5001f64;
                            for &(overall_uv, _) in mp.pins_by_up.values() {
                                let (wx, wy) = transform_local_point(
                                    overall_uv.0,
                                    overall_uv.1,
                                    w,
                                    h,
                                    orient,
                                    llx,
                                    lly,
                                );
                                for &(hx, hy) in &hits {
                                    let d = (wx - hx).abs() + (wy - hy).abs();
                                    if d < best_pin_d {
                                        best_pin_d = d;
                                        best_pin_xy = Some((wx, wy));
                                    }
                                }
                            }
                            if let Some(xy) = best_pin_xy {
                                return xy;
                            }
                        }
                    }
                    let cx = llx + ow * 0.5;
                    let cy = lly + oh * 0.5;
                    let (hx, hy) = hits
                        .iter()
                        .copied()
                        .min_by(|a, b| {
                            let da = (a.0 - cx).abs() + (a.1 - cy).abs();
                            let db = (b.0 - cx).abs() + (b.1 - cy).abs();
                            da.total_cmp(&db)
                        })
                        .unwrap();
                    return (round_even(hx, 10_000.0), round_even(hy, 10_000.0));
                }
            }
        }
    }

    if let Some(mp) = m_pins {
        let cand_pin = if want_dir == 1 && !mp.out_pins_up.is_empty() {
            Some(mp.out_pins_up[0].as_str())
        } else if want_dir == 0 && !mp.clk_in_pins_up.is_empty() {
            Some(mp.clk_in_pins_up[0].as_str())
        } else if want_dir == 2 {
            mp.clk_in_pins_up
                .first()
                .or_else(|| mp.out_pins_up.first())
                .map(|s| s.as_str())
        } else {
            None
        };
        if let Some(cp) = cand_pin {
            if let Some(&(overall_uv, _)) = mp.pins_by_up.get(cp) {
                return transform_local_point(overall_uv.0, overall_uv.1, w, h, orient, llx, lly);
            }
        }
    }

    if w > 0.0 && h > 0.0 {
        let (ow, oh) = oriented_size(w, h, orient);
        return (
            round_even(llx + ow * 0.5, 10_000.0),
            round_even(lly + oh * 0.5, 10_000.0),
        );
    }
    (llx, lly)
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    clock_nets,
    inst_info,
    macro_names,
    macro_size_map,
    pin_map,
    lef_out_pins_by_master,
    lef_pin_lookup_in,
    parsed_specs,
    routing_mode,
    resolved_policy
))]
pub fn extract_cts_graph_rs<'py>(
    py: Python<'py>,
    clock_nets: Vec<ClockNetIn>,
    inst_info: HashMap<String, (f64, f64, String, String)>,
    macro_names: Vec<String>,
    macro_size_map: HashMap<String, (f64, f64)>,
    pin_map: HashMap<String, (f64, f64)>,
    lef_out_pins_by_master: HashMap<String, Vec<String>>,
    lef_pin_lookup_in: HashMap<String, LefMasterPinIn>,
    parsed_specs: Vec<ClockSpecIn>,
    routing_mode: &str,
    resolved_policy: &str,
) -> PyResult<Py<PyDict>> {
    let rmode = routing_mode.to_string();
    let policy = resolved_policy.to_string();

    type OutNode = (i64, i64, String, f64, f64, i64, String, i64, String, i64);
    type OutSink = (i64, String, f64, f64, i64, bool, bool, String, String, String, i64);
    type OutRoute = (String, String, f64, f64, f64, f64, i64, bool, bool, bool, bool, i64, i64);
    type OutClockRoot = (String, String, f64, f64);
    type OutClockMeta = (String, String, Vec<String>, bool, String, Option<f64>, String, bool);
    type OutUnmatched = (
        String,
        String,
        String,
        bool,
        f64,
        f64,
        Option<(f64, f64, f64, f64)>,
        Vec<String>,
        usize,
        usize,
        usize,
        usize,
        usize,
        f64,
        Vec<String>,
        String,
    );

    struct GraphOut {
        clock_roots: Vec<OutClockRoot>,
        clock_meta: Vec<OutClockMeta>,
        nodes: Vec<OutNode>,
        sinks: Vec<OutSink>,
        routes: Vec<OutRoute>,
        unmatched_clock_nets: Vec<OutUnmatched>,
        unmatched_routes: Vec<OutRoute>,
        // Exported for optional missing-SRAM recovery pass
        next_node_id: i64,
        clk_nodes_by_inst: Vec<(String, Vec<(String, i64, i64)>)>,
        leaf_clk_cells_by_inst: Vec<(String, Vec<(String, i64, i64, f64, f64, String)>)>,
        root_port_nodes: Vec<(String, String, i64)>,
        inst_to_node_id: Vec<(String, String, i64)>,
        seen_clk_sink_pins: Vec<(String, String, String)>,
    }

    let res = py.allow_threads(|| -> GraphOut {
        let inst_info_fx: FxHashMap<String, (f64, f64, String, String)> =
            inst_info.into_iter().collect();
        let macro_size_fx: FxHashMap<String, (f64, f64)> = macro_size_map.into_iter().collect();
        let pin_map_fx: FxHashMap<String, (f64, f64)> = pin_map.into_iter().collect();

        let mut macro_exact: FxHashSet<String> = FxHashSet::default();
        let mut macro_norm: FxHashMap<String, String> = FxHashMap::default();
        for mn in macro_names {
            let nk = norm_inst_key(&mn);
            macro_norm.entry(nk).or_insert_with(|| mn.clone());
            macro_exact.insert(mn);
        }

        let resolve_macro = |inst: &str| -> Option<&str> {
            if let Some(exact) = macro_exact.get(inst) {
                return Some(exact.as_str());
            }
            macro_norm.get(&norm_inst_key(inst)).map(|s| s.as_str())
        };

        let lef_outs_fx: FxHashMap<String, FxHashSet<String>> = lef_out_pins_by_master
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().map(|p| p.to_ascii_uppercase()).collect()))
            .collect();

        let lef_pin_lookup: FxHashMap<String, LefMasterPinInfo> = lef_pin_lookup_in
            .into_iter()
            .map(|(m, (w, h, pvec, outs, ins))| {
                let mut pmap = FxHashMap::default();
                for (pu, ov, shs) in pvec {
                    pmap.insert(pu, (ov, shs));
                }
                (
                    m,
                    LefMasterPinInfo {
                        width: w,
                        height: h,
                        pins_by_up: pmap,
                        out_pins_up: outs,
                        clk_in_pins_up: ins,
                    },
                )
            })
            .collect();

        let is_out_pin_std = |p_up: &str| -> bool {
            matches!(
                p_up,
                "Y" | "Y1"
                    | "Z"
                    | "Z1"
                    | "ZN"
                    | "ZN1"
                    | "X"
                    | "X1"
                    | "Q"
                    | "QN"
                    | "GCLK"
                    | "GCK"
                    | "ECK"
                    | "OUT"
                    | "O"
                    | "O1"
                    | "CLKOUT"
                    | "CKOUT"
                    | "CLK_OUT"
                    | "CGOUT"
                    | "GOUT"
                    | "CLK_O"
                    | "CO"
            )
        };
        let is_macro_out_pin = |p_up: &str| -> bool {
            matches!(
                p_up,
                "CLKOUT" | "CKOUT" | "CLK_OUT" | "GCLK_OUT" | "OUT" | "CLK_O"
            )
        };
        fn is_clk_in_pin(p_up: &str) -> bool {
            matches!(
                p_up,
                "CP" | "CK" | "CLK" | "CLKA" | "CLKB" | "CLKW" | "CLKR" | "GCLK" | "A" | "I" | "IN"
            )
        }
        let is_likely_in_pin = |p_up: &str| -> bool {
            matches!(
                p_up,
                "CP" | "CK"
                    | "CLK"
                    | "CLKA"
                    | "CLKB"
                    | "CLKW"
                    | "CLKR"
                    | "A"
                    | "A0"
                    | "A1"
                    | "A2"
                    | "B"
                    | "B0"
                    | "B1"
                    | "B2"
                    | "I"
                    | "I0"
                    | "I1"
                    | "I2"
                    | "IN"
                    | "IN0"
                    | "IN1"
                    | "D"
                    | "D0"
                    | "D1"
                    | "E"
                    | "EN"
                    | "SE"
                    | "TE"
                    | "S"
                    | "S0"
                    | "S1"
                    | "CLKIN"
                    | "CKIN"
                    | "CLK_IN"
                    | "REFCLK"
                    | "REF_CLK"
            )
        };

        let mut spec_src_pairs: FxHashSet<(String, String)> = FxHashSet::default();
        let mut spec_src_pairs_ci: FxHashSet<(String, String)> = FxHashSet::default();
        for sp in &parsed_specs {
            for raw_tok in &sp.1 {
                let norm_tok = norm_inst_key(raw_tok);
                if let Some(sl) = norm_tok.rfind('/') {
                    let si = &norm_tok[..sl];
                    let spn = &norm_tok[sl + 1..];
                    if !si.is_empty() && !spn.is_empty() {
                        let pup = spn.to_ascii_uppercase();
                        spec_src_pairs.insert((si.to_string(), pup.clone()));
                        spec_src_pairs_ci.insert((si.to_ascii_lowercase(), pup));
                    }
                }
            }
        }

        let is_intrinsic_driver = |inst: &str, pin: &str| -> bool {
            let pup = pin.to_ascii_uppercase();
            let master = inst_info_fx
                .get(inst)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            if let Some(lo) = lef_outs_fx.get(master) {
                return lo.contains(&pup);
            }
            if resolve_macro(inst).is_some() {
                return is_macro_out_pin(&pup);
            }
            is_out_pin_std(&pup)
        };

        let is_spec_driver_cand = |inst: &str, pin: &str, has_other_intrinsic: bool| -> bool {
            let pup = pin.to_ascii_uppercase();
            let ni = norm_inst_key(inst);
            if !spec_src_pairs.contains(&(ni.clone(), pup.clone()))
                && !spec_src_pairs_ci.contains(&(ni.to_ascii_lowercase(), pup.clone()))
            {
                return false;
            }
            let master = inst_info_fx
                .get(inst)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            if let Some(lo) = lef_outs_fx.get(master) {
                return lo.contains(&pup);
            }
            if has_other_intrinsic && !is_intrinsic_driver(inst, pin) {
                if is_likely_in_pin(&pup) || is_macro_clk_pin(pin) {
                    return false;
                }
            }
            true
        };

        let is_driver_pin = |inst: &str, pin: &str| -> bool {
            if is_intrinsic_driver(inst, pin) {
                return true;
            }
            if !spec_src_pairs.is_empty() {
                return is_spec_driver_cand(inst, pin, false);
            }
            false
        };

        let n_nets = clock_nets.len();
        let mut driver_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        let mut net_driver: Vec<(String, bool)> = Vec::with_capacity(n_nets);
        let mut net_driver_pin: Vec<String> = Vec::with_capacity(n_nets);
        let mut net_loads: Vec<Vec<(String, String)>> = Vec::with_capacity(n_nets);
        let mut root_nets: Vec<(String, usize)> = Vec::new();

        for (idx, (_nname, conns, _segs, _ndr, _sh)) in clock_nets.iter().enumerate() {
            let mut drv_name = String::new();
            let mut drv_pin = String::new();
            let mut drv_is_port = false;
            let mut loads: Vec<(String, String)> = Vec::new();
            let mut spec_drv_idx: Option<usize> = None;

            if !spec_src_pairs.is_empty() {
                let intrinsic_indices: Vec<usize> = conns
                    .iter()
                    .enumerate()
                    .filter(|(_, (ci, cp))| ci == "PIN" || is_intrinsic_driver(ci, cp))
                    .map(|(i, _)| i)
                    .collect();
                for (ci, (inst, pin)) in conns.iter().enumerate() {
                    if inst == "PIN" {
                        continue;
                    }
                    let has_other = intrinsic_indices.iter().any(|&oi| oi != ci);
                    if is_spec_driver_cand(inst, pin, has_other) {
                        spec_drv_idx = Some(ci);
                        break;
                    }
                }
            }

            if let Some(sdi) = spec_drv_idx {
                drv_name = conns[sdi].0.clone();
                drv_pin = conns[sdi].1.clone();
                for (ci, c) in conns.iter().enumerate() {
                    if ci != sdi {
                        loads.push(c.clone());
                    }
                }
            } else {
                for (inst, pin) in conns {
                    if inst == "PIN" {
                        if drv_name.is_empty() {
                            drv_name = pin.clone();
                            drv_is_port = true;
                        } else {
                            loads.push((inst.clone(), pin.clone()));
                        }
                    } else if drv_name.is_empty() && is_driver_pin(inst, pin) {
                        drv_name = inst.clone();
                        drv_pin = pin.clone();
                    } else {
                        loads.push((inst.clone(), pin.clone()));
                    }
                }
                if drv_name.is_empty() && !conns.is_empty() {
                    let mut pick_i = 0usize;
                    for (ci, (c_inst, c_pin)) in conns.iter().enumerate() {
                        if c_inst != "PIN"
                            && resolve_macro(c_inst).is_none()
                            && !is_macro_clk_pin(c_pin)
                        {
                            pick_i = ci;
                            break;
                        }
                    }
                    drv_name = conns[pick_i].0.clone();
                    drv_pin = conns[pick_i].1.clone();
                    loads.clear();
                    for (ci, c) in conns.iter().enumerate() {
                        if ci != pick_i {
                            loads.push(c.clone());
                        }
                    }
                }
            }
            if drv_is_port {
                root_nets.push((drv_name.clone(), idx));
            } else if !drv_name.is_empty() {
                driver_to_nets.entry(drv_name.clone()).or_default().push(idx);
            }
            net_driver.push((drv_name, drv_is_port));
            net_driver_pin.push(drv_pin);
            net_loads.push(loads);
        }

        // Match clock_specs onto DEF clock nets
        let mut master_specs_by_net: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut gen_specs_by_net: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut master_net_order: Vec<usize> = Vec::new();
        if !parsed_specs.is_empty() {
            let mut port_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
            let mut port_ci_to_exact: FxHashMap<String, FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut drv_pin_to_nets: FxHashMap<(String, String), Vec<usize>> = FxHashMap::default();
            let mut drv_pin_ci_to_exact: FxHashMap<(String, String), FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut drv_inst_to_nets: FxHashMap<String, Vec<usize>> = FxHashMap::default();
            let mut drv_inst_ci_to_exact: FxHashMap<String, FxHashMap<String, Vec<usize>>> =
                FxHashMap::default();
            let mut load_pin_set: FxHashSet<(String, String)> = FxHashSet::default();
            let mut load_pin_ci_to_insts: FxHashMap<(String, String), FxHashSet<String>> =
                FxHashMap::default();
            let mut net_name_to_idx: FxHashMap<String, usize> = FxHashMap::default();

            for idx in 0..n_nets {
                net_name_to_idx.insert(norm_inst_key(&clock_nets[idx].0), idx);
                let (ref dname, dis_port) = net_driver[idx];
                let dpin = &net_driver_pin[idx];
                if dis_port && !dname.is_empty() {
                    let pn = norm_inst_key(dname);
                    port_to_nets.entry(pn.clone()).or_default().push(idx);
                    port_ci_to_exact
                        .entry(pn.to_ascii_lowercase())
                        .or_default()
                        .entry(pn)
                        .or_default()
                        .push(idx);
                } else if !dname.is_empty() {
                    let dn = norm_inst_key(dname);
                    drv_inst_to_nets.entry(dn.clone()).or_default().push(idx);
                    drv_inst_ci_to_exact
                        .entry(dn.to_ascii_lowercase())
                        .or_default()
                        .entry(dn.clone())
                        .or_default()
                        .push(idx);
                    if !dpin.is_empty() {
                        let pup = dpin.to_ascii_uppercase();
                        drv_pin_to_nets
                            .entry((dn.clone(), pup.clone()))
                            .or_default()
                            .push(idx);
                        drv_pin_ci_to_exact
                            .entry((dn.to_ascii_lowercase(), pup))
                            .or_default()
                            .entry(dn)
                            .or_default()
                            .push(idx);
                    }
                }
                for (l_inst, l_pin) in &net_loads[idx] {
                    if l_inst == "PIN" {
                        continue;
                    }
                    let ln = norm_inst_key(l_inst);
                    let lpup = l_pin.to_ascii_uppercase();
                    load_pin_set.insert((ln.clone(), lpup.clone()));
                    load_pin_ci_to_insts
                        .entry((ln.to_ascii_lowercase(), lpup))
                        .or_default()
                        .insert(ln);
                }
            }

            let ci_unique = |b: Option<&FxHashMap<String, Vec<usize>>>| -> Vec<usize> {
                match b {
                    Some(m) if m.len() == 1 => m.values().next().cloned().unwrap_or_default(),
                    _ => Vec::new(),
                }
            };

            let match_single_source = |raw_tok: &str| -> Vec<usize> {
                let norm_full = norm_inst_key(raw_tok);
                if norm_full.is_empty() {
                    return Vec::new();
                }
                if let Some(sl) = norm_full.rfind('/') {
                    let s_inst = &norm_full[..sl];
                    let pup = norm_full[sl + 1..].to_ascii_uppercase();
                    if let Some(hits) = drv_pin_to_nets.get(&(s_inst.to_string(), pup.clone())) {
                        return hits.clone();
                    }
                    let ci_hits =
                        ci_unique(drv_pin_ci_to_exact.get(&(s_inst.to_ascii_lowercase(), pup.clone())));
                    if !ci_hits.is_empty() {
                        return ci_hits;
                    }
                    if load_pin_set.contains(&(s_inst.to_string(), pup.clone())) {
                        if let Some(oh) = drv_inst_to_nets.get(s_inst) {
                            return oh.clone();
                        }
                    }
                    if let Some(ci_l) =
                        load_pin_ci_to_insts.get(&(s_inst.to_ascii_lowercase(), pup))
                    {
                        if ci_l.len() == 1 {
                            let only_i = ci_l.iter().next().unwrap();
                            if let Some(oh) = drv_inst_to_nets.get(only_i) {
                                return oh.clone();
                            }
                        }
                    }
                    let inst_hits = drv_inst_to_nets
                        .get(s_inst)
                        .cloned()
                        .unwrap_or_else(|| ci_unique(drv_inst_ci_to_exact.get(&s_inst.to_ascii_lowercase())));
                    if inst_hits.len() == 1 {
                        return inst_hits;
                    }
                    if let Some(&ni) = net_name_to_idx.get(&norm_full) {
                        return vec![ni];
                    }
                    return Vec::new();
                }
                let p_hits = port_to_nets
                    .get(&norm_full)
                    .cloned()
                    .unwrap_or_else(|| ci_unique(port_ci_to_exact.get(&norm_full.to_ascii_lowercase())));
                if !p_hits.is_empty() {
                    return p_hits;
                }
                let i_hits = drv_inst_to_nets
                    .get(&norm_full)
                    .cloned()
                    .unwrap_or_else(|| ci_unique(drv_inst_ci_to_exact.get(&norm_full.to_ascii_lowercase())));
                if i_hits.len() == 1 {
                    return i_hits;
                }
                if let Some(&ni) = net_name_to_idx.get(&norm_full) {
                    return vec![ni];
                }
                Vec::new()
            };

            let mut ordered_spec_idxs: Vec<usize> = (0..parsed_specs.len()).collect();
            ordered_spec_idxs.sort_by_key(|&si| {
                let leaf = parsed_specs[si]
                    .0
                    .rsplit('/')
                    .next()
                    .unwrap_or(parsed_specs[si].0.as_str());
                if is_scan_clock_leaf(leaf) { 1u8 } else { 0u8 }
            });
            for si in ordered_spec_idxs {
                let sp = &parsed_specs[si];
                let mut matched = Vec::new();
                let mut seen_m: FxHashSet<usize> = FxHashSet::default();
                for tok in &sp.1 {
                    for mi in match_single_source(tok) {
                        if seen_m.insert(mi) {
                            matched.push(mi);
                        }
                    }
                }
                if matched.is_empty() {
                    continue;
                }
                let sp_low = sp.0.to_ascii_lowercase();
                for mi in matched {
                    if sp.3 {
                        let b = gen_specs_by_net.entry(mi).or_default();
                        if !b.iter().any(|&ex| parsed_specs[ex].0.to_ascii_lowercase() == sp_low) {
                            b.push(si);
                        }
                    } else {
                        if !master_specs_by_net.contains_key(&mi) {
                            master_net_order.push(mi);
                        }
                        let b = master_specs_by_net.entry(mi).or_default();
                        if !b.iter().any(|&ex| parsed_specs[ex].0.to_ascii_lowercase() == sp_low) {
                            b.push(si);
                        }
                    }
                }
            }
        }

        // Encapsulated BFS context to avoid overlapping mutable/immutable closure borrows
        struct BfsCtx<'a> {
            clock_nets: &'a [ClockNetIn],
            inst_info_fx: &'a FxHashMap<String, (f64, f64, String, String)>,
            macro_exact: &'a FxHashSet<String>,
            macro_norm: &'a FxHashMap<String, String>,
            macro_size_fx: &'a FxHashMap<String, (f64, f64)>,
            pin_map_fx: &'a FxHashMap<String, (f64, f64)>,
            lef_pin_lookup: &'a FxHashMap<String, LefMasterPinInfo>,
            driver_to_nets: &'a FxHashMap<String, Vec<usize>>,
            net_driver: &'a [(String, bool)],
            net_driver_pin: &'a [String],
            net_loads: &'a [Vec<(String, String)>],
            master_specs_by_net: &'a FxHashMap<usize, Vec<usize>>,
            gen_specs_by_net: &'a FxHashMap<usize, Vec<usize>>,
            parsed_specs: &'a [ClockSpecIn],
            rmode: &'a str,

            net_ep_cache: FxHashMap<usize, NetSegEpIdx>,
            next_node_id: i64,
            visited_nets: FxHashMap<String, FxHashSet<usize>>,
            parent_clock_of: FxHashMap<String, String>,
            inst_to_node_id: FxHashMap<(String, String), i64>,
            clk_nodes_by_inst: FxHashMap<String, Vec<(String, i64, i64)>>,
            leaf_clk_cells_by_inst: FxHashMap<String, Vec<(String, i64, i64, f64, f64, String)>>,
            inst_input_clocks: FxHashMap<String, Vec<(String, i64, i64)>>,
            cut_parent_by_net: FxHashMap<usize, Vec<(String, i64, i64)>>,
            cut_in_net_by_key: FxHashMap<(usize, String, i64), i64>,
            inst_in_net_by_key: FxHashMap<(String, String, i64), i64>,
            root_port_nodes: FxHashMap<String, (String, i64)>,
            seen_clk_sink_pins: FxHashSet<(String, String, String)>,

            clock_roots_order: Vec<String>,
            clock_roots_map: FxHashMap<String, (String, f64, f64)>,
            clock_meta_order: Vec<String>,
            clock_meta_map: FxHashMap<String, OutClockMeta>,
            out_nodes: Vec<OutNode>,
            out_sinks: Vec<OutSink>,
            out_routes: Vec<OutRoute>,
            out_unmatched: Vec<OutUnmatched>,
            out_unmatched_routes: Vec<OutRoute>,
        }

        impl<'a> BfsCtx<'a> {
            fn resolve_macro(&self, inst: &str) -> Option<&'a str> {
                if let Some(exact) = self.macro_exact.get(inst) {
                    return Some(exact.as_str());
                }
                self.macro_norm.get(&norm_inst_key(inst)).map(|s| s.as_str())
            }

            fn pin_xy(
                &mut self,
                inst: &str,
                pin: &str,
                net_idx: usize,
                want_dir: u8,
                fallback_xy: (f64, f64),
            ) -> (f64, f64) {
                let clock_nets = self.clock_nets;
                let ep = self
                    .net_ep_cache
                    .entry(net_idx)
                    .or_insert_with(|| NetSegEpIdx::new(&clock_nets[net_idx].2));
                resolve_pin_world_xy_rs(
                    inst,
                    pin,
                    self.inst_info_fx,
                    self.macro_size_fx,
                    self.lef_pin_lookup,
                    Some(ep),
                    want_dir,
                    fallback_xy,
                )
            }

            fn format_root_pin_label(&self, r_net_idx: usize) -> String {
                let (ref d_name, d_is_port) = self.net_driver[r_net_idx];
                if d_name.is_empty() {
                    return String::new();
                }
                if d_is_port {
                    return d_name.chars().take(256).collect();
                }
                let d_pin = &self.net_driver_pin[r_net_idx];
                if !d_pin.is_empty() {
                    format!("{d_name}/{d_pin}").chars().take(256).collect()
                } else {
                    d_name.chars().take(256).collect()
                }
            }

            fn find_existing_clock_ci(&self, name: &str) -> Option<String> {
                if self.clock_roots_map.contains_key(name) {
                    return Some(name.to_string());
                }
                let low = name.to_ascii_lowercase();
                for ex in &self.clock_roots_order {
                    if ex.to_ascii_lowercase() == low {
                        return Some(ex.clone());
                    }
                }
                None
            }

            fn is_scan_clock_chain(&self, clk_name: &str) -> bool {
                let mut cur: Option<&str> = Some(clk_name);
                let mut seen: FxHashSet<&str> = FxHashSet::default();
                while let Some(c) = cur {
                    if !seen.insert(c) {
                        break;
                    }
                    let leaf = c.rsplit('/').next().unwrap_or(c);
                    if is_scan_clock_leaf(leaf) {
                        return true;
                    }
                    cur = self.parent_clock_of.get(c).map(|s| s.as_str());
                }
                false
            }

            fn gather_parent_cands(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
            ) -> Vec<(String, i64, i64)> {
                let mut cands = Vec::new();
                if let Some(v) = self.cut_parent_by_net.get(&net_idx) {
                    cands.extend(v.iter().cloned());
                }
                if !drv_name.is_empty() {
                    if let Some(v) = self.inst_input_clocks.get(drv_name) {
                        cands.extend(v.iter().cloned());
                    }
                    if let Some(mn) = self.resolve_macro(drv_name) {
                        if mn != drv_name {
                            if let Some(v) = self.inst_input_clocks.get(mn) {
                                cands.extend(v.iter().cloned());
                            }
                        }
                    }
                }
                if let Some(si) = gspec_idx {
                    let sl = self.parsed_specs[si].0.to_ascii_lowercase();
                    cands.retain(|c| c.0.to_ascii_lowercase() != sl);
                }
                cands
            }

            fn pick_parent(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
                pending_gen_names_ci: &FxHashSet<String>,
            ) -> Option<(String, i64, i64)> {
                let cands = self.gather_parent_cands(net_idx, drv_name, gspec_idx);
                if let Some(si) = gspec_idx {
                    let want = &self.parsed_specs[si].2;
                    if want.is_empty() {
                        return None;
                    }
                    let want_low = want.to_ascii_lowercase();
                    if let Some(best) = cands
                        .iter()
                        .filter(|c| c.0.to_ascii_lowercase() == want_low)
                        .min_by_key(|c| c.2)
                    {
                        return Some(best.clone());
                    }
                    let existing = self.find_existing_clock_ci(want);
                    if pending_gen_names_ci.contains(&want_low) && existing.is_none() {
                        return None;
                    }
                    if let Some(ep) = existing {
                        return Some((ep, -1, 0));
                    }
                    return None;
                }
                if cands.is_empty() {
                    return None;
                }
                cands
                    .iter()
                    .enumerate()
                    .min_by_key(|&(i, c)| (u8::from(self.is_scan_clock_chain(&c.0)), c.2, i))
                    .map(|(_, c)| c.clone())
            }

            fn collect_all_parents(
                &self,
                net_idx: usize,
                drv_name: &str,
                gspec_idx: Option<usize>,
                primary_clk: Option<&str>,
            ) -> Vec<String> {
                let mut out = Vec::new();
                if let Some(pc) = primary_clk {
                    if !pc.is_empty() {
                        out.push(pc.to_string());
                    }
                }
                if gspec_idx.is_some() {
                    return out;
                }
                let cands = self.gather_parent_cands(net_idx, drv_name, gspec_idx);
                let mut best_by_clk: FxHashMap<String, i64> = FxHashMap::default();
                for (pn, _, pd) in cands {
                    best_by_clk
                        .entry(pn)
                        .and_modify(|cur| {
                            if pd < *cur {
                                *cur = pd;
                            }
                        })
                        .or_insert(pd);
                }
                let mut ordered: Vec<String> = best_by_clk.keys().cloned().collect();
                ordered.sort_by(|a, b| {
                    (
                        u8::from(self.is_scan_clock_chain(a)),
                        best_by_clk[a],
                        a.as_str(),
                    )
                        .cmp(&(
                            u8::from(self.is_scan_clock_chain(b)),
                            best_by_clk[b],
                            b.as_str(),
                        ))
                });
                for cn in ordered {
                    if !out.contains(&cn) {
                        out.push(cn);
                    }
                }
                out
            }

            fn alloc_internal_name(&self, r_net_idx: usize, drv_name: &str, tag: &str) -> String {
                let mut raw = self.clock_nets[r_net_idx].0.replace('\\', "");
                raw = raw.trim().to_string();
                if raw.is_empty() {
                    raw = drv_name.replace('\\', "").trim().to_string();
                }
                if raw.is_empty() {
                    raw = format!("int_{tag}_{}", r_net_idx + 1);
                }
                let base: String = raw.chars().take(256).collect();
                if !self.clock_roots_map.contains_key(&base) {
                    return base;
                }
                let mut seq = 2usize;
                loop {
                    let suffix = format!("_{seq}");
                    let pfx: String = base
                        .chars()
                        .take(256usize.saturating_sub(suffix.len()))
                        .collect();
                    let cand = format!("{pfx}{suffix}");
                    if !self.clock_roots_map.contains_key(&cand) {
                        return cand;
                    }
                    seq += 1;
                }
            }

            #[allow(clippy::too_many_arguments)]
            fn run_clock_bfs(
                &mut self,
                clk_name: &str,
                r_net_idx: usize,
                root_pin_label: &str,
                parent_clk: Option<&str>,
                parent_clks: &[String],
                parent_node_id: i64,
                parent_in_net_id: i64,
                base_depth: i64,
                root_role: &str,
                gen_rule: &str,
                period_ns: Option<f64>,
                is_generated_override: Option<bool>,
                clock_origin: &str,
                is_inferred: bool,
                drop_if_empty: bool,
            ) -> bool {
                let (drv_name, is_port) = (
                    self.net_driver[r_net_idx].0.as_str(),
                    self.net_driver[r_net_idx].1,
                );
                let (rx, ry) = if is_port {
                    self.pin_map_fx.get(drv_name).copied().unwrap_or((0.0, 0.0))
                } else {
                    let drv_inst_key = self.resolve_macro(drv_name).unwrap_or(drv_name);
                    let fb = self.pin_map_fx.get(drv_name).copied().unwrap_or((0.0, 0.0));
                    let dpin = self.net_driver_pin[r_net_idx].as_str();
                    self.pin_xy(drv_inst_key, dpin, r_net_idx, 1, fb)
                };

                let nodes_start = self.out_nodes.len();
                let sinks_start = self.out_sinks.len();
                let routes_start = self.out_routes.len();
                let saved_next_nid = self.next_node_id;
                let mut added_inst_node_keys: Vec<(String, String)> = Vec::new();
                let mut added_clk_nodes: Vec<String> = Vec::new();
                let mut added_leaf_cells: Vec<String> = Vec::new();
                let mut added_input_clocks: Vec<String> = Vec::new();
                let mut added_cut_parents: Vec<usize> = Vec::new();
                let mut added_sink_keys: Vec<(String, String, String)> = Vec::new();
                let mut newly_visited: Vec<usize> = Vec::new();

                let root_nid = self.next_node_id;
                self.next_node_id += 1;
                let init_depth = base_depth.clamp(0, 255);
                self.out_nodes.push((
                    root_nid,
                    parent_node_id,
                    clk_name.to_string(),
                    rx,
                    ry,
                    init_depth,
                    root_role.to_string(),
                    self.net_loads[r_net_idx].len() as i64,
                    if is_port {
                        String::new()
                    } else {
                        drv_name.to_string()
                    },
                    parent_in_net_id,
                ));
                if is_port {
                    self.root_port_nodes
                        .insert(drv_name.to_string(), (clk_name.to_string(), root_nid));
                } else if !drv_name.is_empty() {
                    self.clk_nodes_by_inst
                        .entry(drv_name.to_string())
                        .or_default()
                        .push((clk_name.to_string(), root_nid, init_depth));
                    added_clk_nodes.push(drv_name.to_string());
                }

                let existed_visited = self.visited_nets.contains_key(clk_name);
                self.visited_nets.entry(clk_name.to_string()).or_default();
                let mut queue: VecDeque<(usize, i64, i64)> = VecDeque::new();
                queue.push_back((r_net_idx, root_nid, init_depth));

                while let Some((n_idx, parent_nid, cur_depth)) = queue.pop_front() {
                    if !self
                        .visited_nets
                        .get_mut(clk_name)
                        .unwrap()
                        .insert(n_idx)
                    {
                        continue;
                    }
                    newly_visited.push(n_idx);
                    let mut child_nets_found = false;
                    let loads_slice: &'a [(String, String)] = &self.net_loads[n_idx];

                    for (inst, pin) in loads_slice {
                        if inst == "PIN" {
                            continue;
                        }
                        let mac_opt = self.resolve_macro(inst);
                        let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                        let master = self
                            .inst_info_fx
                            .get(resolved_inst)
                            .or_else(|| self.inst_info_fx.get(inst.as_str()))
                            .map(|r| r.2.as_str())
                            .unwrap_or("");
                        let downstream: &'a [usize] = self
                            .driver_to_nets
                            .get(inst.as_str())
                            .map(|v| v.as_slice())
                            .unwrap_or(&[]);
                        let mut master_cut_dn: Vec<usize> = Vec::new();
                        let mut cut_dn: Vec<usize> = Vec::new();
                        let mut cont_dn: Vec<usize> = Vec::new();
                        for &dn in downstream {
                            if dn != r_net_idx && self.master_specs_by_net.contains_key(&dn) {
                                master_cut_dn.push(dn);
                            }
                            if dn != r_net_idx && self.gen_specs_by_net.contains_key(&dn) {
                                cut_dn.push(dn);
                            }
                            if (!self.gen_specs_by_net.contains_key(&dn)
                                && !self.master_specs_by_net.contains_key(&dn))
                                || dn == r_net_idx
                            {
                                cont_dn.push(dn);
                            }
                        }
                        let is_macro = mac_opt.is_some();
                        let is_clk_cell = is_clk_cell_master(master);
                        let is_div_ff = is_divider_ff_master(master);
                        let next_d = (cur_depth + 1).min(255);

                        if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                            let clk_vis = &self.visited_nets[clk_name];
                            let open_dn: Vec<usize> = cont_dn
                                .iter()
                                .copied()
                                .filter(|dn| !clk_vis.contains(dn))
                                .collect();
                            child_nets_found = true;
                            let key = (clk_name.to_string(), inst.clone());
                            let nid = if let Some(&ex_id) = self.inst_to_node_id.get(&key) {
                                ex_id
                            } else {
                                let id = self.next_node_id;
                                self.next_node_id += 1;
                                self.inst_to_node_id.insert(key.clone(), id);
                                added_inst_node_keys.push(key);
                                self.clk_nodes_by_inst
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((clk_name.to_string(), id, next_d));
                                added_clk_nodes.push(inst.clone());
                                let role = infer_role_from_master(master);
                                let fo: i64 = cont_dn
                                    .iter()
                                    .map(|&dn| self.net_loads[dn].len() as i64)
                                    .sum();
                                let dn0 = cont_dn[0];
                                let out_pin = self.net_driver_pin[dn0].as_str();
                                let (nx, ny) = if !out_pin.is_empty() {
                                    self.pin_xy(resolved_inst, out_pin, dn0, 1, (rx, ry))
                                } else {
                                    self.pin_xy(resolved_inst, pin, n_idx, 0, (rx, ry))
                                };
                                self.out_nodes.push((
                                    id,
                                    parent_nid,
                                    clk_name.to_string(),
                                    nx,
                                    ny,
                                    next_d,
                                    role.to_string(),
                                    fo,
                                    inst.clone(),
                                    n_idx as i64,
                                ));
                                for dn in open_dn {
                                    queue.push_back((dn, id, next_d));
                                }
                                id
                            };
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                        } else if (!cut_dn.is_empty() || !master_cut_dn.is_empty())
                            && !is_macro
                            && !is_div_ff
                        {
                            child_nets_found = true;
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                        } else {
                            for dn in cut_dn {
                                self.cut_parent_by_net
                                    .entry(dn)
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.cut_in_net_by_key
                                    .entry((dn, clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_cut_parents.push(dn);
                            }
                            if !downstream.is_empty() || is_macro {
                                self.inst_input_clocks
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((clk_name.to_string(), parent_nid, next_d));
                                self.inst_in_net_by_key
                                    .entry((inst.clone(), clk_name.to_string(), parent_nid))
                                    .or_insert(n_idx as i64);
                                added_input_clocks.push(inst.clone());
                                if resolved_inst != inst.as_str() {
                                    self.inst_input_clocks
                                        .entry(resolved_inst.to_string())
                                        .or_default()
                                        .push((clk_name.to_string(), parent_nid, next_d));
                                    self.inst_in_net_by_key
                                        .entry((
                                            resolved_inst.to_string(),
                                            clk_name.to_string(),
                                            parent_nid,
                                        ))
                                        .or_insert(n_idx as i64);
                                    added_input_clocks.push(resolved_inst.to_string());
                                }
                            }

                            let pin_up = pin.to_ascii_uppercase();
                            let resolved_pin = if is_macro
                                || is_clk_in_pin(&pin_up)
                                || is_macro_clk_pin(pin)
                            {
                                pin.as_str()
                            } else {
                                "CLK"
                            };
                            let dedup_key = (
                                clk_name.to_string(),
                                resolved_inst.to_string(),
                                resolved_pin.to_ascii_uppercase(),
                            );
                            if !self.seen_clk_sink_pins.insert(dedup_key.clone()) {
                                continue;
                            }
                            added_sink_keys.push(dedup_key);
                            let (sx, sy) = self.pin_xy(resolved_inst, pin, n_idx, 0, (rx, ry));
                            if !is_macro && (is_clk_cell || !is_div_ff) {
                                self.leaf_clk_cells_by_inst
                                    .entry(inst.clone())
                                    .or_default()
                                    .push((
                                        clk_name.to_string(),
                                        parent_nid,
                                        next_d,
                                        sx,
                                        sy,
                                        master.to_string(),
                                    ));
                                added_leaf_cells.push(inst.clone());
                            }
                            self.out_sinks.push((
                                parent_nid,
                                clk_name.to_string(),
                                sx,
                                sy,
                                next_d,
                                is_macro,
                                !is_macro && is_latch_master(master),
                                if is_macro {
                                    resolved_inst.to_string()
                                } else {
                                    String::new()
                                },
                                resolved_pin.to_string(),
                                resolved_inst.to_string(),
                                n_idx as i64,
                            ));
                        }
                    }

                    let is_leaf_net = !child_nets_found;
                    let is_trunk_net = !is_leaf_net;
                    if self.rmode == "full" || (self.rmode == "trunk" && is_trunk_net) {
                        let (_, _, ref segs, is_ndr, is_shield) = self.clock_nets[n_idx];
                        let d_cap = cur_depth.min(255);
                        for (layer, x0, y0, x1, y1) in segs {
                            self.out_routes.push((
                                clk_name.to_string(),
                                layer.clone(),
                                *x0,
                                *y0,
                                *x1,
                                *y1,
                                d_cap,
                                is_trunk_net,
                                is_leaf_net,
                                is_ndr,
                                is_shield,
                                n_idx as i64,
                                parent_nid,
                            ));
                        }
                    }
                }

                if drop_if_empty
                    && self.out_sinks.len() == sinks_start
                    && self.out_nodes.len() <= nodes_start + 1
                    && added_cut_parents.is_empty()
                {
                    self.out_nodes.truncate(nodes_start);
                    self.out_sinks.truncate(sinks_start);
                    self.out_routes.truncate(routes_start);
                    self.next_node_id = saved_next_nid;
                    for k in added_inst_node_keys {
                        self.inst_to_node_id.remove(&k);
                    }
                    for k in added_sink_keys {
                        self.seen_clk_sink_pins.remove(&k);
                    }
                    for ik in added_clk_nodes {
                        if let Some(v) = self.clk_nodes_by_inst.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.clk_nodes_by_inst.remove(&ik);
                            }
                        }
                    }
                    for ik in added_leaf_cells {
                        if let Some(v) = self.leaf_clk_cells_by_inst.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.leaf_clk_cells_by_inst.remove(&ik);
                            }
                        }
                    }
                    for ik in added_input_clocks {
                        if let Some(v) = self.inst_input_clocks.get_mut(&ik) {
                            v.pop();
                            if v.is_empty() {
                                self.inst_input_clocks.remove(&ik);
                            }
                        }
                    }
                    for dnk in added_cut_parents {
                        if let Some(v) = self.cut_parent_by_net.get_mut(&dnk) {
                            v.pop();
                            if v.is_empty() {
                                self.cut_parent_by_net.remove(&dnk);
                            }
                        }
                    }
                    if !existed_visited {
                        self.visited_nets.remove(clk_name);
                    } else if let Some(cv) = self.visited_nets.get_mut(clk_name) {
                        for ni in newly_visited {
                            cv.remove(&ni);
                        }
                    }
                    return false;
                }

                if !self.clock_roots_map.contains_key(clk_name) {
                    self.clock_roots_order.push(clk_name.to_string());
                    self.clock_roots_map.insert(
                        clk_name.to_string(),
                        (root_pin_label.chars().take(256).collect(), rx, ry),
                    );
                }
                let mut all_p_list: Vec<String> = Vec::new();
                if let Some(pc) = parent_clk {
                    if !pc.is_empty() {
                        all_p_list.push(pc.to_string());
                    }
                }
                for pc in parent_clks {
                    if !pc.is_empty() && pc != clk_name && !all_p_list.contains(pc) {
                        all_p_list.push(pc.clone());
                    }
                }
                let is_gen_flag = if is_inferred {
                    false
                } else {
                    is_generated_override.unwrap_or(!all_p_list.is_empty())
                };
                if !all_p_list.is_empty()
                    || is_gen_flag
                    || !gen_rule.is_empty()
                    || period_ns.is_some()
                    || is_inferred
                    || clock_origin != "sdc"
                {
                    if let Some(pc) = parent_clk {
                        if !pc.is_empty() && !self.parent_clock_of.contains_key(clk_name) {
                            self.parent_clock_of
                                .insert(clk_name.to_string(), pc.to_string());
                        }
                    }
                    if let Some(prev) = self.clock_meta_map.get_mut(clk_name) {
                        if let Some(pc) = parent_clk {
                            if !pc.is_empty() && prev.1.is_empty() {
                                prev.1 = pc.to_string();
                            }
                        }
                        for pc in &all_p_list {
                            if !prev.2.contains(pc) {
                                prev.2.push(pc.clone());
                            }
                        }
                        if is_gen_flag && !prev.7 {
                            prev.3 = true;
                        }
                        if !gen_rule.is_empty() && prev.4.is_empty() {
                            prev.4 = gen_rule.to_string();
                        }
                        if period_ns.is_some() && prev.5.is_none() {
                            prev.5 = period_ns;
                        }
                        if prev.7 && !is_inferred {
                            prev.7 = false;
                            prev.6 = clock_origin.to_string();
                        }
                    } else {
                        self.clock_meta_order.push(clk_name.to_string());
                        let primary_p = parent_clk
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .or_else(|| all_p_list.first().cloned())
                            .unwrap_or_default();
                        self.clock_meta_map.insert(
                            clk_name.to_string(),
                            (
                                clk_name.to_string(),
                                primary_p,
                                all_p_list,
                                is_gen_flag,
                                gen_rule.to_string(),
                                period_ns,
                                clock_origin.to_string(),
                                is_inferred,
                            ),
                        );
                    }
                }
                true
            }

            fn measure_unmatched(
                &mut self,
                r_net_idx: usize,
                stop_nets: &FxHashSet<usize>,
                record_routes: bool,
                route_label: &str,
            ) -> (
                usize,
                usize,
                usize,
                usize,
                usize,
                f64,
                Vec<String>,
                Option<(f64, f64, f64, f64)>,
            ) {
                let mut seen_n: FxHashSet<usize> = FxHashSet::default();
                let mut seen_cells: FxHashSet<String> = FxHashSet::default();
                let mut seen_sinks: FxHashSet<(String, String)> = FxHashSet::default();
                let mut seen_macro_sinks: FxHashSet<(String, String)> = FxHashSet::default();
                let mut layers_seen: Vec<String> = Vec::new();
                let mut layers_set: FxHashSet<String> = FxHashSet::default();
                let mut seg_count = 0usize;
                let mut wirelength = 0.0f64;
                let mut min_x = f64::INFINITY;
                let mut min_y = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut max_y = f64::NEG_INFINITY;
                let mut q_diag: VecDeque<(usize, i64)> = VecDeque::new();
                q_diag.push_back((r_net_idx, 0));

                while let Some((n_idx, cur_d)) = q_diag.pop_front() {
                    if seen_n.contains(&n_idx) {
                        continue;
                    }
                    if n_idx != r_net_idx && stop_nets.contains(&n_idx) {
                        continue;
                    }
                    seen_n.insert(n_idx);
                    let mut child_found = false;
                    for (inst, pin) in &self.net_loads[n_idx] {
                        if inst == "PIN" {
                            continue;
                        }
                        let mac_opt = self.resolve_macro(inst);
                        let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                        let master = self
                            .inst_info_fx
                            .get(resolved_inst)
                            .or_else(|| self.inst_info_fx.get(inst.as_str()))
                            .map(|r| r.2.as_str())
                            .unwrap_or("");
                        let downstream = self
                            .driver_to_nets
                            .get(inst.as_str())
                            .map(|v| v.as_slice())
                            .unwrap_or(&[]);
                        let cont_dn: Vec<usize> = downstream
                            .iter()
                            .copied()
                            .filter(|dn| !stop_nets.contains(dn) && *dn != r_net_idx)
                            .collect();
                        let is_macro = mac_opt.is_some();
                        let is_clk_cell = is_clk_cell_master(master);
                        let is_div_ff = is_divider_ff_master(master);
                        if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                            child_found = true;
                            seen_cells.insert(inst.clone());
                            for dn in cont_dn {
                                if !seen_n.contains(&dn) {
                                    q_diag.push_back((dn, (cur_d + 1).min(255)));
                                }
                            }
                        } else {
                            let pin_up = pin.to_ascii_uppercase();
                            let resolved_pin = if is_macro
                                || is_clk_in_pin(&pin_up)
                                || is_macro_clk_pin(pin)
                            {
                                pin.as_str()
                            } else {
                                "CLK"
                            };
                            let sk_k =
                                (resolved_inst.to_string(), resolved_pin.to_ascii_uppercase());
                            seen_sinks.insert(sk_k.clone());
                            if is_macro {
                                seen_macro_sinks.insert(sk_k);
                            }
                        }
                    }
                    let is_leaf_net = !child_found;
                    let is_trunk_net = !is_leaf_net;
                    let (_, _, ref segs, is_ndr, is_shield) = self.clock_nets[n_idx];
                    for (layer, sx0, sy0, sx1, sy1) in segs {
                        seg_count += 1;
                        let dx = sx1 - sx0;
                        let dy = sy1 - sy0;
                        wirelength += (dx * dx + dy * dy).sqrt();
                        min_x = min_x.min(*sx0).min(*sx1);
                        max_x = max_x.max(*sx0).max(*sx1);
                        min_y = min_y.min(*sy0).min(*sy1);
                        max_y = max_y.max(*sy0).max(*sy1);
                        if !layer.is_empty() && layers_set.insert(layer.clone()) {
                            layers_seen.push(layer.clone());
                        }
                        if record_routes
                            && (self.rmode == "full" || (self.rmode == "trunk" && is_trunk_net))
                        {
                            self.out_unmatched_routes.push((
                                route_label.to_string(),
                                layer.clone(),
                                *sx0,
                                *sy0,
                                *sx1,
                                *sy1,
                                cur_d.min(255),
                                is_trunk_net,
                                is_leaf_net,
                                is_ndr,
                                is_shield,
                                -1,
                                -1,
                            ));
                        }
                    }
                }
                let bbox = if min_x <= max_x && min_y <= max_y {
                    Some((
                        round_even(min_x, 10_000.0),
                        round_even(min_y, 10_000.0),
                        round_even(max_x, 10_000.0),
                        round_even(max_y, 10_000.0),
                    ))
                } else {
                    None
                };
                layers_seen.truncate(32);
                (
                    seen_n.len(),
                    seen_cells.len(),
                    seen_sinks.len(),
                    seen_macro_sinks.len(),
                    seg_count,
                    round_even(wirelength, 1000.0),
                    layers_seen,
                    bbox,
                )
            }
        }

        let mut ctx = BfsCtx {
            clock_nets: &clock_nets,
            inst_info_fx: &inst_info_fx,
            macro_exact: &macro_exact,
            macro_norm: &macro_norm,
            macro_size_fx: &macro_size_fx,
            pin_map_fx: &pin_map_fx,
            lef_pin_lookup: &lef_pin_lookup,
            driver_to_nets: &driver_to_nets,
            net_driver: &net_driver,
            net_driver_pin: &net_driver_pin,
            net_loads: &net_loads,
            master_specs_by_net: &master_specs_by_net,
            gen_specs_by_net: &gen_specs_by_net,
            parsed_specs: &parsed_specs,
            rmode: &rmode,
            net_ep_cache: FxHashMap::default(),
            next_node_id: 1,
            visited_nets: FxHashMap::default(),
            parent_clock_of: FxHashMap::default(),
            inst_to_node_id: FxHashMap::default(),
            clk_nodes_by_inst: FxHashMap::default(),
            leaf_clk_cells_by_inst: FxHashMap::default(),
            inst_input_clocks: FxHashMap::default(),
            cut_parent_by_net: FxHashMap::default(),
            cut_in_net_by_key: FxHashMap::default(),
            inst_in_net_by_key: FxHashMap::default(),
            root_port_nodes: FxHashMap::default(),
            seen_clk_sink_pins: FxHashSet::default(),
            clock_roots_order: Vec::new(),
            clock_roots_map: FxHashMap::default(),
            clock_meta_order: Vec::new(),
            clock_meta_map: FxHashMap::default(),
            out_nodes: Vec::new(),
            out_sinks: Vec::new(),
            out_routes: Vec::new(),
            out_unmatched: Vec::new(),
            out_unmatched_routes: Vec::new(),
        };

        // Pass 1: Top-level IO ports & SDC master clocks
        let mut port_root_indices: FxHashSet<usize> = FxHashSet::default();
        let mut started_root_nets: FxHashSet<usize> = FxHashSet::default();
        let mut unmatched_port_roots: Vec<(String, usize)> = Vec::new();
        for (port_name, r_net_idx) in &root_nets {
            let r_net_idx = *r_net_idx;
            port_root_indices.insert(r_net_idx);
            if let Some(mspecs) = master_specs_by_net.get(&r_net_idx) {
                started_root_nets.insert(r_net_idx);
                for &si in mspecs {
                    let sp = &parsed_specs[si];
                    ctx.run_clock_bfs(
                        &sp.0,
                        r_net_idx,
                        port_name,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        "root",
                        &sp.4,
                        sp.5,
                        Some(false),
                        "sdc",
                        false,
                        false,
                    );
                }
            } else if gen_specs_by_net.contains_key(&r_net_idx) {
                continue;
            } else if policy == "def_infer" {
                started_root_nets.insert(r_net_idx);
                ctx.run_clock_bfs(
                    port_name,
                    r_net_idx,
                    port_name,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    "",
                    None,
                    Some(false),
                    "def",
                    false,
                    false,
                );
            } else {
                unmatched_port_roots.push((port_name.clone(), r_net_idx));
            }
        }

        for &r_net_idx in &master_net_order {
            if port_root_indices.contains(&r_net_idx) {
                continue;
            }
            started_root_nets.insert(r_net_idx);
            let rpin_lbl = ctx.format_root_pin_label(r_net_idx);
            for &si in &master_specs_by_net[&r_net_idx] {
                let sp = &parsed_specs[si];
                ctx.run_clock_bfs(
                    &sp.0,
                    r_net_idx,
                    &rpin_lbl,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    &sp.4,
                    sp.5,
                    Some(false),
                    "sdc",
                    false,
                    false,
                );
            }
        }

        // Pass 2: Generated clocks & internal roots (Kahn topological execution)
        let mut all_load_insts: FxHashSet<&str> = FxHashSet::default();
        for loads in &net_loads {
            for (inst, _) in loads {
                all_load_insts.insert(inst.as_str());
            }
        }
        // (r_net_idx, spec_ord, drv_name, is_macro_drv, is_div_ff, is_topo_src, gspec_idx)
        type PendingItem = (usize, i32, String, bool, bool, bool, Option<usize>);
        let mut pending_internal: Vec<PendingItem> = Vec::new();
        let mut unmatched_internal: Vec<(usize, String, bool, bool, bool)> = Vec::new();

        for (idx, (drv_name, is_port)) in net_driver.iter().enumerate() {
            let gspecs = gen_specs_by_net.get(&idx);
            if gspecs.is_none() && (started_root_nets.contains(&idx) || *is_port || drv_name.is_empty()) {
                continue;
            }
            let is_macro_drv = !drv_name.is_empty() && resolve_macro(drv_name).is_some();
            let drv_master = inst_info_fx
                .get(drv_name.as_str())
                .map(|r| r.2.as_str())
                .unwrap_or("");
            let is_div_ff = is_divider_ff_master(drv_master);
            let is_topo_src = !drv_name.is_empty() && !all_load_insts.contains(drv_name.as_str());
            if let Some(gs) = gspecs {
                for (spec_ord, &si) in gs.iter().enumerate() {
                    pending_internal.push((
                        idx,
                        spec_ord as i32,
                        drv_name.clone(),
                        is_macro_drv,
                        is_div_ff,
                        is_topo_src,
                        Some(si),
                    ));
                }
            } else if is_topo_src || is_macro_drv || is_div_ff {
                if policy == "def_infer" {
                    pending_internal.push((
                        idx,
                        -1,
                        drv_name.clone(),
                        is_macro_drv,
                        is_div_ff,
                        is_topo_src,
                        None,
                    ));
                } else {
                    unmatched_internal.push((idx, drv_name.clone(), is_macro_drv, is_div_ff, is_topo_src));
                }
            }
        }

        let mut pending_gen_names_ci: FxHashSet<String> = FxHashSet::default();
        for sp_list in gen_specs_by_net.values() {
            for &si in sp_list {
                pending_gen_names_ci.insert(parsed_specs[si].0.to_ascii_lowercase());
            }
        }

        // Static dependency DAG among pending_internal
        let mut cand_by_key: FxHashMap<(usize, i32), usize> = FxHashMap::default();
        let mut cand_keys_by_net: FxHashMap<usize, Vec<(usize, i32)>> = FxHashMap::default();
        let mut cand_keys_by_drv: FxHashMap<String, Vec<(usize, i32)>> = FxHashMap::default();
        let mut pending_gen_keys_by_name_ci: FxHashMap<String, Vec<(usize, i32)>> = FxHashMap::default();
        for (pi, item) in pending_internal.iter().enumerate() {
            let ck = (item.0, item.1);
            cand_by_key.insert(ck, pi);
            cand_keys_by_net.entry(item.0).or_default().push(ck);
            if !item.2.is_empty() {
                cand_keys_by_drv.entry(item.2.clone()).or_default().push(ck);
                if item.3 {
                    if let Some(mn) = resolve_macro(&item.2) {
                        if mn != item.2.as_str() {
                            cand_keys_by_drv.entry(mn.to_string()).or_default().push(ck);
                        }
                    }
                }
            }
            if let Some(si) = item.6 {
                pending_gen_keys_by_name_ci
                    .entry(parsed_specs[si].0.to_ascii_lowercase())
                    .or_default()
                    .push(ck);
            }
        }

        let mut dep_children: FxHashMap<(usize, i32), FxHashSet<(usize, i32)>> = FxHashMap::default();
        let mut dep_parents: FxHashMap<(usize, i32), FxHashSet<(usize, i32)>> = FxHashMap::default();
        for &ck in cand_by_key.keys() {
            dep_children.insert(ck, FxHashSet::default());
            dep_parents.insert(ck, FxHashSet::default());
        }
        for item in &pending_internal {
            let ck = (item.0, item.1);
            if let Some(si) = item.6 {
                let pclk = &parsed_specs[si].2;
                if !pclk.is_empty() {
                    if let Some(pkeys) = pending_gen_keys_by_name_ci.get(&pclk.to_ascii_lowercase()) {
                        for &pk in pkeys {
                            if pk != ck {
                                dep_children.get_mut(&pk).unwrap().insert(ck);
                                dep_parents.get_mut(&ck).unwrap().insert(pk);
                            }
                        }
                    }
                }
            }
        }

        for (&src_net, src_keys) in &cand_keys_by_net {
            let mut seen_probe: FxHashSet<usize> = FxHashSet::default();
            let mut q_probe: VecDeque<usize> = VecDeque::new();
            q_probe.push_back(src_net);
            let mut reached: FxHashSet<(usize, i32)> = FxHashSet::default();
            while let Some(n_idx) = q_probe.pop_front() {
                if !seen_probe.insert(n_idx) {
                    continue;
                }
                for (inst, _pin) in &net_loads[n_idx] {
                    if inst == "PIN" {
                        continue;
                    }
                    let mac_opt = resolve_macro(inst);
                    let resolved_inst = mac_opt.unwrap_or(inst.as_str());
                    let master = inst_info_fx
                        .get(resolved_inst)
                        .or_else(|| inst_info_fx.get(inst.as_str()))
                        .map(|r| r.2.as_str())
                        .unwrap_or("");
                    let downstream = driver_to_nets
                        .get(inst.as_str())
                        .map(|v| v.as_slice())
                        .unwrap_or(&[]);
                    let mut m_cut = false;
                    let mut cut_dn = Vec::new();
                    let mut cont_dn = Vec::new();
                    for &dn in downstream {
                        if dn != src_net && master_specs_by_net.contains_key(&dn) {
                            m_cut = true;
                        }
                        if dn != src_net && gen_specs_by_net.contains_key(&dn) {
                            cut_dn.push(dn);
                        }
                        if (!gen_specs_by_net.contains_key(&dn)
                            && !master_specs_by_net.contains_key(&dn))
                            || dn == src_net
                        {
                            cont_dn.push(dn);
                        }
                    }
                    let is_macro = mac_opt.is_some();
                    let is_clk_cell = is_clk_cell_master(master);
                    let is_div_ff = is_divider_ff_master(master);
                    for &dn in &cut_dn {
                        if let Some(dks) = cand_keys_by_net.get(&dn) {
                            for &dk in dks {
                                if dk.0 != src_net {
                                    reached.insert(dk);
                                }
                            }
                        }
                    }
                    if !cont_dn.is_empty() && !is_macro && (is_clk_cell || !is_div_ff) {
                        for dn in cont_dn {
                            if !seen_probe.contains(&dn) {
                                q_probe.push_back(dn);
                            }
                        }
                    } else if !((!cut_dn.is_empty() || m_cut) && !is_macro && !is_div_ff) {
                        if !downstream.is_empty() || is_macro {
                            for ti in [inst.as_str(), resolved_inst] {
                                if let Some(dks) = cand_keys_by_drv.get(ti) {
                                    for &dk in dks {
                                        if dk.0 != src_net {
                                            reached.insert(dk);
                                        }
                                    }
                                }
                                if resolved_inst == inst.as_str() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            for &sk in src_keys {
                for &dk in &reached {
                    if dk != sk {
                        dep_children.get_mut(&sk).unwrap().insert(dk);
                        dep_parents.get_mut(&dk).unwrap().insert(sk);
                    }
                }
            }
        }

        let mut unprocessed: FxHashSet<(usize, i32)> = cand_by_key.keys().copied().collect();
        let mut in_deg: FxHashMap<(usize, i32), usize> = dep_parents
            .iter()
            .map(|(&u, ps)| (u, ps.len()))
            .collect();

        while !unprocessed.is_empty() {
            let ready: Vec<(usize, i32)> = unprocessed
                .iter()
                .copied()
                .filter(|u| in_deg[u] == 0)
                .collect();
            let pick_key = if !ready.is_empty() {
                *ready
                    .iter()
                    .min_by_key(|&&u| {
                        let it = &pending_internal[cand_by_key[&u]];
                        let p_info = ctx.pick_parent(it.0, &it.2, it.6, &pending_gen_names_ci);
                        (
                            u8::from(it.6.is_none()),
                            u8::from(!it.3),
                            p_info.as_ref().map(|p| p.2).unwrap_or(255),
                            it.0,
                            it.1,
                        )
                    })
                    .unwrap()
            } else {
                *unprocessed
                    .iter()
                    .min_by_key(|&&u| {
                        let it = &pending_internal[cand_by_key[&u]];
                        let p_info = ctx.pick_parent(it.0, &it.2, it.6, &pending_gen_names_ci);
                        let has_func_parent = p_info
                            .as_ref()
                            .map(|p| !ctx.is_scan_clock_chain(&p.0))
                            .unwrap_or(false);
                        let sdc_ready = match it.6 {
                            Some(si) => {
                                let pclk = &parsed_specs[si].2;
                                pclk.is_empty()
                                    || ctx.find_existing_clock_ci(pclk).is_some()
                                    || !pending_gen_keys_by_name_ci
                                        .contains_key(&pclk.to_ascii_lowercase())
                            }
                            None => false,
                        };
                        (
                            u8::from(!has_func_parent),
                            u8::from(!sdc_ready),
                            u8::from(!(it.3 || it.5)),
                            in_deg[&u],
                            p_info.as_ref().map(|p| p.2).unwrap_or(255),
                            it.0,
                            it.1,
                        )
                    })
                    .unwrap()
            };

            unprocessed.remove(&pick_key);
            let it = &pending_internal[cand_by_key[&pick_key]];
            let (r_net_idx, drv_name, is_macro_drv, is_div_ff, gspec_idx) =
                (it.0, it.2.as_str(), it.3, it.4, it.6);
            let drv_master = inst_info_fx
                .get(drv_name)
                .map(|r| r.2.as_str())
                .unwrap_or("");
            let is_pll = is_macro_drv && is_pll_macro(drv_name, drv_master);
            let root_pin_label = ctx.format_root_pin_label(r_net_idx);
            let parent_info = ctx.pick_parent(r_net_idx, drv_name, gspec_idx, &pending_gen_names_ci);

            if let Some(si) = gspec_idx {
                let gsp = &parsed_specs[si];
                let p_clk = parent_info.as_ref().map(|p| p.0.clone()).or_else(|| {
                    if !gsp.2.is_empty() {
                        ctx.find_existing_clock_ci(&gsp.2)
                    } else {
                        None
                    }
                });
                let p_nid = parent_info.as_ref().map(|p| p.1).unwrap_or(-1);
                let p_depth = parent_info.as_ref().map(|p| p.2).unwrap_or(0);
                let mut p_in_net = -1i64;
                if let Some(ref pc) = p_clk {
                    if p_nid >= 0 {
                        p_in_net = ctx
                            .cut_in_net_by_key
                            .get(&(r_net_idx, pc.clone(), p_nid))
                            .copied()
                            .unwrap_or(-1);
                        if p_in_net < 0 && !drv_name.is_empty() {
                            p_in_net = ctx
                                .inst_in_net_by_key
                                .get(&(drv_name.to_string(), pc.clone(), p_nid))
                                .copied()
                                .unwrap_or(-1);
                            if p_in_net < 0 {
                                if let Some(mn) = ctx.resolve_macro(drv_name) {
                                    p_in_net = ctx
                                        .inst_in_net_by_key
                                        .get(&(mn.to_string(), pc.clone(), p_nid))
                                        .copied()
                                        .unwrap_or(-1);
                                }
                            }
                        }
                    }
                }
                let all_p = ctx.collect_all_parents(r_net_idx, drv_name, Some(si), p_clk.as_deref());
                let gen_rule = if !gsp.4.is_empty() {
                    gsp.4.as_str()
                } else if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "div"
                };
                let root_role = if is_macro_drv || p_nid < 0 {
                    "root"
                } else if is_div_ff {
                    "div"
                } else {
                    let inf = infer_role_from_master(drv_master);
                    if inf != "logic" { inf } else { "div" }
                };
                ctx.run_clock_bfs(
                    &gsp.0,
                    r_net_idx,
                    &root_pin_label,
                    p_clk.as_deref(),
                    &all_p,
                    p_nid,
                    p_in_net,
                    p_depth,
                    root_role,
                    gen_rule,
                    gsp.5,
                    Some(true),
                    "sdc",
                    false,
                    true,
                );
            } else if let Some((p_clk, p_nid, p_depth)) = parent_info {
                let mut p_in_net = ctx
                    .cut_in_net_by_key
                    .get(&(r_net_idx, p_clk.clone(), p_nid))
                    .copied()
                    .unwrap_or(-1);
                if p_in_net < 0 && !drv_name.is_empty() {
                    p_in_net = ctx
                        .inst_in_net_by_key
                        .get(&(drv_name.to_string(), p_clk.clone(), p_nid))
                        .copied()
                        .unwrap_or(-1);
                }
                let all_p = ctx.collect_all_parents(r_net_idx, drv_name, None, Some(&p_clk));
                let gen_rule = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "div"
                };
                let clk_name = ctx.alloc_internal_name(r_net_idx, drv_name, gen_rule);
                ctx.run_clock_bfs(
                    &clk_name,
                    r_net_idx,
                    &root_pin_label,
                    Some(&p_clk),
                    &all_p,
                    p_nid,
                    p_in_net,
                    p_depth,
                    if is_macro_drv { "root" } else { "div" },
                    gen_rule,
                    None,
                    None,
                    "def",
                    false,
                    true,
                );
            } else {
                let tag = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    "clk"
                };
                let gen_rule = if is_pll {
                    "pll"
                } else if is_macro_drv {
                    "macro"
                } else {
                    ""
                };
                let clk_name = ctx.alloc_internal_name(r_net_idx, drv_name, tag);
                ctx.run_clock_bfs(
                    &clk_name,
                    r_net_idx,
                    &root_pin_label,
                    None,
                    &[],
                    -1,
                    -1,
                    0,
                    "root",
                    gen_rule,
                    None,
                    None,
                    "def",
                    false,
                    true,
                );
            }

            for &ch in &dep_children[&pick_key] {
                if unprocessed.contains(&ch) {
                    if let Some(d) = in_deg.get_mut(&ch) {
                        *d = d.saturating_sub(1);
                    }
                }
            }
        }

        // Pass 2b: unmatched ports & internal candidates under sdc_strict / include_inferred
        if policy == "sdc_strict" || policy == "include_inferred" {
            let mut sdc_owned: FxHashSet<usize> = master_specs_by_net
                .keys()
                .chain(gen_specs_by_net.keys())
                .copied()
                .collect();
            for vset in ctx.visited_nets.values() {
                for &ni in vset {
                    sdc_owned.insert(ni);
                }
            }
            let record_diag = policy == "sdc_strict";

            for (port_name, r_net_idx) in unmatched_port_roots {
                if sdc_owned.contains(&r_net_idx) {
                    continue;
                }
                let (rx, ry) = pin_map_fx.get(&port_name).copied().unwrap_or((0.0, 0.0));
                let rlbl = format!("unmatched_port:{port_name}");
                let (n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox) =
                    ctx.measure_unmatched(r_net_idx, &sdc_owned, record_diag, &rlbl);
                let mut promoted = String::new();
                if policy == "include_inferred" {
                    let base_p: String = port_name.trim().chars().take(256).collect();
                    let cand_name =
                        if !base_p.is_empty() && !ctx.clock_roots_map.contains_key(&base_p) {
                            base_p
                        } else {
                            ctx.alloc_internal_name(r_net_idx, &port_name, "port")
                        };
                    if ctx.run_clock_bfs(
                        &cand_name,
                        r_net_idx,
                        &port_name,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        "root",
                        "inferred_port",
                        None,
                        Some(false),
                        "inferred_port",
                        true,
                        false,
                    ) {
                        promoted = cand_name;
                    }
                }
                let net_nm: String = clock_nets[r_net_idx]
                    .0
                    .replace('\\', "")
                    .trim()
                    .chars()
                    .take(256)
                    .collect();
                ctx.out_unmatched.push((
                    "unmatched_port".to_string(),
                    port_name.chars().take(256).collect(),
                    net_nm,
                    true,
                    round_even(rx, 10_000.0),
                    round_even(ry, 10_000.0),
                    bbox,
                    Vec::new(),
                    n_cnt,
                    c_cnt,
                    sk_cnt,
                    msk_cnt,
                    seg_cnt,
                    wl_um,
                    m_layers,
                    promoted,
                ));
            }

            unmatched_internal.sort_by_key(|it| (u8::from(!it.2), it.0));
            let mut inferred_seq_by_kind: FxHashMap<&str, usize> = FxHashMap::default();
            for (r_net_idx, drv_name, is_macro_drv, is_div_ff, _is_topo) in unmatched_internal {
                if sdc_owned.contains(&r_net_idx) {
                    continue;
                }
                let drv_master = inst_info_fx
                    .get(drv_name.as_str())
                    .map(|r| r.2.as_str())
                    .unwrap_or("");
                let is_pll = is_macro_drv && is_pll_macro(&drv_name, drv_master);
                let um_kind = if is_pll {
                    "inferred_pll"
                } else if is_macro_drv {
                    "inferred_macro"
                } else if is_div_ff {
                    "inferred_divider"
                } else {
                    "inferred_source"
                };
                let root_pin_label = ctx.format_root_pin_label(r_net_idx);
                let drv_inst_key = ctx.resolve_macro(&drv_name).unwrap_or(drv_name.as_str());
                let fb = pin_map_fx.get(&drv_name).copied().unwrap_or((0.0, 0.0));
                let (rx, ry) = ctx.pin_xy(drv_inst_key, &net_driver_pin[r_net_idx], r_net_idx, 1, fb);
                let rlbl = format!(
                    "{um_kind}:{}",
                    if root_pin_label.is_empty() {
                        clock_nets[r_net_idx].0.as_str()
                    } else {
                        root_pin_label.as_str()
                    }
                );
                let (n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox) =
                    ctx.measure_unmatched(r_net_idx, &sdc_owned, record_diag, &rlbl);
                if sk_cnt == 0 && c_cnt == 0 && seg_cnt == 0 {
                    continue;
                }
                let parent_info = ctx.pick_parent(r_net_idx, &drv_name, None, &pending_gen_names_ci);
                let p_clk = parent_info.as_ref().map(|p| p.0.as_str());
                let all_p = ctx.collect_all_parents(r_net_idx, &drv_name, None, p_clk);
                let mut promoted = String::new();
                if policy == "include_inferred" {
                    let base_inf: String = if is_macro_drv && !root_pin_label.is_empty() {
                        format!("inferred:{root_pin_label}").chars().take(256).collect()
                    } else {
                        let e = inferred_seq_by_kind.entry(um_kind).or_insert(0);
                        *e += 1;
                        format!("{um_kind}_{}", *e)
                    };
                    let mut cand_name = base_inf.clone();
                    if ctx.clock_roots_map.contains_key(&cand_name) {
                        let mut seq = 2usize;
                        let pfx: String = base_inf.chars().take(250).collect();
                        while ctx.clock_roots_map.contains_key(&format!("{pfx}_{seq}")) {
                            seq += 1;
                        }
                        cand_name = format!("{pfx}_{seq}");
                    }
                    let eff_rpin = if is_macro_drv {
                        root_pin_label.as_str()
                    } else {
                        cand_name.as_str()
                    };
                    if ctx.run_clock_bfs(
                        &cand_name,
                        r_net_idx,
                        eff_rpin,
                        None,
                        &[],
                        -1,
                        -1,
                        0,
                        if is_macro_drv { "root" } else { "div" },
                        um_kind,
                        None,
                        Some(false),
                        um_kind,
                        true,
                        true,
                    ) {
                        promoted = cand_name;
                    }
                }
                let net_nm: String = clock_nets[r_net_idx]
                    .0
                    .replace('\\', "")
                    .trim()
                    .chars()
                    .take(256)
                    .collect();
                ctx.out_unmatched.push((
                    um_kind.to_string(),
                    root_pin_label.chars().take(256).collect(),
                    net_nm,
                    is_macro_drv,
                    round_even(rx, 10_000.0),
                    round_even(ry, 10_000.0),
                    bbox,
                    all_p,
                    n_cnt,
                    c_cnt,
                    sk_cnt,
                    msk_cnt,
                    seg_cnt,
                    wl_um,
                    m_layers,
                    promoted,
                ));
            }
        }

        let BfsCtx {
            mut clock_roots_map,
            clock_roots_order,
            mut clock_meta_map,
            clock_meta_order,
            out_nodes,
            out_sinks,
            out_routes,
            out_unmatched,
            out_unmatched_routes,
            next_node_id,
            clk_nodes_by_inst,
            leaf_clk_cells_by_inst,
            root_port_nodes,
            inst_to_node_id,
            seen_clk_sink_pins,
            ..
        } = ctx;

        let clock_roots: Vec<OutClockRoot> = clock_roots_order
            .into_iter()
            .filter_map(|cn| clock_roots_map.remove(&cn).map(|(rp, x, y)| (cn, rp, x, y)))
            .collect();
        let clock_meta: Vec<OutClockMeta> = clock_meta_order
            .into_iter()
            .filter_map(|cn| clock_meta_map.remove(&cn))
            .collect();

        GraphOut {
            clock_roots,
            clock_meta,
            nodes: out_nodes,
            sinks: out_sinks,
            routes: out_routes,
            unmatched_clock_nets: out_unmatched,
            unmatched_routes: out_unmatched_routes,
            next_node_id,
            clk_nodes_by_inst: clk_nodes_by_inst.into_iter().collect(),
            leaf_clk_cells_by_inst: leaf_clk_cells_by_inst.into_iter().collect(),
            root_port_nodes: root_port_nodes
                .into_iter()
                .map(|(k, (c, nid))| (k, c, nid))
                .collect(),
            inst_to_node_id: inst_to_node_id
                .into_iter()
                .map(|((c, i), nid)| (c, i, nid))
                .collect(),
            seen_clk_sink_pins: seen_clk_sink_pins.into_iter().collect(),
        }
    });

    let py_out = PyDict::new(py);
    py_out.set_item("clock_roots", res.clock_roots)?;
    py_out.set_item("clock_meta", res.clock_meta)?;
    py_out.set_item("nodes", res.nodes)?;
    py_out.set_item("sinks", res.sinks)?;
    let pack_routes = |routes: Vec<OutRoute>| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for r in routes {
            let items: [PyObject; 13] = [
                r.0.into_py_any(py)?, r.1.into_py_any(py)?, r.2.into_py_any(py)?, r.3.into_py_any(py)?,
                r.4.into_py_any(py)?, r.5.into_py_any(py)?, r.6.into_py_any(py)?, r.7.into_py_any(py)?,
                r.8.into_py_any(py)?, r.9.into_py_any(py)?, r.10.into_py_any(py)?, r.11.into_py_any(py)?,
                r.12.into_py_any(py)?,
            ];
            lst.append(PyTuple::new(py, items)?)?;
        }
        Ok(lst.unbind())
    };
    py_out.set_item("routes", pack_routes(res.routes)?)?;
    let py_um = PyList::empty(py);
    for u in res.unmatched_clock_nets {
        let items: [PyObject; 16] = [
            u.0.into_py_any(py)?, u.1.into_py_any(py)?, u.2.into_py_any(py)?, u.3.into_py_any(py)?,
            u.4.into_py_any(py)?, u.5.into_py_any(py)?, u.6.into_py_any(py)?, u.7.into_py_any(py)?,
            u.8.into_py_any(py)?, u.9.into_py_any(py)?, u.10.into_py_any(py)?, u.11.into_py_any(py)?,
            u.12.into_py_any(py)?, u.13.into_py_any(py)?, u.14.into_py_any(py)?, u.15.into_py_any(py)?,
        ];
        py_um.append(PyTuple::new(py, items)?)?;
    }
    py_out.set_item("unmatched_clock_nets", py_um)?;
    py_out.set_item("unmatched_routes", pack_routes(res.unmatched_routes)?)?;
    py_out.set_item("next_node_id", res.next_node_id)?;
    py_out.set_item("clk_nodes_by_inst", res.clk_nodes_by_inst)?;
    py_out.set_item("leaf_clk_cells_by_inst", res.leaf_clk_cells_by_inst)?;
    py_out.set_item("root_port_nodes", res.root_port_nodes)?;
    py_out.set_item("inst_to_node_id", res.inst_to_node_id)?;
    py_out.set_item("seen_clk_sink_pins", res.seen_clk_sink_pins)?;
    Ok(py_out.unbind())
}

// ---------------------------------------------------------------------------
// 4. Full `build_cts_pack_from_raw` Compute Core (`build_cts_pack_rows_rs`)
// ---------------------------------------------------------------------------

type BoundIn = (String, Vec<Vec<(f64, f64)>>, Vec<String>);
type SceneMacroIn = (String, String, f64, f64, f64, f64, Option<Vec<(f64, f64)>>);
type ClockMetaIn = (String, String, Vec<String>, bool, String, Option<f64>, String, bool);
type RawNodeIn = (
    i64,
    i64,
    String,
    f64,
    f64,
    i64,
    String,
    String,
    Option<f64>,
    Option<f64>,
    i64,
    String,
    String,
    String,
    bool,
    bool,
);
type RawSinkIn = (
    i64,
    String,
    f64,
    f64,
    i64,
    String,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    bool,
    bool,
    String,
    String,
    String,
    String,
    String,
    bool,
    bool,
);
type RawRouteIn = (String, String, f64, f64, f64, f64, i64, f64, bool, bool, bool, bool);

type CtsNodeRowOut = (u32, i32, i32, u32, u16, u16, u16, u16, u16, u16, u16, u8, u8, u8);
type CtsSinkRowOut = (i32, i32, u16, u16, u16, u16, i16, u16, u16, u8, u8);
type CtsRouteRowOut = (u16, u16, u16, u16, u16, u8, u8, u8, u8);
type CtsHistOut = Option<(f64, f64, Vec<usize>)>;
type CtsClockSetOut = (usize, Vec<usize>, usize, Vec<i32>);
type CtsMacroSinkOut = (
    String,
    String,
    usize,
    i64,
    u8,
    f64,
    f64,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    u16,
    bool,
);
type CtsClockSummaryOut = (
    usize,
    String,
    String,
    f64,
    f64,
    bool,
    String,
    Option<usize>,
    Vec<usize>,
    Option<usize>,
    String,
    Option<f64>,
    bool,
    usize,
    usize,
    usize,
    usize,
    usize,
    usize,
    usize,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    usize,
    Vec<usize>,
    CtsHistOut,
    CtsHistOut,
    Vec<String>,
);

fn build_histogram_rs(values: &[f64], bins: usize) -> CtsHistOut {
    if values.is_empty() {
        return None;
    }
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &v in values {
        if v < lo {
            lo = v;
        }
        if v > hi {
            hi = v;
        }
    }
    let span = hi - lo;
    if span <= 1e-6 {
        return Some((round_even(lo, 100.0), 1.0, vec![values.len()]));
    }
    let bw = (span / bins as f64).max(0.5);
    let mut counts = vec![0usize; bins];
    for &v in values {
        let mut bi = ((v - lo) / bw) as isize;
        if bi < 0 {
            bi = 0;
        } else if bi >= bins as isize {
            bi = (bins - 1) as isize;
        }
        counts[bi as usize] += 1;
    }
    Some((round_even(lo, 100.0), round_even(bw, 1000.0), counts))
}

fn median_f64(vals: &mut [f64]) -> f64 {
    vals.sort_unstable_by(|a, b| a.total_cmp(b));
    let n = vals.len();
    if n % 2 == 1 {
        vals[n / 2]
    } else {
        0.5 * (vals[n / 2 - 1] + vals[n / 2])
    }
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    die_bbox,
    routing_mode,
    clock_policy,
    bounds_in,
    scene_macros_in,
    clock_roots_in,
    clock_meta_in,
    raw_nodes_py,
    raw_sinks_py,
    raw_routes
))]
pub fn build_cts_pack_rows_rs<'py>(
    py: Python<'py>,
    die_bbox: (f64, f64, f64, f64),
    routing_mode: &str,
    clock_policy: &str,
    bounds_in: Vec<BoundIn>,
    scene_macros_in: Vec<SceneMacroIn>,
    clock_roots_in: Vec<(String, String, f64, f64)>,
    clock_meta_in: Vec<ClockMetaIn>,
    raw_nodes_py: &Bound<'py, PyList>,
    raw_sinks_py: &Bound<'py, PyList>,
    raw_routes: Vec<RawRouteIn>,
) -> PyResult<Py<PyDict>> {
    let mut raw_nodes: Vec<RawNodeIn> = Vec::with_capacity(raw_nodes_py.len());
    for item in raw_nodes_py.iter() {
        raw_nodes.push((
            item.get_item(0)?.extract()?,
            item.get_item(1)?.extract()?,
            item.get_item(2)?.extract()?,
            item.get_item(3)?.extract()?,
            item.get_item(4)?.extract()?,
            item.get_item(5)?.extract()?,
            item.get_item(6)?.extract()?,
            item.get_item(7)?.extract()?,
            item.get_item(8)?.extract()?,
            item.get_item(9)?.extract()?,
            item.get_item(10)?.extract()?,
            item.get_item(11)?.extract()?,
            item.get_item(12)?.extract()?,
            item.get_item(13)?.extract()?,
            item.get_item(14)?.extract()?,
            item.get_item(15)?.extract()?,
        ));
    }
    let mut raw_sinks: Vec<RawSinkIn> = Vec::with_capacity(raw_sinks_py.len());
    for item in raw_sinks_py.iter() {
        raw_sinks.push((
            item.get_item(0)?.extract()?,
            item.get_item(1)?.extract()?,
            item.get_item(2)?.extract()?,
            item.get_item(3)?.extract()?,
            item.get_item(4)?.extract()?,
            item.get_item(5)?.extract()?,
            item.get_item(6)?.extract()?,
            item.get_item(7)?.extract()?,
            item.get_item(8)?.extract()?,
            item.get_item(9)?.extract()?,
            item.get_item(10)?.extract()?,
            item.get_item(11)?.extract()?,
            item.get_item(12)?.extract()?,
            item.get_item(13)?.extract()?,
            item.get_item(14)?.extract()?,
            item.get_item(15)?.extract()?,
            item.get_item(16)?.extract()?,
            item.get_item(17)?.extract()?,
        ));
    }
    let rmode = routing_mode.to_string();
    let policy = clock_policy.to_string();

    struct PackRowsOut {
        metal_layers: Vec<String>,
        wire_widths: Vec<f64>,
        skew_groups: Vec<String>,
        clock_names: Vec<String>,
        clock_sets: Vec<CtsClockSetOut>,
        clocks_summary: Vec<CtsClockSummaryOut>,
        bounds_counts: Vec<(usize, usize, usize)>,
        macro_sinks: Vec<CtsMacroSinkOut>,
        node_rows: Vec<CtsNodeRowOut>,
        sink_rows: Vec<CtsSinkRowOut>,
        sink_names: Vec<String>,
        route_rows: Vec<CtsRouteRowOut>,
        unique_sink_count: usize,
        unique_macro_sink_count: usize,
        unique_oob_sinks: usize,
    }

    let built = py.allow_threads(|| -> PackRowsOut {
        let (x0_die, y0_die, x1_die, y1_die) = die_bbox;

        // 1. Bounds metadata & bounding boxes
        let mut bound_name_to_id: FxHashMap<String, usize> = FxHashMap::default();
        let mut bound_bboxes: Vec<(f64, f64, f64, f64)> = Vec::with_capacity(bounds_in.len());
        for (bid, (bname, polys, _pats)) in bounds_in.iter().enumerate() {
            bound_name_to_id.insert(bname.clone(), bid);
            let mut bx0 = f64::INFINITY;
            let mut by0 = f64::INFINITY;
            let mut bx1 = f64::NEG_INFINITY;
            let mut by1 = f64::NEG_INFINITY;
            for poly in polys {
                for &(px, py) in poly {
                    bx0 = bx0.min(px);
                    by0 = by0.min(py);
                    bx1 = bx1.max(px);
                    by1 = by1.max(py);
                }
            }
            bound_bboxes.push((bx0, by0, bx1, by1));
        }

        let point_in_bound = |bid: usize, px: f64, py: f64| -> bool {
            let (bx0, by0, bx1, by1) = bound_bboxes[bid];
            if px < bx0 || px > bx1 || py < by0 || py > by1 {
                return false;
            }
            bounds_in[bid]
                .1
                .iter()
                .any(|poly| point_in_polygon(px, py, poly, true, 0.01))
        };

        let resolve_bound = |px: f64,
                             py: f64,
                             explicit_name: &str,
                             expected_name: &str,
                             inst_hint: &str|
         -> (u16, bool) {
            let mut exp_id: Option<usize> = if !expected_name.is_empty() {
                bound_name_to_id.get(expected_name).copied()
            } else {
                None
            };
            if exp_id.is_none() && !explicit_name.is_empty() {
                exp_id = bound_name_to_id.get(explicit_name).copied();
            }
            if exp_id.is_none() && !inst_hint.is_empty() {
                for (bid, b) in bounds_in.iter().enumerate() {
                    if !b.2.is_empty() && b.2.iter().any(|pat| fnmatch_case(inst_hint, pat)) {
                        exp_id = Some(bid);
                        break;
                    }
                }
            }
            if let Some(eid) = exp_id {
                let inside = point_in_bound(eid, px, py);
                return (eid as u16, !inside);
            }
            for bid in 0..bounds_in.len() {
                if point_in_bound(bid, px, py) {
                    return (bid as u16, false);
                }
            }
            (CTS_NO_BOUND, false)
        };

        // 2. Index clocks, skew groups, metal layers, widths
        fn norm_clock_name(cname: &str) -> String {
            let trimmed = cname.trim();
            if trimmed.is_empty() {
                "clk_default".to_string()
            } else {
                trimmed.chars().take(256).collect()
            }
        }
        let mut clock_names: Vec<String> = Vec::new();
        let mut clock_id_map: FxHashMap<String, usize> = FxHashMap::default();
        let mut clock_roots_map: FxHashMap<String, (String, f64, f64)> = FxHashMap::default();
        {
            let mut register_clock = |cname: &str| -> usize {
                let c = norm_clock_name(cname);
                if let Some(&id) = clock_id_map.get(&c) {
                    id
                } else {
                    let id = clock_names.len();
                    clock_names.push(c.clone());
                    clock_id_map.insert(c, id);
                    id
                }
            };
            for (cn, rp, rx, ry) in clock_roots_in {
                register_clock(&cn);
                clock_roots_map.insert(cn, (rp, rx, ry));
            }
            for nd in &raw_nodes {
                register_clock(&nd.2);
            }
            for sk in &raw_sinks {
                register_clock(&sk.1);
            }
            for rt in &raw_routes {
                register_clock(&rt.0);
            }
        }
        let get_clock_id = |cname: &str| -> usize { clock_id_map[&norm_clock_name(cname)] };
        let n_clocks = clock_names.len();

        let mut skew_groups: Vec<String> = Vec::new();
        let mut sg_map: FxHashMap<String, u16> = FxHashMap::default();
        let mut get_sg_id = |sg: &str| -> u16 {
            let s: String = sg.trim().chars().take(120).collect();
            if s.is_empty() {
                return CTS_NO_SKEW_GROUP;
            }
            if let Some(&id) = sg_map.get(&s) {
                return id;
            }
            if skew_groups.len() >= 512 {
                return CTS_NO_SKEW_GROUP;
            }
            let id = skew_groups.len() as u16;
            skew_groups.push(s.clone());
            sg_map.insert(s, id);
            id
        };

        let mut metal_layers: Vec<String> = Vec::new();
        let mut layer_map: FxHashMap<String, u8> = FxHashMap::default();
        let mut get_layer_idx = |lay: &str| -> u8 {
            let trimmed = lay.trim();
            let l: String = if trimmed.is_empty() {
                "M4".to_string()
            } else {
                trimmed.chars().take(32).collect()
            };
            if let Some(&id) = layer_map.get(&l) {
                return id;
            }
            if metal_layers.len() >= 64 {
                return 0;
            }
            let id = metal_layers.len() as u8;
            metal_layers.push(l.clone());
            layer_map.insert(l, id);
            id
        };

        let mut wire_widths: Vec<f64> = Vec::new();
        let mut width_map: FxHashMap<u64, u8> = FxHashMap::default();
        let mut get_width_idx = |w: f64| -> u8 {
            let rw = round_even(w.max(0.0), 10_000.0);
            let k = rw.to_bits();
            if let Some(&id) = width_map.get(&k) {
                return id;
            }
            if wire_widths.len() >= 256 {
                return 0;
            }
            let id = wire_widths.len() as u8;
            wire_widths.push(rw);
            width_map.insert(k, id);
            id
        };

        // 2b. Cycle-safe multi-parent clock hierarchy DAG strictly from SDC declarations
        let clock_meta_map: FxHashMap<String, ClockMetaIn> = clock_meta_in
            .into_iter()
            .map(|m| (m.0.clone(), m))
            .collect();
        let default_origin = if policy == "def_infer" { "def" } else { "sdc" };

        let mut is_gen_by_cid = vec![false; n_clocks];
        let mut is_inferred_by_cid = vec![false; n_clocks];
        let mut clock_origin_by_cid = vec![String::new(); n_clocks];
        let mut gen_rule_by_cid = vec![String::new(); n_clocks];
        let mut period_by_cid: Vec<Option<f64>> = vec![None; n_clocks];
        let mut raw_parent_cids: Vec<Vec<usize>> = vec![Vec::new(); n_clocks];

        for cid in 0..n_clocks {
            let cname = &clock_names[cid];
            if let Some(m) = clock_meta_map.get(cname) {
                let origin = m.6.clone();
                let is_inf = m.7 || origin.starts_with("inferred_");
                is_inferred_by_cid[cid] = is_inf;
                clock_origin_by_cid[cid] = origin;
                gen_rule_by_cid[cid] = m.4.clone();
                period_by_cid[cid] = m.5;
            } else {
                is_inferred_by_cid[cid] = false;
                clock_origin_by_cid[cid] = default_origin.to_string();
            }
        }

        for cid in 0..n_clocks {
            let is_sdc = clock_origin_by_cid[cid] == "sdc" && !is_inferred_by_cid[cid];
            if !is_sdc {
                continue;
            }
            if let Some(m) = clock_meta_map.get(&clock_names[cid]) {
                let is_gen = m.3;
                is_gen_by_cid[cid] = is_gen;
                if is_gen {
                    let mut p_list = Vec::new();
                    if !m.1.is_empty() {
                        if let Some(&pid) = clock_id_map.get(&m.1) {
                            if pid != cid
                                && clock_origin_by_cid[pid] == "sdc"
                                && !is_inferred_by_cid[pid]
                            {
                                p_list.push(pid);
                            }
                        }
                    }
                    for pcn in &m.2 {
                        if let Some(&pcid) = clock_id_map.get(pcn) {
                            if pcid != cid
                                && !p_list.contains(&pcid)
                                && clock_origin_by_cid[pcid] == "sdc"
                                && !is_inferred_by_cid[pcid]
                            {
                                p_list.push(pcid);
                            }
                        }
                    }
                    raw_parent_cids[cid] = p_list;
                }
            }
        }

        let mut parent_cids_by_cid: Vec<Vec<usize>> = vec![Vec::new(); n_clocks];
        for cid in 0..n_clocks {
            for &p_cid in &raw_parent_cids[cid] {
                if p_cid == cid || parent_cids_by_cid[cid].contains(&p_cid) {
                    continue;
                }
                let mut stack = vec![p_cid];
                let mut seen_r: FxHashSet<usize> = FxHashSet::default();
                let mut reaches = false;
                while let Some(cur) = stack.pop() {
                    if cur == cid {
                        reaches = true;
                        break;
                    }
                    if !seen_r.insert(cur) {
                        continue;
                    }
                    for &nxt in &parent_cids_by_cid[cur] {
                        if !seen_r.contains(&nxt) {
                            stack.push(nxt);
                        }
                    }
                }
                if !reaches {
                    parent_cids_by_cid[cid].push(p_cid);
                }
            }
        }

        let parent_cid_by_cid: Vec<Option<usize>> = parent_cids_by_cid
            .iter()
            .map(|ps| ps.first().copied())
            .collect();

        let mut ancestors_by_cid: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n_clocks];
        for cid in 0..n_clocks {
            let mut anc = FxHashSet::default();
            let mut stack = parent_cids_by_cid[cid].clone();
            while let Some(cur) = stack.pop() {
                if cur == cid || !anc.insert(cur) {
                    continue;
                }
                for &nxt in &parent_cids_by_cid[cur] {
                    if !anc.contains(&nxt) {
                        stack.push(nxt);
                    }
                }
            }
            ancestors_by_cid[cid] = anc;
        }

        let resolve_master_cid = |cid: usize| -> Option<usize> {
            let mut cur = parent_cid_by_cid[cid]?;
            let mut seen = FxHashSet::default();
            seen.insert(cid);
            let mut top = cur;
            while seen.insert(cur) {
                top = cur;
                match parent_cid_by_cid[cur] {
                    Some(nxt) => cur = nxt,
                    None => break,
                }
            }
            Some(top)
        };

        let is_scan_cid = |cid: usize| -> bool {
            let mut cur = Some(cid);
            let mut seen = FxHashSet::default();
            while let Some(c) = cur {
                if !seen.insert(c) {
                    break;
                }
                let leaf = clock_names[c]
                    .rsplit('/')
                    .next()
                    .unwrap_or(clock_names[c].as_str());
                if is_scan_clock_leaf(leaf) {
                    return true;
                }
                cur = parent_cid_by_cid[c];
            }
            false
        };

        let scan_cid_flags: Vec<bool> = (0..n_clocks).map(is_scan_cid).collect();

        // 2b-ter. Multi-clock CtsClockSet allocator
        struct ClockSetPool<'a> {
            clock_sets: Vec<CtsClockSetOut>,
            id_by_key: FxHashMap<(Vec<usize>, Vec<i32>), usize>,
            members: FxHashMap<usize, Vec<usize>>,
            primary: FxHashMap<usize, usize>,
            depth_offs: FxHashMap<usize, FxHashMap<usize, i32>>,
            next_id: usize,
            ancestors_by_cid: &'a [FxHashSet<usize>],
            is_inferred_by_cid: &'a [bool],
            scan_cid_flags: &'a [bool],
        }

        impl<'a> ClockSetPool<'a> {
            fn effective_owner_cids(&self, raw_cids: &FxHashSet<usize>) -> Vec<usize> {
                if raw_cids.len() <= 1 {
                    return raw_cids.iter().copied().collect();
                }
                let mut pruned: Vec<usize> = raw_cids
                    .iter()
                    .copied()
                    .filter(|&c| {
                        !raw_cids
                            .iter()
                            .any(|&other| other != c && self.ancestors_by_cid[other].contains(&c))
                    })
                    .collect();
                if pruned.is_empty() {
                    pruned = raw_cids.iter().copied().collect();
                }
                pruned.sort_unstable_by_key(|&c| {
                    (
                        u8::from(self.is_inferred_by_cid[c]),
                        u8::from(self.scan_cid_flags[c]),
                        c,
                    )
                });
                pruned
            }

            fn assign(
                &mut self,
                raw_cids: &FxHashSet<usize>,
                depths_by_cid: &FxHashMap<usize, i32>,
            ) -> usize {
                let eff = self.effective_owner_cids(raw_cids);
                if eff.len() == 1 {
                    return eff[0];
                }
                let primary_cid = eff[0];
                let mut offsets: Vec<i32> = Vec::new();
                if !depths_by_cid.is_empty() {
                    let p_dep = depths_by_cid.get(&primary_cid).copied().unwrap_or(0);
                    let cand: Vec<i32> = eff
                        .iter()
                        .map(|c| {
                            (depths_by_cid.get(c).copied().unwrap_or(p_dep) - p_dep)
                                .clamp(-255, 255)
                        })
                        .collect();
                    if cand.iter().any(|&o| o != 0) {
                        offsets = cand;
                    }
                }
                let key = (eff.clone(), offsets.clone());
                if let Some(&ex) = self.id_by_key.get(&key) {
                    return ex;
                }
                if self.clock_sets.len() >= 2048 || self.next_id > 65_534 {
                    if let Some(&fb) = self.id_by_key.get(&(eff.clone(), Vec::new())) {
                        return fb;
                    }
                    return eff[0];
                }
                let sid = self.next_id;
                self.next_id += 1;
                self.clock_sets
                    .push((sid, eff.clone(), primary_cid, offsets.clone()));
                self.id_by_key.insert(key, sid);
                self.members.insert(sid, eff.clone());
                self.primary.insert(sid, primary_cid);
                if !offsets.is_empty() {
                    let mut om = FxHashMap::default();
                    for (&c, &o) in eff.iter().zip(offsets.iter()) {
                        om.insert(c, o);
                    }
                    self.depth_offs.insert(sid, om);
                }
                sid
            }
        }

        let mut cs_pool = ClockSetPool {
            clock_sets: Vec::new(),
            id_by_key: FxHashMap::default(),
            members: FxHashMap::default(),
            primary: FxHashMap::default(),
            depth_offs: FxHashMap::default(),
            next_id: n_clocks,
            ancestors_by_cid: &ancestors_by_cid,
            is_inferred_by_cid: &is_inferred_by_cid,
            scan_cid_flags: &scan_cid_flags,
        };

        // 2b-bis. Hard Macro 32x32 spatial hash & name lookup
        let mut macro_by_exact: FxHashMap<String, usize> = FxHashMap::default();
        let mut macro_by_norm: FxHashMap<String, usize> = FxHashMap::default();
        let mut macro_short_counts: FxHashMap<String, usize> = FxHashMap::default();
        let mut macro_by_short: FxHashMap<String, usize> = FxHashMap::default();
        let mut sram_inst_set: FxHashSet<String> = FxHashSet::default();
        let mut hard_macro_idxs: Vec<usize> = Vec::new();
        let mut hm_min_x = f64::INFINITY;
        let mut hm_min_y = f64::INFINITY;
        let mut hm_max_x = f64::NEG_INFINITY;
        let mut hm_max_y = f64::NEG_INFINITY;

        for (mi, m) in scene_macros_in.iter().enumerate() {
            macro_by_exact.insert(m.0.clone(), mi);
            let nk = norm_inst_key(&m.0);
            macro_by_norm.insert(nk.clone(), mi);
            let short = nk.rsplit('/').next().unwrap_or(nk.as_str()).to_string();
            *macro_short_counts.entry(short.clone()).or_insert(0) += 1;
            macro_by_short.insert(short, mi);
            if m.1 == "sram" {
                sram_inst_set.insert(m.0.clone());
            }
            if m.1 != "subblock" {
                hard_macro_idxs.push(mi);
                hm_min_x = hm_min_x.min(m.2);
                hm_min_y = hm_min_y.min(m.3);
                hm_max_x = hm_max_x.max(m.4);
                hm_max_y = hm_max_y.max(m.5);
            }
        }

        const HM_GRID: i32 = 32;
        let hm_span_x = if !hard_macro_idxs.is_empty() {
            (hm_max_x - hm_min_x).max(1.0)
        } else {
            1.0
        };
        let hm_span_y = if !hard_macro_idxs.is_empty() {
            (hm_max_y - hm_min_y).max(1.0)
        } else {
            1.0
        };
        let mut hm_buckets: FxHashMap<(i32, i32), Vec<usize>> = FxHashMap::default();
        for &mi in &hard_macro_idxs {
            let m = &scene_macros_in[mi];
            let pad = 2.0;
            let bx0 = ((((m.2 - pad) - hm_min_x) / hm_span_x * HM_GRID as f64) as i32)
                .clamp(0, HM_GRID - 1);
            let bx1 = ((((m.4 + pad) - hm_min_x) / hm_span_x * HM_GRID as f64) as i32)
                .clamp(0, HM_GRID - 1);
            let by0 = ((((m.3 - pad) - hm_min_y) / hm_span_y * HM_GRID as f64) as i32)
                .clamp(0, HM_GRID - 1);
            let by1 = ((((m.5 + pad) - hm_min_y) / hm_span_y * HM_GRID as f64) as i32)
                .clamp(0, HM_GRID - 1);
            for bx in bx0..=bx1 {
                for by in by0..=by1 {
                    hm_buckets.entry((bx, by)).or_default().push(mi);
                }
            }
        }

        let match_macro_by_name = |raw_name: &str, allow_short: bool| -> (Option<usize>, String) {
            let s = raw_name.trim();
            if s.is_empty() || s == "-" || s == "NA" {
                return (None, String::new());
            }
            if let Some(&mi) = macro_by_exact.get(s) {
                return (Some(mi), String::new());
            }
            let norm = norm_inst_key(s);
            if let Some(&mi) = macro_by_norm.get(&norm) {
                return (Some(mi), String::new());
            }
            if let Some(sl) = norm.rfind('/') {
                let parent_p = &norm[..sl];
                let tail_p = &norm[sl + 1..];
                if let Some(&mi) = macro_by_norm.get(parent_p) {
                    if allow_short || scene_macros_in[mi].1 != "subblock" {
                        return (Some(mi), tail_p.to_string());
                    }
                }
            }
            if allow_short {
                let short = norm.rsplit('/').next().unwrap_or(norm.as_str());
                if macro_short_counts.get(short).copied() == Some(1) {
                    return (Some(macro_by_short[short]), String::new());
                }
                if let Some(sl) = norm.rfind('/') {
                    let p_short = norm[..sl].rsplit('/').next().unwrap_or(&norm[..sl]);
                    if macro_short_counts.get(p_short).copied() == Some(1) {
                        return (Some(macro_by_short[p_short]), norm[sl + 1..].to_string());
                    }
                }
            }
            (None, String::new())
        };

        let match_hard_macro_by_coord = |px: f64, py: f64, margin: f64| -> Option<&str> {
            if hard_macro_idxs.is_empty() {
                return None;
            }
            if px < hm_min_x - margin
                || px > hm_max_x + margin
                || py < hm_min_y - margin
                || py > hm_max_y + margin
            {
                return None;
            }
            let bx = (((px - hm_min_x) / hm_span_x * HM_GRID as f64) as i32).clamp(0, HM_GRID - 1);
            let by = (((py - hm_min_y) / hm_span_y * HM_GRID as f64) as i32).clamp(0, HM_GRID - 1);
            let cands = hm_buckets.get(&(bx, by))?;
            let mut best_inst: Option<&str> = None;
            let mut best_dist = f64::INFINITY;
            for &mi in cands {
                let m = &scene_macros_in[mi];
                let (gx0, gy0, gx1, gy1) = (m.2, m.3, m.4, m.5);
                if margin <= 0.0 {
                    let eps = 0.05f64.min((gx1 - gx0) * 0.01).min((gy1 - gy0) * 0.01);
                    if px <= gx0 + eps || px >= gx1 - eps || py <= gy0 + eps || py >= gy1 - eps {
                        continue;
                    }
                    if let Some(ref wp) = m.6 {
                        if !point_in_polygon(px, py, wp, false, 0.01) {
                            continue;
                        }
                    }
                    return Some(m.0.as_str());
                }
                if px < gx0 - margin || px > gx1 + margin || py < gy0 - margin || py > gy1 + margin
                {
                    continue;
                }
                let dx = if gx0 <= px && px <= gx1 {
                    0.0
                } else {
                    (px - gx0).abs().min((px - gx1).abs())
                };
                let dy = if gy0 <= py && py <= gy1 {
                    0.0
                } else {
                    (py - gy0).abs().min((py - gy1).abs())
                };
                if dx == 0.0 && dy == 0.0 {
                    if let Some(ref wp) = m.6 {
                        if point_in_polygon(px, py, wp, true, 0.01) {
                            return Some(m.0.as_str());
                        }
                    }
                }
                let dist = dx * dx + dy * dy;
                if dist <= margin * margin && dist < best_dist {
                    best_dist = dist;
                    best_inst = Some(m.0.as_str());
                }
            }
            best_inst
        };

        // 2c-nodes. Merge physical clock-tree cells across MUX input clocks
        #[derive(Hash, PartialEq, Eq, Clone)]
        enum NodeMergeKey {
            ById(i64),
            Root(String, String, u8, u16, u16),
            Inst(String),
        }

        let mut node_groups_order: Vec<NodeMergeKey> = Vec::new();
        let mut node_groups: FxHashMap<NodeMergeKey, Vec<(usize, usize)>> = FxHashMap::default();
        for (ni, nd) in raw_nodes.iter().enumerate() {
            let cid = get_clock_id(&nd.2);
            let inst_k = nd.13.trim();
            let nkey = if inst_k.is_empty() {
                NodeMergeKey::ById(nd.0)
            } else if nd.1 < 0 {
                let rpin_k = clock_roots_map
                    .get(&nd.2)
                    .map(|r| r.0.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                NodeMergeKey::Root(
                    inst_k.to_string(),
                    rpin_k,
                    u8::from(is_gen_by_cid[cid]),
                    quantize_coord_u16(nd.3, x0_die, x1_die),
                    quantize_coord_u16(nd.4, y0_die, y1_die),
                )
            } else {
                NodeMergeKey::Inst(inst_k.to_string())
            };
            if let Some(grp) = node_groups.get_mut(&nkey) {
                grp.push((cid, ni));
            } else {
                node_groups.insert(nkey.clone(), vec![(cid, ni)]);
                node_groups_order.push(nkey);
            }
        }

        struct MergedNode {
            assigned_cid: usize,
            node_id: i64,
            parent_id: i64,
            x: f64,
            y: f64,
            depth: i32,
            role: String,
            skew_group: String,
            arrival_ps: Option<f64>,
            slew_ps: Option<f64>,
            fanout: i64,
            bound: String,
            expected_bound: String,
            inst_hint: String,
            reconvergent: bool,
            slew_violation: bool,
        }

        let mut node_id_remap: FxHashMap<i64, i64> = FxHashMap::default();
        let mut merged_nodes: Vec<MergedNode> = Vec::with_capacity(node_groups_order.len());

        for nkey in node_groups_order {
            let grp = &node_groups[&nkey];
            if grp.len() == 1 {
                let (cid, ni) = grp[0];
                let nd = &raw_nodes[ni];
                node_id_remap.insert(nd.0, nd.0);
                merged_nodes.push(MergedNode {
                    assigned_cid: cid,
                    node_id: nd.0,
                    parent_id: nd.1,
                    x: nd.3,
                    y: nd.4,
                    depth: nd.5.clamp(0, 255) as i32,
                    role: nd.6.clone(),
                    skew_group: nd.7.clone(),
                    arrival_ps: nd.8,
                    slew_ps: nd.9,
                    fanout: nd.10,
                    bound: nd.11.clone(),
                    expected_bound: nd.12.clone(),
                    inst_hint: nd.13.clone(),
                    reconvergent: nd.14,
                    slew_violation: nd.15,
                });
                continue;
            }
            let mut owners: FxHashSet<usize> = FxHashSet::default();
            let mut depths_by_cid: FxHashMap<usize, i32> = FxHashMap::default();
            for &(c, ni) in grp {
                owners.insert(c);
                let d = raw_nodes[ni].5.clamp(0, 255) as i32;
                depths_by_cid
                    .entry(c)
                    .and_modify(|cur| {
                        if d < *cur {
                            *cur = d;
                        }
                    })
                    .or_insert(d);
            }
            let assigned_cid = cs_pool.assign(&owners, &depths_by_cid);
            let primary_cid = cs_pool
                .primary
                .get(&assigned_cid)
                .copied()
                .unwrap_or(assigned_cid);
            let rep_ni = grp
                .iter()
                .find(|&&(c, _)| c == primary_cid)
                .map(|&(_, ni)| ni)
                .unwrap_or(grp[0].1);
            let rep = &raw_nodes[rep_ni];
            let base_nd_depth = depths_by_cid
                .get(&primary_cid)
                .copied()
                .unwrap_or(rep.5.clamp(0, 255) as i32);
            let canon_nid = rep.0;
            let mut arr_best = rep.8;
            let mut slew_best = rep.9;
            let mut fanout_best = rep.10;
            let mut reconv = rep.14;
            let mut slew_v = rep.15;
            let mut sg_best = rep.7.clone();
            let mut bnd_best = rep.11.clone();
            let mut exp_bnd_best = rep.12.clone();
            for &(_c, ni) in grp {
                let nd = &raw_nodes[ni];
                node_id_remap.insert(nd.0, canon_nid);
                if let Some(a) = nd.8 {
                    if arr_best.map(|b| a > b).unwrap_or(true) {
                        arr_best = Some(a);
                    }
                }
                if let Some(sl) = nd.9 {
                    if slew_best.map(|b| sl > b).unwrap_or(true) {
                        slew_best = Some(sl);
                    }
                }
                if nd.10 > fanout_best {
                    fanout_best = nd.10;
                }
                reconv |= nd.14;
                slew_v |= nd.15;
                if sg_best.is_empty() && !nd.7.is_empty() {
                    sg_best = nd.7.clone();
                }
                if bnd_best.is_empty() && !nd.11.is_empty() {
                    bnd_best = nd.11.clone();
                }
                if exp_bnd_best.is_empty() && !nd.12.is_empty() {
                    exp_bnd_best = nd.12.clone();
                }
            }
            merged_nodes.push(MergedNode {
                assigned_cid,
                node_id: canon_nid,
                parent_id: rep.1,
                x: rep.3,
                y: rep.4,
                depth: base_nd_depth,
                role: rep.6.clone(),
                skew_group: sg_best,
                arrival_ps: arr_best,
                slew_ps: slew_best,
                fanout: fanout_best,
                bound: bnd_best,
                expected_bound: exp_bnd_best,
                inst_hint: rep.13.clone(),
                reconvergent: reconv,
                slew_violation: slew_v,
            });
        }

        for nd in &mut merged_nodes {
            if nd.parent_id >= 0 {
                let mp = node_id_remap
                    .get(&nd.parent_id)
                    .copied()
                    .unwrap_or(nd.parent_id);
                nd.parent_id = if mp == nd.node_id { -1 } else { mp };
            } else {
                nd.parent_id = -1;
            }
        }

        // 2c-sinks. Normalize & deduplicate physical sinks across clocks
        #[derive(Clone)]
        struct NormSink {
            parent_node_id: i64,
            x: f64,
            y: f64,
            depth: i32,
            skew_group: String,
            arrival_ps: Option<f64>,
            skew_ps: Option<f64>,
            slew_ps: Option<f64>,
            is_macro: bool,
            is_latch: bool,
            macro_inst: String,
            pin_name: String,
            bound: String,
            expected_bound: String,
            inst_hint: String,
            out_of_bound: bool,
            slew_violation: bool,
        }

        fn merge_dup_sink(prev: &mut NormSink, cand: &NormSink) {
            if let Some(a) = cand.arrival_ps {
                if prev.arrival_ps.map(|p| a > p).unwrap_or(true) {
                    prev.arrival_ps = Some(a);
                }
            }
            if let Some(sk) = cand.skew_ps {
                if prev.skew_ps.map(|p| sk.abs() > p.abs()).unwrap_or(true) {
                    prev.skew_ps = Some(sk);
                }
            }
            if let Some(sl) = cand.slew_ps {
                if prev.slew_ps.map(|p| sl > p).unwrap_or(true) {
                    prev.slew_ps = Some(sl);
                }
            }
            if prev.parent_node_id < 0 {
                prev.parent_node_id = cand.parent_node_id;
            }
            if cand.depth > prev.depth {
                prev.depth = cand.depth;
            }
            if prev.skew_group.is_empty() && !cand.skew_group.is_empty() {
                prev.skew_group = cand.skew_group.clone();
            }
            prev.is_macro |= cand.is_macro;
            prev.is_latch |= cand.is_latch;
            if prev.macro_inst.is_empty() && !cand.macro_inst.is_empty() {
                prev.macro_inst = cand.macro_inst.clone();
            }
            if prev.pin_name.is_empty() || prev.pin_name == "CLK" {
                if !cand.pin_name.is_empty() {
                    prev.pin_name = cand.pin_name.clone();
                } else if prev.pin_name.is_empty() {
                    prev.pin_name = "CLK".to_string();
                }
            }
            if prev.bound.is_empty() && !cand.bound.is_empty() {
                prev.bound = cand.bound.clone();
            }
            if prev.expected_bound.is_empty() && !cand.expected_bound.is_empty() {
                prev.expected_bound = cand.expected_bound.clone();
            }
            if prev.inst_hint.is_empty() && !cand.inst_hint.is_empty() {
                prev.inst_hint = cand.inst_hint.clone();
            }
            prev.out_of_bound |= cand.out_of_bound;
            prev.slew_violation |= cand.slew_violation;
        }

        #[derive(Hash, PartialEq, Eq, Clone)]
        enum SinkPhysKey {
            Macro(String, String),
            Inst(String, String),
            Xy(u16, u16, u8, u8, String),
        }

        let mut phys_sink_order: Vec<SinkPhysKey> = Vec::with_capacity(raw_sinks.len());
        let mut phys_sink_by_key: FxHashMap<SinkPhysKey, (u16, u16, FxHashMap<usize, NormSink>)> =
            FxHashMap::default();

        for raw_sk in &raw_sinks {
            let mut matched_mi: Option<usize> = None;
            let mut extracted_pin = String::new();
            for cand in [raw_sk.11.as_str(), raw_sk.15.as_str()] {
                if !cand.is_empty() {
                    let (mi, ep) = match_macro_by_name(cand, raw_sk.9);
                    if mi.is_some() {
                        matched_mi = mi;
                        extracted_pin = ep;
                        break;
                    }
                }
            }
            let mut resolved_is_macro = raw_sk.9;
            let mut resolved_macro_inst = raw_sk.11.clone();
            let mut resolved_pin = raw_sk.12.clone();
            if let Some(mi) = matched_mi {
                resolved_is_macro = true;
                resolved_macro_inst = scene_macros_in[mi].0.clone();
                if !extracted_pin.is_empty()
                    && (resolved_pin.is_empty() || resolved_pin.eq_ignore_ascii_case("CLK"))
                {
                    resolved_pin = extracted_pin;
                }
            } else if resolved_is_macro {
                if resolved_macro_inst.is_empty()
                    || !macro_by_exact.contains_key(&resolved_macro_inst)
                {
                    if let Some(by_xy) = match_hard_macro_by_coord(raw_sk.2, raw_sk.3, 2.0) {
                        resolved_macro_inst = by_xy.to_string();
                    }
                }
            } else if let Some(by_xy) = match_hard_macro_by_coord(raw_sk.2, raw_sk.3, 0.0) {
                resolved_is_macro = true;
                resolved_macro_inst = by_xy.to_string();
            }

            let sk = NormSink {
                parent_node_id: raw_sk.0,
                x: raw_sk.2,
                y: raw_sk.3,
                depth: raw_sk.4.clamp(0, 255) as i32,
                skew_group: raw_sk.5.clone(),
                arrival_ps: raw_sk.6,
                skew_ps: raw_sk.7,
                slew_ps: raw_sk.8,
                is_macro: resolved_is_macro,
                is_latch: if resolved_is_macro { false } else { raw_sk.10 },
                macro_inst: if resolved_is_macro {
                    resolved_macro_inst
                } else {
                    String::new()
                },
                pin_name: if resolved_pin.is_empty() {
                    "CLK".to_string()
                } else {
                    resolved_pin
                },
                bound: raw_sk.13.clone(),
                expected_bound: raw_sk.14.clone(),
                inst_hint: raw_sk.15.clone(),
                out_of_bound: raw_sk.16,
                slew_violation: raw_sk.17,
            };

            let cid = get_clock_id(&raw_sk.1);
            let qx = quantize_coord_u16(sk.x, x0_die, x1_die);
            let qy = quantize_coord_u16(sk.y, y0_die, y1_die);
            let pin_up = {
                let p = sk.pin_name.trim().to_ascii_uppercase();
                if p.is_empty() { "CLK".to_string() } else { p }
            };
            let pkey = if sk.is_macro && !sk.macro_inst.trim().is_empty() {
                SinkPhysKey::Macro(sk.macro_inst.trim().to_string(), pin_up)
            } else if !sk.inst_hint.trim().is_empty() {
                SinkPhysKey::Inst(sk.inst_hint.trim().to_string(), pin_up)
            } else {
                SinkPhysKey::Xy(qx, qy, u8::from(sk.is_macro), u8::from(sk.is_latch), pin_up)
            };

            if let Some(entry) = phys_sink_by_key.get_mut(&pkey) {
                if let Some(prev) = entry.2.get_mut(&cid) {
                    merge_dup_sink(prev, &sk);
                } else {
                    entry.2.insert(cid, sk);
                }
            } else {
                let mut m = FxHashMap::default();
                m.insert(cid, sk);
                phys_sink_by_key.insert(pkey.clone(), (qx, qy, m));
                phys_sink_order.push(pkey);
            }
        }

        struct DedupSink {
            assigned_cid: usize,
            pid: usize,
            qx: u16,
            qy: u16,
            mapped_pnid: i64,
            sk: NormSink,
        }

        let mut deduped_sinks: Vec<DedupSink> = Vec::with_capacity(phys_sink_order.len());
        for (pid, pkey) in phys_sink_order.into_iter().enumerate() {
            let (qx, qy, mut by_clk) = phys_sink_by_key.remove(&pkey).unwrap();
            let owners: FxHashSet<usize> = by_clk.keys().copied().collect();
            let eff = cs_pool.effective_owner_cids(&owners);
            let mut sink_depths_by_cid: FxHashMap<usize, i32> = FxHashMap::default();
            for &c in &eff {
                sink_depths_by_cid.insert(c, by_clk[&c].depth.clamp(0, 255));
            }
            let assigned_cid = cs_pool.assign(&owners, &sink_depths_by_cid);
            let primary_cid = eff[0];
            let mut merged_sk = by_clk.remove(&primary_cid).unwrap();
            let base_sk_depth = sink_depths_by_cid[&primary_cid];
            for &other_cid in &eff[1..] {
                if let Some(other_sk) = by_clk.remove(&other_cid) {
                    merge_dup_sink(&mut merged_sk, &other_sk);
                }
            }
            merged_sk.depth = base_sk_depth;
            let mapped_pnid = if merged_sk.parent_node_id >= 0 {
                node_id_remap
                    .get(&merged_sk.parent_node_id)
                    .copied()
                    .unwrap_or(merged_sk.parent_node_id)
            } else {
                -1
            };
            deduped_sinks.push(DedupSink {
                assigned_cid,
                pid,
                qx,
                qy,
                mapped_pnid,
                sk: merged_sk,
            });
        }

        // 3. Per-clock latency medians & subtree sink counts
        let mut clk_arrivals: Vec<Vec<f64>> = vec![Vec::new(); n_clocks];
        for ds in &deduped_sinks {
            if let Some(a) = ds.sk.arrival_ps {
                if let Some(mems) = cs_pool.members.get(&ds.assigned_cid) {
                    for &mc in mems {
                        clk_arrivals[mc].push(a);
                    }
                } else {
                    clk_arrivals[ds.assigned_cid].push(a);
                }
            }
        }
        let mut clk_median: Vec<Option<f64>> = vec![None; n_clocks];
        let mut clk_gskew: Vec<Option<f64>> = vec![None; n_clocks];
        let mut clk_min_arr: Vec<Option<f64>> = vec![None; n_clocks];
        let mut clk_max_arr: Vec<Option<f64>> = vec![None; n_clocks];
        for cid in 0..n_clocks {
            if !clk_arrivals[cid].is_empty() {
                let mut tmp = clk_arrivals[cid].clone();
                let med = median_f64(&mut tmp);
                let lo = tmp[0];
                let hi = *tmp.last().unwrap();
                clk_median[cid] = Some(med);
                clk_gskew[cid] = Some(hi - lo);
                clk_min_arr[cid] = Some(lo);
                clk_max_arr[cid] = Some(hi);
            }
        }

        let mut children_map: FxHashMap<i64, Vec<i64>> = FxHashMap::default();
        for nd in &merged_nodes {
            if nd.parent_id >= 0 {
                children_map.entry(nd.parent_id).or_default().push(nd.node_id);
            }
        }
        let mut direct_sinks: FxHashMap<i64, u32> = FxHashMap::default();
        for ds in &deduped_sinks {
            if ds.mapped_pnid >= 0 {
                *direct_sinks.entry(ds.mapped_pnid).or_insert(0) += 1;
            }
        }
        let mut subtree_cache: FxHashMap<i64, u32> = FxHashMap::default();
        for nd in &merged_nodes {
            if subtree_cache.contains_key(&nd.node_id) {
                continue;
            }
            let mut visiting: FxHashSet<i64> = FxHashSet::default();
            let mut stack: Vec<(i64, usize, u32)> = vec![(
                nd.node_id,
                0,
                direct_sinks.get(&nd.node_id).copied().unwrap_or(0),
            )];
            visiting.insert(nd.node_id);
            while let Some((cur, ci, acc)) = stack.last_mut() {
                let cur_id = *cur;
                let chs = children_map
                    .get(&cur_id)
                    .map(|v| v.as_slice())
                    .unwrap_or(&[]);
                if *ci < chs.len() {
                    let ch = chs[*ci];
                    *ci += 1;
                    if let Some(&cached) = subtree_cache.get(&ch) {
                        *acc = acc.saturating_add(cached);
                    } else if visiting.insert(ch) {
                        let base = direct_sinks.get(&ch).copied().unwrap_or(0);
                        stack.push((ch, 0, base));
                    }
                } else {
                    let (_, _, tot) = stack.pop().unwrap();
                    visiting.remove(&cur_id);
                    subtree_cache.insert(cur_id, tot);
                    if let Some(parent) = stack.last_mut() {
                        parent.2 = parent.2.saturating_add(tot);
                    }
                }
            }
        }

        // 4. Quantize & pack nodes, sinks, routes + per-clock & per-bound aggregates
        let n_bounds = bounds_in.len();
        let mut bound_seen_pids: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n_bounds];
        let mut bound_seen_viol_pids: Vec<FxHashSet<usize>> = vec![FxHashSet::default(); n_bounds];
        let mut bound_seen_cells: Vec<FxHashSet<(u8, String)>> = vec![FxHashSet::default(); n_bounds];

        let mut clk_cell_cnt = vec![0usize; n_clocks];
        let mut clk_sink_cnt = vec![0usize; n_clocks];
        let mut clk_macro_cnt = vec![0usize; n_clocks];
        let mut clk_route_cnt = vec![0usize; n_clocks];
        let mut clk_trunk_cnt = vec![0usize; n_clocks];
        let mut clk_oob_cnt = vec![0usize; n_clocks];
        let mut clk_depths: Vec<Vec<usize>> = vec![Vec::new(); n_clocks];
        let mut clk_skews: Vec<Vec<f64>> = vec![Vec::new(); n_clocks];
        let mut clk_slews: Vec<Vec<f64>> = vec![Vec::new(); n_clocks];
        let mut clk_sgs: Vec<BTreeSet<String>> = vec![BTreeSet::new(); n_clocks];
        let mut clk_root_xy: Vec<(String, f64, f64)> =
            vec![(String::new(), x0_die, y0_die); n_clocks];
        for (cn, (rp, rx, ry)) in &clock_roots_map {
            if let Some(&cid) = clock_id_map.get(cn) {
                clk_root_xy[cid] = (rp.clone(), *rx, *ry);
            }
        }

        let mut node_rows: Vec<CtsNodeRowOut> = Vec::with_capacity(merged_nodes.len());
        for nd in &merged_nodes {
            let single_arr = [nd.assigned_cid];
            let mems: &[usize] = cs_pool
                .members
                .get(&nd.assigned_cid)
                .map(|v| v.as_slice())
                .unwrap_or(&single_arr);
            let sgid = get_sg_id(&nd.skew_group);
            if !nd.skew_group.is_empty() {
                for &mc in mems {
                    clk_sgs[mc].insert(nd.skew_group.clone());
                }
            }
            let (bid, oob) = resolve_bound(
                nd.x,
                nd.y,
                &nd.bound,
                &nd.expected_bound,
                &nd.inst_hint,
            );
            if bid != CTS_NO_BOUND {
                let ik = nd.inst_hint.trim();
                let cell_key = if !ik.is_empty() {
                    (0u8, ik.to_string())
                } else {
                    (1u8, nd.node_id.to_string())
                };
                bound_seen_cells[bid as usize].insert(cell_key);
            }
            let role_id = role_name_to_id(&nd.role);
            if role_id == CTS_ROLE_ROOT {
                for &mc in mems {
                    if clk_root_xy[mc].0.is_empty() {
                        clk_root_xy[mc] = (clock_names[mc].clone(), nd.x, nd.y);
                    }
                }
            }
            let arr_q = match nd.arrival_ps {
                Some(a) => (a * 10.0).round_ties_even() as i32,
                None => CTS_NO_TIMING_I32,
            };
            let slew_q = match nd.slew_ps {
                Some(sl) => (sl * 10.0).round_ties_even().clamp(0.0, 65535.0) as u16,
                None => 0u16,
            };
            let mut flags = 0u8;
            if nd.reconvergent {
                flags |= CTS_NODE_FLAG_RECONVERGENT;
            }
            if oob {
                flags |= CTS_NODE_FLAG_OUT_OF_BOUND;
            }
            if nd.slew_violation {
                flags |= CTS_NODE_FLAG_SLEW_VIOL;
            }
            let depth = nd.depth.clamp(0, 255) as u8;
            for &mc in mems {
                clk_cell_cnt[mc] += 1;
            }
            node_rows.push((
                nd.node_id.max(0) as u32,
                nd.parent_id as i32,
                arr_q,
                subtree_cache.get(&nd.node_id).copied().unwrap_or(0),
                nd.assigned_cid as u16,
                sgid,
                quantize_coord_u16(nd.x, x0_die, x1_die),
                quantize_coord_u16(nd.y, y0_die, y1_die),
                slew_q,
                nd.fanout.clamp(0, 65535) as u16,
                bid,
                depth,
                role_id,
                flags,
            ));
        }

        let mut sink_rows: Vec<CtsSinkRowOut> = Vec::with_capacity(deduped_sinks.len());
        let mut sink_names: Vec<String> = Vec::with_capacity(deduped_sinks.len());
        let mut macro_sinks: Vec<CtsMacroSinkOut> = Vec::new();
        let mut unique_pids: FxHashSet<usize> = FxHashSet::default();
        let mut unique_macro_pids: FxHashSet<usize> = FxHashSet::default();
        let mut unique_oob_pids: FxHashSet<usize> = FxHashSet::default();

        for ds in &deduped_sinks {
            let sk = &ds.sk;
            let single_arr = [ds.assigned_cid];
            let mems: &[usize] = cs_pool
                .members
                .get(&ds.assigned_cid)
                .map(|v| v.as_slice())
                .unwrap_or(&single_arr);
            let primary_cid = cs_pool
                .primary
                .get(&ds.assigned_cid)
                .copied()
                .unwrap_or(ds.assigned_cid);
            unique_pids.insert(ds.pid);
            let sgid = get_sg_id(&sk.skew_group);
            if !sk.skew_group.is_empty() {
                for &mc in mems {
                    clk_sgs[mc].insert(sk.skew_group.clone());
                }
            }
            let (bid, oob_calc) = resolve_bound(
                sk.x,
                sk.y,
                &sk.bound,
                &sk.expected_bound,
                &sk.inst_hint,
            );
            let oob = sk.out_of_bound || oob_calc;
            if bid != CTS_NO_BOUND {
                bound_seen_pids[bid as usize].insert(ds.pid);
                if oob {
                    bound_seen_viol_pids[bid as usize].insert(ds.pid);
                }
            }
            if oob {
                for &mc in mems {
                    clk_oob_cnt[mc] += 1;
                }
                unique_oob_pids.insert(ds.pid);
            }

            let arr_ps = sk.arrival_ps;
            let mut skew_ps = sk.skew_ps;
            if skew_ps.is_none() {
                if let (Some(a), Some(med)) = (arr_ps, clk_median[primary_cid]) {
                    skew_ps = Some(a - med);
                }
            }
            let arr_q = match arr_ps {
                Some(a) => (a * 10.0).round_ties_even() as i32,
                None => CTS_NO_TIMING_I32,
            };
            let skew_q = match skew_ps {
                Some(sp) => {
                    for &mc in mems {
                        clk_skews[mc].push(sp);
                    }
                    (sp * 10.0).round_ties_even().clamp(-32767.0, 32767.0) as i16
                }
                None => CTS_NO_SKEW_I16,
            };
            let slew_q = match sk.slew_ps {
                Some(sl) => {
                    for &mc in mems {
                        clk_slews[mc].push(sl);
                    }
                    (sl * 10.0).round_ties_even().clamp(0.0, 65535.0) as u16
                }
                None => 0u16,
            };
            let gskew = clk_gskew[primary_cid].unwrap_or(0.0);
            let is_outlier = skew_ps
                .map(|sp| sp.abs() > 12.0f64.max(gskew * 0.35))
                .unwrap_or(false);
            let mut flags = 0u8;
            if sk.is_macro {
                flags |= CTS_SINK_FLAG_MACRO_CLK;
            }
            if sk.is_latch {
                flags |= CTS_SINK_FLAG_LATCH;
            }
            if oob {
                flags |= CTS_SINK_FLAG_OUT_OF_BOUND;
            }
            if is_outlier {
                flags |= CTS_SINK_FLAG_SKEW_OUTLIER;
            }
            if sk.slew_violation {
                flags |= CTS_SINK_FLAG_SLEW_VIOL;
            }
            let depth = sk.depth.clamp(0, 255) as u8;
            let offs_opt = cs_pool.depth_offs.get(&ds.assigned_cid);
            for &mc in mems {
                clk_sink_cnt[mc] += 1;
                let eff_d = match offs_opt {
                    Some(om) => ((depth as i32) + om.get(&mc).copied().unwrap_or(0)).clamp(0, 255)
                        as usize,
                    None => depth as usize,
                };
                clk_depths[mc].push(eff_d);
            }
            sink_rows.push((
                ds.mapped_pnid as i32,
                arr_q,
                ds.assigned_cid as u16,
                sgid,
                ds.qx,
                ds.qy,
                skew_q,
                slew_q,
                bid,
                depth,
                flags,
            ));

            let mut raw_sink_inst = sk.inst_hint.trim().to_string();
            if is_placeholder_pin(&raw_sink_inst) {
                raw_sink_inst.clear();
            }
            if raw_sink_inst.is_empty() && sk.is_macro && !sk.macro_inst.is_empty() {
                raw_sink_inst = sk.macro_inst.trim().to_string();
            }
            sink_names.push(raw_sink_inst);

            if sk.is_macro && !sk.macro_inst.is_empty() {
                for &mc in mems {
                    clk_macro_cnt[mc] += 1;
                }
                unique_macro_pids.insert(ds.pid);
                macro_sinks.push((
                    sk.macro_inst.chars().take(512).collect(),
                    if sk.pin_name.is_empty() {
                        "CLK".to_string()
                    } else {
                        sk.pin_name.chars().take(128).collect()
                    },
                    ds.assigned_cid,
                    ds.mapped_pnid,
                    depth,
                    round_even(sk.x, 10_000.0),
                    round_even(sk.y, 10_000.0),
                    arr_ps.map(|v| round_even(v, 100.0)),
                    skew_ps.map(|v| round_even(v, 100.0)),
                    sk.slew_ps.map(|v| round_even(v, 100.0)),
                    bid,
                    oob,
                ));
            }
        }

        if macro_sinks.len() > 4000 {
            macro_sinks.sort_by_key(|ms| {
                (
                    u8::from(!sram_inst_set.contains(&ms.0)),
                    u8::from(!ms.11),
                )
            });
            macro_sinks.truncate(4000);
        }

        // Route deduplication & CtsClockSet fusion
        let mut route_rows: Vec<CtsRouteRowOut> = Vec::new();
        if rmode != "none" {
            type RouteKey = (u8, u16, u16, u16, u16, u8);
            let mut route_order: Vec<RouteKey> = Vec::new();
            let mut route_groups: FxHashMap<RouteKey, (FxHashMap<usize, i32>, u8)> =
                FxHashMap::default();
            for rt in &raw_routes {
                if rmode == "trunk" && !rt.8 {
                    continue;
                }
                let cid = get_clock_id(&rt.0);
                let lidx = get_layer_idx(&rt.1);
                let widx = get_width_idx(rt.7);
                let qx0 = quantize_coord_u16(rt.2, x0_die, x1_die);
                let qy0 = quantize_coord_u16(rt.3, y0_die, y1_die);
                let qx1 = quantize_coord_u16(rt.4, x0_die, x1_die);
                let qy1 = quantize_coord_u16(rt.5, y0_die, y1_die);
                let (p0x, p0y, p1x, p1y) = if (qx1, qy1) < (qx0, qy0) {
                    (qx1, qy1, qx0, qy0)
                } else {
                    (qx0, qy0, qx1, qy1)
                };
                let mut rflags = 0u8;
                if rt.8 {
                    rflags |= CTS_ROUTE_FLAG_TRUNK;
                }
                if rt.9 {
                    rflags |= CTS_ROUTE_FLAG_LEAF;
                }
                if rt.10 {
                    rflags |= CTS_ROUTE_FLAG_NDR;
                }
                if rt.11 {
                    rflags |= CTS_ROUTE_FLAG_SHIELD;
                }
                let rdep = rt.6.clamp(0, 255) as i32;
                let rkey = (lidx, p0x, p0y, p1x, p1y, widx);
                if let Some((dmap, rf)) = route_groups.get_mut(&rkey) {
                    dmap.entry(cid)
                        .and_modify(|cur| {
                            if rdep < *cur {
                                *cur = rdep;
                            }
                        })
                        .or_insert(rdep);
                    *rf |= rflags;
                } else {
                    let mut dmap = FxHashMap::default();
                    dmap.insert(cid, rdep);
                    route_groups.insert(rkey, (dmap, rflags));
                    route_order.push(rkey);
                }
            }

            route_rows.reserve(route_order.len());
            for rkey in route_order {
                let (lidx, p0x, p0y, p1x, p1y, widx) = rkey;
                let (r_depths, rflags) = route_groups.remove(&rkey).unwrap();
                let owners: FxHashSet<usize> = r_depths.keys().copied().collect();
                let assigned_cid = cs_pool.assign(&owners, &r_depths);
                let primary_cid = cs_pool
                    .primary
                    .get(&assigned_cid)
                    .copied()
                    .unwrap_or(assigned_cid);
                let rdep = r_depths
                    .get(&primary_cid)
                    .copied()
                    .unwrap_or_else(|| *r_depths.values().min().unwrap_or(&0));
                let single_arr = [assigned_cid];
                let mems: &[usize] = cs_pool
                    .members
                    .get(&assigned_cid)
                    .map(|v| v.as_slice())
                    .unwrap_or(&single_arr);
                let is_trunk = (rflags & CTS_ROUTE_FLAG_TRUNK) != 0;
                for &mc in mems {
                    clk_route_cnt[mc] += 1;
                    if is_trunk {
                        clk_trunk_cnt[mc] += 1;
                    }
                }
                route_rows.push((
                    assigned_cid as u16,
                    p0x,
                    p0y,
                    p1x,
                    p1y,
                    rdep.clamp(0, 255) as u8,
                    lidx,
                    widx,
                    rflags,
                ));
            }
        }

        // 5. Clock & bound summaries
        let mut clocks_summary: Vec<CtsClockSummaryOut> = Vec::with_capacity(n_clocks);
        for cid in 0..n_clocks {
            let (ref rpin, rx, ry) = clk_root_xy[cid];
            let arrs = &clk_arrivals[cid];
            let dlist = &clk_depths[cid];
            let max_d = dlist.iter().copied().max().unwrap_or(0);
            let min_d = dlist.iter().copied().min().unwrap_or(0);
            let mut dhist = vec![0usize; (max_d + 1).min(128)];
            for &dv in dlist {
                if dv < dhist.len() {
                    dhist[dv] += 1;
                }
            }
            let max_slew = if clk_slews[cid].is_empty() {
                None
            } else {
                clk_slews[cid]
                    .iter()
                    .copied()
                    .reduce(f64::max)
                    .map(|v| round_even(v, 100.0))
            };
            let sgs: Vec<String> = clk_sgs[cid].iter().take(128).cloned().collect();
            clocks_summary.push((
                cid,
                clock_names[cid].clone(),
                rpin.chars().take(256).collect(),
                round_even(rx, 10_000.0),
                round_even(ry, 10_000.0),
                is_gen_by_cid[cid],
                clock_origin_by_cid[cid].clone(),
                parent_cid_by_cid[cid],
                parent_cids_by_cid[cid].clone(),
                resolve_master_cid(cid),
                gen_rule_by_cid[cid].clone(),
                period_by_cid[cid],
                !arrs.is_empty(),
                clk_cell_cnt[cid],
                clk_sink_cnt[cid],
                clk_macro_cnt[cid],
                clk_route_cnt[cid],
                clk_trunk_cnt[cid],
                min_d,
                max_d,
                clk_min_arr[cid].map(|v| round_even(v, 100.0)),
                clk_median[cid].map(|v| round_even(v, 100.0)),
                clk_max_arr[cid].map(|v| round_even(v, 100.0)),
                clk_gskew[cid].map(|v| round_even(v, 100.0)),
                max_slew,
                clk_oob_cnt[cid],
                dhist,
                build_histogram_rs(arrs, 24),
                build_histogram_rs(&clk_skews[cid], 24),
                sgs,
            ));
        }

        let bounds_counts: Vec<(usize, usize, usize)> = (0..n_bounds)
            .map(|bid| {
                (
                    bound_seen_pids[bid].len(),
                    bound_seen_viol_pids[bid].len(),
                    bound_seen_cells[bid].len(),
                )
            })
            .collect();

        PackRowsOut {
            metal_layers,
            wire_widths,
            skew_groups,
            clock_names,
            clock_sets: cs_pool.clock_sets,
            clocks_summary,
            bounds_counts,
            macro_sinks,
            node_rows,
            sink_rows,
            sink_names,
            route_rows,
            unique_sink_count: unique_pids.len(),
            unique_macro_sink_count: unique_macro_pids.len(),
            unique_oob_sinks: unique_oob_pids.len(),
        }
    });

    let py_out = PyDict::new(py);
    py_out.set_item("metal_layers", built.metal_layers)?;
    py_out.set_item("wire_widths", built.wire_widths)?;
    py_out.set_item("skew_groups", built.skew_groups)?;
    py_out.set_item("clock_names", built.clock_names)?;
    py_out.set_item("clock_sets", built.clock_sets)?;
    let py_csum = PyList::empty(py);
    for c in built.clocks_summary {
        let items: [PyObject; 30] = [
            c.0.into_py_any(py)?, c.1.into_py_any(py)?, c.2.into_py_any(py)?, c.3.into_py_any(py)?,
            c.4.into_py_any(py)?, c.5.into_py_any(py)?, c.6.into_py_any(py)?, c.7.into_py_any(py)?,
            c.8.into_py_any(py)?, c.9.into_py_any(py)?, c.10.into_py_any(py)?, c.11.into_py_any(py)?,
            c.12.into_py_any(py)?, c.13.into_py_any(py)?, c.14.into_py_any(py)?, c.15.into_py_any(py)?,
            c.16.into_py_any(py)?, c.17.into_py_any(py)?, c.18.into_py_any(py)?, c.19.into_py_any(py)?,
            c.20.into_py_any(py)?, c.21.into_py_any(py)?, c.22.into_py_any(py)?, c.23.into_py_any(py)?,
            c.24.into_py_any(py)?, c.25.into_py_any(py)?, c.26.into_py_any(py)?, c.27.into_py_any(py)?,
            c.28.into_py_any(py)?, c.29.into_py_any(py)?,
        ];
        py_csum.append(PyTuple::new(py, items)?)?;
    }
    py_out.set_item("clocks_summary", py_csum)?;
    py_out.set_item("bounds_counts", built.bounds_counts)?;
    py_out.set_item("macro_sinks", built.macro_sinks)?;
    let py_nrows = PyList::empty(py);
    for r in built.node_rows {
        let items: [PyObject; 14] = [
            r.0.into_py_any(py)?, r.1.into_py_any(py)?, r.2.into_py_any(py)?, r.3.into_py_any(py)?,
            r.4.into_py_any(py)?, r.5.into_py_any(py)?, r.6.into_py_any(py)?, r.7.into_py_any(py)?,
            r.8.into_py_any(py)?, r.9.into_py_any(py)?, r.10.into_py_any(py)?, r.11.into_py_any(py)?,
            r.12.into_py_any(py)?, r.13.into_py_any(py)?,
        ];
        py_nrows.append(PyTuple::new(py, items)?)?;
    }
    py_out.set_item("node_rows", py_nrows)?;
    py_out.set_item("sink_rows", built.sink_rows)?;
    py_out.set_item("sink_names", built.sink_names)?;
    py_out.set_item("route_rows", built.route_rows)?;
    py_out.set_item("unique_sink_count", built.unique_sink_count)?;
    py_out.set_item("unique_macro_sink_count", built.unique_macro_sink_count)?;
    py_out.set_item("unique_oob_sinks", built.unique_oob_sinks)?;
    Ok(py_out.unbind())
}
