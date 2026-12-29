use memchr::memmem;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList, PyTuple};
use pyo3::IntoPyObjectExt;
use rustc_hash::FxHashSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::util::maybe_gunzip_bytes;

use super::classify::{clean_opt_token, is_placeholder_pin, parse_bool_str, parse_opt_f64};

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
