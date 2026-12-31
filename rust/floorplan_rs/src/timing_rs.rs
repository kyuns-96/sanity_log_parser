use std::fs::File;
use std::io::{BufRead, BufReader, Cursor, ErrorKind, Read};
use std::path::PathBuf;

use flate2::read::MultiGzDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyByteArray, PyBytes, PyList, PyTuple};
use rayon::prelude::*;
use rustc_hash::FxHashMap;

use crate::util::{
    build_pool, encode_front_coded_uvar, eq_ignore_ascii_case, gzip_compress_deterministic,
    maybe_gunzip_bytes, parse_f64_ascii, push_bytes_prefixed, push_svarint, push_uvarint,
    sha256_hex, should_cut_cdc_masked,
};

const DATIM1_MAGIC: &[u8; 8] = b"DATIM1\x00\x01";
const DATIM_KIND_ENDPOINTS: u8 = 1;
const DATIM_KIND_TRACES: u8 = 2;
const DATIM_KIND_BUNDLE: u8 = 3;
const DATIM_CODEC_GZIP: u8 = 1;

const TIMING_CDC_MIN_RAW: usize = 24 * 1024;
const TIMING_CDC_TARGET_RAW: usize = 96 * 1024;
const TIMING_CDC_MAX_RAW: usize = 256 * 1024;

const MAX_DATIM_UNCOMPRESSED: usize = 64 * 1024 * 1024;

/// Default streaming decompressed byte limit per STA report (8 GiB).
/// Reports are streamed line-by-line (~64 KiB read buffer per worker) without
/// materializing the decompressed text in RAM, so multi-hundred-MiB to multi-GiB
/// `full_clock_expanded` setup/hold reports parse with minimal memory overhead.
const DEFAULT_MAX_STA_REPORT_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_STA_REPORT_LINE_BYTES: usize = 4 * 1024 * 1024;
const STA_STREAM_BUF_BYTES: usize = 64 * 1024;

#[inline]
fn ps_to_i(v: f64) -> i64 {
    (v * 10.0).round_ties_even() as i64
}

#[inline]
fn ff_to_i(v: f64) -> u64 {
    (v * 10.0).round_ties_even().max(0.0) as u64
}

#[inline]
fn um_to_nm(v: f64) -> i64 {
    (v * 1000.0).round_ties_even() as i64
}

#[inline]
fn to_ps(val: f64, is_ns: bool) -> f64 {
    let v = if is_ns { val * 1000.0 } else { val };
    (v * 1000.0).round_ties_even() / 1000.0
}

#[inline]
fn parse_finite_f64_ascii(b: &[u8]) -> Option<f64> {
    parse_f64_ascii(b).filter(|v| v.is_finite())
}

#[inline]
fn is_valid_pt_pin_str(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'$' | b'/' | b'.' | b'[' | b']' | b'-' | b'\\')
        })
}

fn validate_finite_endpoints_and_traces(
    endpoints: &[EpTuple],
    traces: &[RsTrace],
) -> Result<(), String> {
    const MAX_ABS_PS: f64 = 1.0e15;
    for ep in endpoints {
        for v in [ep.7, ep.8, ep.9, ep.10, ep.11, ep.12, ep.13, ep.14] {
            if !v.is_finite() || v.abs() > MAX_ABS_PS {
                return Err("Timing endpoint contains non-finite or out-of-range numeric value.".to_string());
            }
        }
    }
    for (_, stages) in traces {
        for st in stages {
            for v in [st.cell_delay_ps, st.net_delay_ps, st.arrival_ps, st.tran_ps, st.cap_ff] {
                if !v.is_finite() || v.abs() > MAX_ABS_PS {
                    return Err("Timing trace stage contains non-finite or out-of-range numeric value.".to_string());
                }
            }
            if let Some(x) = st.x_um {
                if !x.is_finite() || x.abs() > 1.0e12 {
                    return Err("Timing trace coordinate x_um is non-finite or out of range.".to_string());
                }
            }
            if let Some(y) = st.y_um {
                if !y.is_finite() || y.abs() > 1.0e12 {
                    return Err("Timing trace coordinate y_um is non-finite or out of range.".to_string());
                }
            }
        }
    }
    Ok(())
}

fn norm_check_type(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "max" | "late" | "setup" => "setup",
        "min" | "early" | "hold" => "hold",
        "recovery" => "recovery",
        "removal" => "removal",
        "max_transition" | "max_tran" | "drv_tran" => "drv_tran",
        "max_capacitance" | "max_cap" | "drv_cap" => "drv_cap",
        "max_fanout" | "drv_fanout" => "drv_fanout",
        "min_pulse_width" | "mpw" => "mpw",
        "clock_gating" => "clock_gating",
        _ => "setup",
    }
}

fn json_escape_str(out: &mut String, s: &str) {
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

fn json_string_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_escape_str(out, s);
    }
    out.push(']');
}

fn write_uvar_col(buf: &mut Vec<u8>, vals: &[u64]) {
    let mut col = Vec::with_capacity(vals.len() * 2);
    for &v in vals {
        push_uvarint(&mut col, v);
    }
    push_bytes_prefixed(buf, &col);
}

fn write_svar_col(buf: &mut Vec<u8>, vals: &[i64], delta: bool) {
    let mut col = Vec::with_capacity(vals.len() * 2);
    let mut prev = 0i64;
    for &v in vals {
        if delta {
            push_svarint(&mut col, v.wrapping_sub(prev));
            prev = v;
        } else {
            push_svarint(&mut col, v);
        }
    }
    push_bytes_prefixed(buf, &col);
}

/// Endpoint tuple:
/// (scenario, check_type, path_group, startpoint, endpoint, launch_clock, capture_clock,
///  slack_ps, arrival_ps, required_ps, cell_delay_ps, net_delay_ps, skew_ps, uncertainty_ps, crpr_ps, logic_depth)
pub type EpTuple = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    f64,
    f64,
    f64,
    f64,
    f64,
    f64,
    f64,
    f64,
    u32,
);

/// Stage struct with 3-section clock/data support (bits 0..4 of DATIM1 stage flags).
#[derive(Clone, Debug)]
pub struct RsStage {
    pub pin: String,
    pub cell_ref: String,
    pub cell_delay_ps: f64,
    pub net_delay_ps: f64,
    pub arrival_ps: f64,
    pub tran_ps: f64,
    pub cap_ff: f64,
    pub fanout: u32,
    pub is_clock_path: bool,
    pub is_rising: bool,
    pub x_um: Option<f64>,
    pub y_um: Option<f64>,
    pub is_capture_clock: bool,
    pub is_common_point: bool,
}

/// Trace tuple: `(endpoint_index, stages)`
pub type RsTrace = (usize, Vec<RsStage>);

fn intern_str(table: &mut Vec<String>, map: &mut FxHashMap<String, u64>, val: &str) -> u64 {
    if let Some(&id) = map.get(val) {
        return id;
    }
    let id = table.len() as u64;
    table.push(val.to_string());
    map.insert(val.to_string(), id);
    id
}

fn encode_datim1_subpack(
    eps: &[&EpTuple],
    traces: &[(usize, &[RsStage])],
    compress_level: u32,
) -> Result<(Vec<u8>, usize), String> {
    let mut scenarios = Vec::new();
    let mut sc_map = FxHashMap::default();
    let mut check_types = Vec::new();
    let mut ct_map = FxHashMap::default();
    let mut path_groups = Vec::new();
    let mut pg_map = FxHashMap::default();
    let mut clocks = Vec::new();
    let mut clk_map = FxHashMap::default();
    let mut cell_refs = Vec::new();
    let mut ref_map = FxHashMap::default();

    let mut ep_to_trace_1based: FxHashMap<usize, u64> = FxHashMap::default();
    for (ti, &(ep_i, _)) in traces.iter().enumerate() {
        ep_to_trace_1based.entry(ep_i).or_insert((ti + 1) as u64);
    }

    let n_ep = eps.len();
    let mut ep_starts: Vec<&[u8]> = Vec::with_capacity(n_ep);
    let mut ep_ends: Vec<&[u8]> = Vec::with_capacity(n_ep);
    let mut ep_sc = Vec::with_capacity(n_ep);
    let mut ep_ct = Vec::with_capacity(n_ep);
    let mut ep_pg = Vec::with_capacity(n_ep);
    let mut ep_lclk = Vec::with_capacity(n_ep);
    let mut ep_cclk = Vec::with_capacity(n_ep);
    let mut ep_slack = Vec::with_capacity(n_ep);
    let mut ep_arr = Vec::with_capacity(n_ep);
    let mut ep_req = Vec::with_capacity(n_ep);
    let mut ep_cdly = Vec::with_capacity(n_ep);
    let mut ep_ndly = Vec::with_capacity(n_ep);
    let mut ep_skew = Vec::with_capacity(n_ep);
    let mut ep_unc = Vec::with_capacity(n_ep);
    let mut ep_crpr = Vec::with_capacity(n_ep);
    let mut ep_depth = Vec::with_capacity(n_ep);
    let mut ep_tidx = Vec::with_capacity(n_ep);

    for (i, ep) in eps.iter().enumerate() {
        ep_sc.push(intern_str(&mut scenarios, &mut sc_map, &ep.0));
        ep_ct.push(intern_str(&mut check_types, &mut ct_map, &ep.1));
        ep_pg.push(intern_str(&mut path_groups, &mut pg_map, &ep.2));
        ep_lclk.push(if ep.5.is_empty() { 0 } else { intern_str(&mut clocks, &mut clk_map, &ep.5) + 1 });
        ep_cclk.push(if ep.6.is_empty() { 0 } else { intern_str(&mut clocks, &mut clk_map, &ep.6) + 1 });
        ep_starts.push(ep.3.as_bytes());
        ep_ends.push(ep.4.as_bytes());
        ep_slack.push(ps_to_i(ep.7));
        ep_arr.push(ps_to_i(ep.8));
        ep_req.push(ps_to_i(ep.9));
        ep_cdly.push(ps_to_i(ep.10));
        ep_ndly.push(ps_to_i(ep.11));
        ep_skew.push(ps_to_i(ep.12));
        ep_unc.push(ps_to_i(ep.13));
        ep_crpr.push(ps_to_i(ep.14));
        ep_depth.push(ep.15 as u64);
        ep_tidx.push(ep_to_trace_1based.get(&i).copied().unwrap_or(0));
    }

    let mut tr_ep_indices = Vec::with_capacity(traces.len());
    let mut tr_counts = Vec::with_capacity(traces.len());
    let mut st_pins: Vec<&[u8]> = Vec::new();
    let mut st_refs = Vec::new();
    let mut st_flags = Vec::new();
    let mut st_cdly = Vec::new();
    let mut st_ndly = Vec::new();
    let mut st_arr = Vec::new();
    let mut st_tran = Vec::new();
    let mut st_cap = Vec::new();
    let mut st_fo = Vec::new();
    let mut st_xs = Vec::new();
    let mut st_ys = Vec::new();

    for &(ep_i, stages) in traces {
        tr_ep_indices.push(ep_i as u64);
        tr_counts.push(stages.len() as u64);
        for st in stages {
            st_pins.push(st.pin.as_bytes());
            st_refs.push(if st.cell_ref.is_empty() { 0 } else { intern_str(&mut cell_refs, &mut ref_map, &st.cell_ref) + 1 });
            let has_xy = st.x_um.is_some() && st.y_um.is_some();
            let fl = (if st.is_clock_path { 1u8 } else { 0 })
                | (if has_xy { 2u8 } else { 0 })
                | (if st.is_rising { 4u8 } else { 0 })
                | (if st.is_capture_clock { 8u8 } else { 0 })
                | (if st.is_common_point { 16u8 } else { 0 });
            st_flags.push(fl);
            st_cdly.push(ps_to_i(st.cell_delay_ps));
            st_ndly.push(ps_to_i(st.net_delay_ps));
            st_arr.push(ps_to_i(st.arrival_ps));
            st_tran.push(ps_to_i(st.tran_ps).max(0) as u64);
            st_cap.push(ff_to_i(st.cap_ff));
            st_fo.push(st.fanout as u64);
            if let (Some(x), Some(y)) = (st.x_um, st.y_um) {
                st_xs.push(um_to_nm(x));
                st_ys.push(um_to_nm(y));
            }
        }
    }

    let kind = if !eps.is_empty() && !traces.is_empty() {
        DATIM_KIND_BUNDLE
    } else if !traces.is_empty() {
        DATIM_KIND_TRACES
    } else {
        DATIM_KIND_ENDPOINTS
    };

    let mut meta = String::with_capacity(256);
    meta.push_str("{\"schema\":1,\"scenarios\":");
    json_string_array(&mut meta, &scenarios);
    meta.push_str(",\"check_types\":");
    json_string_array(&mut meta, &check_types);
    meta.push_str(",\"path_groups\":");
    json_string_array(&mut meta, &path_groups);
    meta.push_str(",\"clocks\":");
    json_string_array(&mut meta, &clocks);
    meta.push_str(",\"cell_refs\":");
    json_string_array(&mut meta, &cell_refs);
    use std::fmt::Write;
    let _ = write!(
        &mut meta,
        ",\"endpoint_count\":{},\"trace_count\":{},\"total_stages\":{},\"xy_stage_count\":{}}}",
        n_ep,
        traces.len(),
        st_pins.len(),
        st_xs.len()
    );
    let meta_b = meta.as_bytes();

    let mut body = Vec::with_capacity(meta_b.len() + n_ep * 48 + st_pins.len() * 32);
    body.extend_from_slice(&(meta_b.len() as u32).to_le_bytes());
    body.extend_from_slice(meta_b);

    if !eps.is_empty() {
        let mut fc_s = Vec::with_capacity(n_ep * 16);
        encode_front_coded_uvar(&mut fc_s, &ep_starts);
        push_bytes_prefixed(&mut body, &fc_s);
        let mut fc_e = Vec::with_capacity(n_ep * 16);
        encode_front_coded_uvar(&mut fc_e, &ep_ends);
        push_bytes_prefixed(&mut body, &fc_e);
        write_uvar_col(&mut body, &ep_sc);
        write_uvar_col(&mut body, &ep_ct);
        write_uvar_col(&mut body, &ep_pg);
        write_uvar_col(&mut body, &ep_lclk);
        write_uvar_col(&mut body, &ep_cclk);
        write_svar_col(&mut body, &ep_slack, true);
        write_svar_col(&mut body, &ep_arr, false);
        write_svar_col(&mut body, &ep_req, false);
        write_svar_col(&mut body, &ep_cdly, false);
        write_svar_col(&mut body, &ep_ndly, false);
        write_svar_col(&mut body, &ep_skew, false);
        write_svar_col(&mut body, &ep_unc, false);
        write_svar_col(&mut body, &ep_crpr, false);
        write_uvar_col(&mut body, &ep_depth);
        write_uvar_col(&mut body, &ep_tidx);
    }

    if !traces.is_empty() {
        write_uvar_col(&mut body, &tr_ep_indices);
        write_uvar_col(&mut body, &tr_counts);
        let mut fc_p = Vec::with_capacity(st_pins.len() * 16);
        encode_front_coded_uvar(&mut fc_p, &st_pins);
        push_bytes_prefixed(&mut body, &fc_p);
        write_uvar_col(&mut body, &st_refs);
        push_bytes_prefixed(&mut body, &st_flags);
        write_svar_col(&mut body, &st_cdly, false);
        write_svar_col(&mut body, &st_ndly, false);
        write_svar_col(&mut body, &st_arr, false);
        write_uvar_col(&mut body, &st_tran);
        write_uvar_col(&mut body, &st_cap);
        write_uvar_col(&mut body, &st_fo);
        if !st_xs.is_empty() {
            write_svar_col(&mut body, &st_xs, true);
            write_svar_col(&mut body, &st_ys, true);
        }
    }

    let raw_len = body.len();
    if raw_len > MAX_DATIM_UNCOMPRESSED {
        return Err("Uncompressed DATIM1 pack exceeds 64 MiB limit.".to_string());
    }
    let gz = gzip_compress_deterministic(&body, compress_level)?;
    let mut framed = Vec::with_capacity(16 + gz.len());
    framed.extend_from_slice(DATIM1_MAGIC);
    framed.push(kind);
    framed.push(DATIM_CODEC_GZIP);
    framed.extend_from_slice(&0u16.to_le_bytes());
    framed.extend_from_slice(&(raw_len as u32).to_le_bytes());
    framed.extend_from_slice(&gz);
    Ok((framed, raw_len))
}

fn extract_endpoints_py(obj: &Bound<'_, PyList>) -> PyResult<Vec<EpTuple>> {
    let mut out = Vec::with_capacity(obj.len());
    for item in obj.iter() {
        out.push((
            item.get_item(0)?.extract::<String>()?,
            item.get_item(1)?.extract::<String>()?,
            item.get_item(2)?.extract::<String>()?,
            item.get_item(3)?.extract::<String>()?,
            item.get_item(4)?.extract::<String>()?,
            item.get_item(5)?.extract::<String>()?,
            item.get_item(6)?.extract::<String>()?,
            item.get_item(7)?.extract::<f64>()?,
            item.get_item(8)?.extract::<f64>()?,
            item.get_item(9)?.extract::<f64>()?,
            item.get_item(10)?.extract::<f64>()?,
            item.get_item(11)?.extract::<f64>()?,
            item.get_item(12)?.extract::<f64>()?,
            item.get_item(13)?.extract::<f64>()?,
            item.get_item(14)?.extract::<f64>()?,
            item.get_item(15)?.extract::<u32>()?,
        ));
    }
    Ok(out)
}

fn ep_to_py_tuple<'py>(py: Python<'py>, e: EpTuple) -> PyResult<Bound<'py, PyTuple>> {
    let items: [PyObject; 16] = [
        e.0.into_pyobject(py)?.into_any().unbind(),
        e.1.into_pyobject(py)?.into_any().unbind(),
        e.2.into_pyobject(py)?.into_any().unbind(),
        e.3.into_pyobject(py)?.into_any().unbind(),
        e.4.into_pyobject(py)?.into_any().unbind(),
        e.5.into_pyobject(py)?.into_any().unbind(),
        e.6.into_pyobject(py)?.into_any().unbind(),
        e.7.into_pyobject(py)?.into_any().unbind(),
        e.8.into_pyobject(py)?.into_any().unbind(),
        e.9.into_pyobject(py)?.into_any().unbind(),
        e.10.into_pyobject(py)?.into_any().unbind(),
        e.11.into_pyobject(py)?.into_any().unbind(),
        e.12.into_pyobject(py)?.into_any().unbind(),
        e.13.into_pyobject(py)?.into_any().unbind(),
        e.14.into_pyobject(py)?.into_any().unbind(),
        e.15.into_pyobject(py)?.into_any().unbind(),
    ];
    PyTuple::new(py, items)
}

fn extract_traces_py(obj: &Bound<'_, PyList>) -> PyResult<Vec<RsTrace>> {
    let mut out = Vec::with_capacity(obj.len());
    for item in obj.iter() {
        let ep_idx = item.get_item(0)?.extract::<usize>()?;
        let st_seq = item.get_item(1)?;
        let st_len = st_seq.len()?;
        let mut stages = Vec::with_capacity(st_len);
        for i in 0..st_len {
            let s = st_seq.get_item(i)?;
            let slen = s.len()?;
            stages.push(RsStage {
                pin: s.get_item(0)?.extract::<String>()?,
                cell_ref: s.get_item(1)?.extract::<String>()?,
                cell_delay_ps: s.get_item(2)?.extract::<f64>()?,
                net_delay_ps: s.get_item(3)?.extract::<f64>()?,
                arrival_ps: s.get_item(4)?.extract::<f64>()?,
                tran_ps: s.get_item(5)?.extract::<f64>()?,
                cap_ff: s.get_item(6)?.extract::<f64>()?,
                fanout: s.get_item(7)?.extract::<u32>()?,
                is_clock_path: s.get_item(8)?.extract::<bool>()?,
                is_rising: s.get_item(9)?.extract::<bool>()?,
                x_um: s.get_item(10)?.extract::<Option<f64>>()?,
                y_um: s.get_item(11)?.extract::<Option<f64>>()?,
                is_capture_clock: if slen > 12 { s.get_item(12)?.extract::<bool>()? } else { false },
                is_common_point: if slen > 13 { s.get_item(13)?.extract::<bool>()? } else { false },
            });
        }
        out.push((ep_idx, stages));
    }
    Ok(out)
}

fn stage_to_py_tuple<'py>(py: Python<'py>, s: RsStage) -> PyResult<Bound<'py, PyTuple>> {
    let items: [PyObject; 14] = [
        s.pin.into_pyobject(py)?.into_any().unbind(),
        s.cell_ref.into_pyobject(py)?.into_any().unbind(),
        s.cell_delay_ps.into_pyobject(py)?.into_any().unbind(),
        s.net_delay_ps.into_pyobject(py)?.into_any().unbind(),
        s.arrival_ps.into_pyobject(py)?.into_any().unbind(),
        s.tran_ps.into_pyobject(py)?.into_any().unbind(),
        s.cap_ff.into_pyobject(py)?.into_any().unbind(),
        s.fanout.into_pyobject(py)?.into_any().unbind(),
        s.is_clock_path.into_pyobject(py)?.to_owned().into_any().unbind(),
        s.is_rising.into_pyobject(py)?.to_owned().into_any().unbind(),
        s.x_um.into_pyobject(py)?.into_any().unbind(),
        s.y_um.into_pyobject(py)?.into_any().unbind(),
        s.is_capture_clock.into_pyobject(py)?.to_owned().into_any().unbind(),
        s.is_common_point.into_pyobject(py)?.to_owned().into_any().unbind(),
    ];
    PyTuple::new(py, items)
}

fn trace_to_py_tuple<'py>(py: Python<'py>, t: RsTrace) -> PyResult<Bound<'py, PyTuple>> {
    let st_list = PyList::empty(py);
    for st in t.1 {
        st_list.append(stage_to_py_tuple(py, st)?)?;
    }
    PyTuple::new(
        py,
        [
            t.0.into_pyobject(py)?.into_any().unbind(),
            st_list.into_any().unbind(),
        ],
    )
}

/// Fast Rust `DATIM1` v1 encoder (exact binary match with `common/timing/binary_pack.py`).
#[pyfunction]
#[pyo3(signature = (endpoints, traces, compress_level))]
pub fn encode_timing_pack_v1_rs<'py>(
    py: Python<'py>,
    endpoints: &Bound<'py, PyList>,
    traces: &Bound<'py, PyList>,
    compress_level: u32,
) -> PyResult<Py<PyBytes>> {
    let endpoints = extract_endpoints_py(endpoints)?;
    let traces = extract_traces_py(traces)?;
    let framed = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            validate_finite_endpoints_and_traces(&endpoints, &traces)?;
            let mut order: Vec<usize> = (0..endpoints.len()).collect();
            order.sort_by(|&a, &b| {
                let ea = &endpoints[a];
                let eb = &endpoints[b];
                ea.7.total_cmp(&eb.7)
                    .then_with(|| ea.0.cmp(&eb.0))
                    .then_with(|| ea.1.cmp(&eb.1))
                    .then_with(|| ea.4.cmp(&eb.4))
                    .then_with(|| ea.3.cmp(&eb.3))
            });
            let mut old_to_new = vec![0usize; endpoints.len()];
            let mut sorted_eps: Vec<&EpTuple> = Vec::with_capacity(endpoints.len());
            for (new_i, &old_i) in order.iter().enumerate() {
                old_to_new[old_i] = new_i;
                sorted_eps.push(&endpoints[old_i]);
            }
            let remapped: Vec<(usize, &[RsStage])> = traces
                .iter()
                .map(|(old_ep, st)| {
                    let ni = if !endpoints.is_empty() && *old_ep < old_to_new.len() {
                        old_to_new[*old_ep]
                    } else {
                        0
                    };
                    (ni, st.as_slice())
                })
                .collect();
            let (fr, _) = encode_datim1_subpack(&sorted_eps, &remapped, compress_level)?;
            Ok(fr)
        })
        .map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &framed).unbind())
}

/// Parallel Rust **`DATIM2` CDC/CAS chunked Timing pack builder**.
/// Groups endpoints by `(scenario, check_type, path_group)`, sorts canonically by `(endpoint, startpoint)`
/// so ECO slack jitter does NOT shuffle untouched endpoints across chunks, cuts deterministic
/// `blake2b(endpoint)` CDC chunks, and encodes each chunk as a self-contained `DATIM1` subpack!
/// When `include_envelope=true` and `>= 2` scenarios exist, also appends compact `__ALL_WORST__`
/// cross-scenario worst-slack envelope chunk(s) whose rows keep their real dominant scenario name.
#[pyfunction]
#[pyo3(signature = (endpoints, traces, compress_level, num_threads, include_envelope=false))]
pub fn build_timing_pack_v2_cdc_rs<'py>(
    py: Python<'py>,
    endpoints: &Bound<'py, PyList>,
    traces: &Bound<'py, PyList>,
    compress_level: u32,
    num_threads: usize,
    include_envelope: bool,
) -> PyResult<Py<PyList>> {
    let endpoints = extract_endpoints_py(endpoints)?;
    let traces = extract_traces_py(traces)?;
    // Each chunk output: (chunk_bytes, sha256, raw_len, ep_count, trace_count, scenario, check_type, path_group)
    type ChunkOut = (Vec<u8>, String, usize, usize, usize, String, String, String);
    let chunks: Vec<ChunkOut> = py
        .allow_threads(|| -> Result<Vec<ChunkOut>, String> {
            validate_finite_endpoints_and_traces(&endpoints, &traces)?;
            // Map original endpoint index -> trace slice
            let mut trace_by_ep: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
            for (ti, (ep_i, _)) in traces.iter().enumerate() {
                trace_by_ep.entry(*ep_i).or_default().push(ti);
            }

            // Group endpoints by (scenario, check_type, path_group), sorted canonically by (endpoint, startpoint)
            let mut groups: FxHashMap<(String, String, String), Vec<usize>> = FxHashMap::default();
            for (idx, ep) in endpoints.iter().enumerate() {
                groups
                    .entry((ep.0.clone(), ep.1.clone(), ep.2.clone()))
                    .or_default()
                    .push(idx);
            }
            let mut group_keys: Vec<(String, String, String)> = groups.keys().cloned().collect();
            group_keys.sort();

            struct ChunkPlan {
                sc: String,
                ct: String,
                pg: String,
                ep_indices: Vec<usize>,
            }
            let mut plans: Vec<ChunkPlan> = Vec::new();
            for gk in group_keys {
                let mut ep_idxs = groups.remove(&gk).unwrap();
                ep_idxs.sort_by(|&a, &b| {
                    endpoints[a]
                        .4
                        .cmp(&endpoints[b].4)
                        .then_with(|| endpoints[a].3.cmp(&endpoints[b].3))
                });
                let mut cur: Vec<usize> = Vec::new();
                let mut cur_est = 0usize;
                for ei in ep_idxs {
                    let ep = &endpoints[ei];
                    let tr_est: usize = trace_by_ep
                        .get(&ei)
                        .map(|ts| ts.iter().map(|&ti| traces[ti].1.len() * 48).sum())
                        .unwrap_or(0);
                    let est = 48 + ep.3.len() + ep.4.len() + tr_est;
                    if !cur.is_empty()
                        && (cur_est + est > TIMING_CDC_MAX_RAW
                            || should_cut_cdc_masked(
                                ep.4.as_bytes(),
                                cur_est,
                                TIMING_CDC_MIN_RAW,
                                TIMING_CDC_TARGET_RAW,
                                TIMING_CDC_MAX_RAW,
                                0xFF,
                                0x3F,
                            ))
                    {
                        plans.push(ChunkPlan {
                            sc: gk.0.clone(),
                            ct: gk.1.clone(),
                            pg: gk.2.clone(),
                            ep_indices: std::mem::take(&mut cur),
                        });
                        cur_est = 0;
                    }
                    cur.push(ei);
                    cur_est += est;
                }
                if !cur.is_empty() {
                    plans.push(ChunkPlan {
                        sc: gk.0,
                        ct: gk.1,
                        pg: gk.2,
                        ep_indices: cur,
                    });
                }
            }

            // Orphan traces (when endpoints is empty)
            if endpoints.is_empty() && !traces.is_empty() {
                let remapped: Vec<(usize, &[RsStage])> = traces
                    .iter()
                    .map(|(ei, st)| (*ei, st.as_slice()))
                    .collect();
                let (fr, rlen) = encode_datim1_subpack(&[], &remapped, compress_level)?;
                let sha = sha256_hex(&fr);
                return Ok(vec![(
                    fr,
                    sha,
                    rlen,
                    0,
                    traces.len(),
                    "default".to_string(),
                    "setup".to_string(),
                    "ALL".to_string(),
                )]);
            }

            // Optional cross-scenario worst-slack envelope (`__ALL_WORST__`) for instant 50-scenario load.
            // Each row inside the envelope keeps its REAL dominant scenario/path_group; only the chunk metadata
            // tags `sc="__ALL_WORST__"`, `pg="__ENVELOPE__"` so clients can fetch envelope first & scenarios on-demand.
            if include_envelope {
                let distinct_scenarios: rustc_hash::FxHashSet<&str> =
                    endpoints.iter().map(|e| e.0.as_str()).collect();
                if distinct_scenarios.len() >= 2 {
                    let mut best_by_key: FxHashMap<(&str, &str), usize> = FxHashMap::default();
                    for (idx, ep) in endpoints.iter().enumerate() {
                        let key = (ep.1.as_str(), ep.4.as_str());
                        match best_by_key.get(&key) {
                            Some(&prev_i) => {
                                if ep.7 < endpoints[prev_i].7 {
                                    best_by_key.insert(key, idx);
                                }
                            }
                            None => {
                                best_by_key.insert(key, idx);
                            }
                        }
                    }
                    let mut env_by_ct: FxHashMap<String, Vec<usize>> = FxHashMap::default();
                    for ((ct, _), idx) in best_by_key {
                        env_by_ct.entry(ct.to_string()).or_default().push(idx);
                    }
                    let mut env_cts: Vec<String> = env_by_ct.keys().cloned().collect();
                    env_cts.sort();
                    for ct in env_cts {
                        let mut idxs = env_by_ct.remove(&ct).unwrap();
                        idxs.sort_by(|&a, &b| {
                            endpoints[a]
                                .7
                                .total_cmp(&endpoints[b].7)
                                .then_with(|| endpoints[a].4.cmp(&endpoints[b].4))
                                .then_with(|| endpoints[a].3.cmp(&endpoints[b].3))
                        });
                        let mut cur: Vec<usize> = Vec::new();
                        let mut cur_est = 0usize;
                        for ei in idxs {
                            let ep = &endpoints[ei];
                            let tr_est: usize = trace_by_ep
                                .get(&ei)
                                .map(|ts| ts.iter().map(|&ti| traces[ti].1.len() * 48).sum())
                                .unwrap_or(0);
                            let est = 48 + ep.3.len() + ep.4.len() + tr_est;
                            if !cur.is_empty() && cur_est + est > TIMING_CDC_MAX_RAW {
                                plans.push(ChunkPlan {
                                    sc: "__ALL_WORST__".to_string(),
                                    ct: ct.clone(),
                                    pg: "__ENVELOPE__".to_string(),
                                    ep_indices: std::mem::take(&mut cur),
                                });
                                cur_est = 0;
                            }
                            cur.push(ei);
                            cur_est += est;
                        }
                        if !cur.is_empty() {
                            plans.push(ChunkPlan {
                                sc: "__ALL_WORST__".to_string(),
                                ct,
                                pg: "__ENVELOPE__".to_string(),
                                ep_indices: cur,
                            });
                        }
                    }
                }
            }

            let pool = build_pool(num_threads.max(1).min(16))?;
            pool.install(|| {
                plans
                    .par_iter()
                    .map(|pl| {
                        let mut sub_eps: Vec<&EpTuple> = Vec::with_capacity(pl.ep_indices.len());
                        let mut sub_traces: Vec<(usize, &[RsStage])> = Vec::new();
                        for (local_i, &orig_ei) in pl.ep_indices.iter().enumerate() {
                            sub_eps.push(&endpoints[orig_ei]);
                            if let Some(tlist) = trace_by_ep.get(&orig_ei) {
                                for &ti in tlist {
                                    sub_traces.push((local_i, traces[ti].1.as_slice()));
                                }
                            }
                        }
                        let (fr, rlen) = encode_datim1_subpack(&sub_eps, &sub_traces, compress_level)?;
                        let sha = sha256_hex(&fr);
                        Ok((
                            fr,
                            sha,
                            rlen,
                            sub_eps.len(),
                            sub_traces.len(),
                            pl.sc.clone(),
                            pl.ct.clone(),
                            pl.pg.clone(),
                        ))
                    })
                    .collect()
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for (fr, sha, rlen, ep_c, tr_c, sc, ct, pg) in chunks {
        out.append((PyBytes::new(py, &fr).unbind(), sha, rlen, ep_c, tr_c, sc, ct, pg))?;
    }
    Ok(out.unbind())
}

// ── Fast Rust Timing CSV & Native PrimeTime/Tempus Report Parsers ────────────

fn parse_csv_line_fields(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let bytes = line.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;
    while i <= n {
        if i == n {
            if !fields.is_empty() && bytes.last() == Some(&b',') {
                fields.push(String::new());
            }
            break;
        }
        // Skip leading spaces before checking for a quoted field
        let field_start = i;
        while i < n && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i < n && bytes[i] == b'"' {
            i += 1;
            let mut val = String::new();
            while i < n {
                if bytes[i] == b'"' {
                    if i + 1 < n && bytes[i + 1] == b'"' {
                        val.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                let start = i;
                while i < n && bytes[i] != b'"' {
                    i += 1;
                }
                val.push_str(&line[start..i]);
            }
            // Consume any trailing characters/whitespace up to the comma delimiter (RFC 4180 / Python csv parity)
            let tail_start = i;
            while i < n && bytes[i] != b',' {
                i += 1;
            }
            if i > tail_start {
                let tail = line[tail_start..i].trim();
                if !tail.is_empty() {
                    val.push_str(tail);
                }
            }
            fields.push(val.trim().to_string());
            if i < n && bytes[i] == b',' {
                i += 1;
            } else {
                break;
            }
        } else {
            let start = field_start;
            while i < n && bytes[i] != b',' {
                i += 1;
            }
            fields.push(line[start..i].trim().to_string());
            if i < n && bytes[i] == b',' {
                i += 1;
            } else {
                break;
            }
        }
    }
    fields
}

fn parse_opt_f64_str(s: &str) -> Result<f64, String> {
    let t = s.trim();
    if t.is_empty() || matches!(t, "-" | "N/A" | "na" | "null" | "None") {
        return Ok(0.0);
    }
    let v = t
        .parse::<f64>()
        .map_err(|_| format!("Invalid numeric timing CSV value: {t:?}"))?;
    if !v.is_finite() {
        return Err(format!("Non-finite numeric timing CSV value: {t:?}"));
    }
    Ok(v)
}

#[pyfunction]
#[pyo3(signature = (data, default_unit, max_rows))]
pub fn parse_timing_endpoints_csv_rs<'py>(
    py: Python<'py>,
    data: &[u8],
    default_unit: &str,
    max_rows: usize,
) -> PyResult<Py<PyList>> {
    let rows: Vec<EpTuple> = py
        .allow_threads(|| -> Result<Vec<EpTuple>, String> {
            let raw = maybe_gunzip_bytes(data, 128 * 1024 * 1024)?;
            let text_raw = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
                &raw[3..]
            } else {
                &raw[..]
            };
            let text = std::str::from_utf8(text_raw).map_err(|e| format!("Invalid UTF-8: {e}"))?;
            let mut lines = text.lines();
            let header_line = lines.next().ok_or_else(|| "Empty timing endpoints CSV.".to_string())?;
            let headers: Vec<String> = parse_csv_line_fields(header_line)
                .into_iter()
                .map(|h| h.to_ascii_lowercase())
                .collect();
            if headers.is_empty() {
                return Err("Empty timing endpoints CSV.".to_string());
            }
            let find_col = |names: &[&str]| -> Option<usize> {
                for nm in names {
                    if let Some(pos) = headers.iter().position(|h| h == nm) {
                        return Some(pos);
                    }
                }
                None
            };
            let idx_ep = find_col(&["endpoint", "end_pin", "to"]);
            let idx_sp = find_col(&["startpoint", "start_pin", "from"]);
            let idx_sc = find_col(&["scenario", "view"]);
            let idx_ct = find_col(&["check_type", "type"]);
            let idx_pg = find_col(&["path_group", "group"]);
            let idx_lclk = find_col(&["launch_clock", "start_clock"]);
            let idx_cclk = find_col(&["capture_clock", "end_clock"]);
            let idx_unit = find_col(&["unit"]);
            let find_metric = |ps_name: &str, ns_name: &str, gen_name: &str| -> (Option<usize>, Option<bool>) {
                if let Some(p) = find_col(&[ps_name]) {
                    (Some(p), Some(false))
                } else if let Some(p) = find_col(&[ns_name]) {
                    (Some(p), Some(true))
                } else {
                    (find_col(&[gen_name]), None)
                }
            };
            let has_slack_ps = headers.iter().any(|h| h == "slack_ps");
            let has_slack_ns = headers.iter().any(|h| h == "slack_ns");
            let (idx_slack, unit_slack) = find_metric("slack_ps", "slack_ns", "slack");
            let (idx_arr, unit_arr) = find_metric("arrival_ps", "arrival_ns", "arrival");
            let (idx_req, unit_req) = find_metric("required_ps", "required_ns", "required");
            let (idx_cdly, unit_cdly) = find_metric("cell_delay_ps", "cell_delay_ns", "cell_delay");
            let (idx_ndly, unit_ndly) = find_metric("net_delay_ps", "net_delay_ns", "net_delay");
            let (idx_skew, unit_skew) = find_metric("skew_ps", "skew_ns", "skew");
            let (idx_unc, unit_unc) = find_metric("uncertainty_ps", "uncertainty_ns", "uncertainty");
            let (idx_crpr, unit_crpr) = find_metric("crpr_ps", "crpr_ns", "crpr");
            let idx_depth = find_col(&["logic_depth", "stages", "levels"]);
            let def_is_ns = default_unit.eq_ignore_ascii_case("ns");

            let mut out = Vec::new();
            for line in lines {
                if out.len() >= max_rows {
                    break;
                }
                if line.trim().is_empty() {
                    continue;
                }
                let cols = parse_csv_line_fields(line);
                let get_s = |idx: Option<usize>| -> &str {
                    idx.and_then(|i| cols.get(i)).map(|s| s.as_str()).unwrap_or("")
                };
                let ep = get_s(idx_ep);
                if ep.is_empty() {
                    continue;
                }
                let sp = get_s(idx_sp);
                let sc = get_s(idx_sc);
                let ct = norm_check_type(get_s(idx_ct));
                let pg = get_s(idx_pg);
                let is_ns = if has_slack_ps {
                    false
                } else if has_slack_ns {
                    true
                } else {
                    let u = get_s(idx_unit);
                    if u.is_empty() {
                        def_is_ns
                    } else {
                        u.eq_ignore_ascii_case("ns")
                    }
                };
                let depth = parse_opt_f64_str(get_s(idx_depth))?.round_ties_even().max(0.0) as u32;
                out.push((
                    if sc.is_empty() { "default".to_string() } else { sc.to_string() },
                    ct.to_string(),
                    if pg.is_empty() { "reg2reg".to_string() } else { pg.to_string() },
                    if sp.is_empty() { "(input)".to_string() } else { sp.to_string() },
                    ep.to_string(),
                    get_s(idx_lclk).to_string(),
                    get_s(idx_cclk).to_string(),
                    to_ps(parse_opt_f64_str(get_s(idx_slack))?, unit_slack.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_arr))?, unit_arr.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_req))?, unit_req.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_cdly))?, unit_cdly.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_ndly))?, unit_ndly.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_skew))?, unit_skew.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_unc))?, unit_unc.unwrap_or(is_ns)),
                    to_ps(parse_opt_f64_str(get_s(idx_crpr))?, unit_crpr.unwrap_or(is_ns)),
                    depth,
                ));
            }
            Ok(out)
        })
        .map_err(PyValueError::new_err)?;

    let out = PyList::empty(py);
    for r in rows {
        out.append(ep_to_py_tuple(py, r)?)?;
    }
    Ok(out.unbind())
}

fn extract_clocked_by(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    if let Some(pos) = lower.find("clocked by") {
        let rest = line[pos + 10..].trim_start();
        let tok: String = rest
            .chars()
            .take_while(|&c| !c.is_ascii_whitespace() && c != ')')
            .collect();
        return tok;
    }
    String::new()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PtSection {
    None,
    LaunchClock,
    Data,
    CaptureClock,
}

#[derive(Default, Clone, Copy)]
struct PtColumnLayout {
    has_fanout: bool,
    has_cap: bool,
    has_trans: bool,
    has_derate: bool,
    has_delta: bool,
    pos_fanout: usize,
    pos_cap: usize,
    pos_trans: usize,
    pos_incr: usize,
    pos_path: usize,
}

impl PtColumnLayout {
    fn from_header(line: &str) -> Self {
        let mut out = Self::default();
        let bytes = line.as_bytes();
        let n = bytes.len();
        let mut i = 0;
        while i < n {
            while i < n && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let start = i;
            while i < n && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if start == i {
                continue;
            }
            let tok = &line[start..i];
            let end_col = i;
            if tok.eq_ignore_ascii_case("Fanout") {
                out.has_fanout = true;
                out.pos_fanout = end_col;
            } else if tok.eq_ignore_ascii_case("Cap") {
                out.has_cap = true;
                out.pos_cap = end_col;
            } else if tok.eq_ignore_ascii_case("Trans") || tok.eq_ignore_ascii_case("Tran") || tok.eq_ignore_ascii_case("Slew") {
                out.has_trans = true;
                out.pos_trans = end_col;
            } else if tok.eq_ignore_ascii_case("Derate") {
                out.has_derate = true;
            } else if tok.eq_ignore_ascii_case("Delta") {
                out.has_delta = true;
            } else if tok.eq_ignore_ascii_case("Incr") {
                out.pos_incr = end_col;
            } else if tok.eq_ignore_ascii_case("Path") {
                out.pos_path = end_col;
            }
        }
        out
    }
}

#[inline]
fn pin_instance_prefix(pin: &str) -> &str {
    match pin.rfind('/') {
        Some(pos) if pos > 0 => &pin[..pos],
        _ => pin,
    }
}

#[inline]
fn pin_matches_instance(pin: &str, inst: &str) -> bool {
    if inst.is_empty() {
        return false;
    }
    if pin == inst {
        return true;
    }
    pin.len() > inst.len() && pin.starts_with(inst) && pin.as_bytes()[inst.len()] == b'/'
}

#[inline]
fn is_clock_leaf_pin(pin: &str) -> bool {
    let leaf = match pin.rfind('/') {
        Some(pos) => &pin[pos + 1..],
        None => pin,
    };
    matches!(
        leaf.to_ascii_lowercase().as_str(),
        "ck" | "cp" | "clk" | "clkb" | "clkn" | "clk_n" | "ckn" | "cpn" | "c" | "g" | "gn" | "e" | "en"
    )
}

fn parse_last_two_floats(rest: &str) -> (Option<f64>, Option<f64>) {
    let mut nums: Vec<f64> = Vec::with_capacity(4);
    for tok in rest.split_whitespace() {
        let b = tok.as_bytes();
        let clean = if b.len() >= 2 && matches!(b[b.len() - 1], b'r' | b'R' | b'f' | b'F' | b'*') {
            &b[..b.len() - 1]
        } else {
            b
        };
        if let Some(v) = parse_finite_f64_ascii(clean) {
            nums.push(v);
        }
    }
    match nums.len() {
        0 => (None, None),
        1 => (Some(nums[0]), Some(nums[0])),
        n => (Some(nums[n - 2]), Some(nums[n - 1])),
    }
}

fn parse_stage_numbers(
    line: &str,
    tail_offset: usize,
    is_net: bool,
    layout: &PtColumnLayout,
    is_ns: bool,
    cap_is_pf: bool,
) -> Option<(f64, f64, f64, f64, u32, bool)> {
    // Returns (incr_ps, arr_ps, tran_ps, cap_ff, fanout, is_rising)
    let tail = &line[tail_offset..];
    let bytes = tail.as_bytes();
    let n = bytes.len();
    let mut nums: Vec<(usize, f64, bool)> = Vec::with_capacity(8); // (end_col, val, has_dot)
    let mut is_rising = true;
    let mut i = 0usize;
    while i < n {
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < n && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if start == i {
            continue;
        }
        let tok = &tail[start..i];
        let tb = tok.as_bytes();
        if matches!(tok, "r" | "R" | "f" | "F") {
            is_rising = !matches!(tok, "f" | "F");
            break;
        }
        // Ignore PrimeTime annotation markers like "*", "&", "<-", "H", "r^"
        if matches!(tok, "*" | "&" | "<-" | "H" | "^" | "v") {
            continue;
        }
        let mut clean = tb;
        let mut hit_edge = false;
        if clean.len() >= 2 && matches!(clean[clean.len() - 1], b'*' | b'&') {
            clean = &clean[..clean.len() - 1];
        }
        if clean.len() >= 2 && matches!(clean[clean.len() - 1], b'r' | b'R' | b'f' | b'F') {
            is_rising = !matches!(clean[clean.len() - 1], b'f' | b'F');
            clean = &clean[..clean.len() - 1];
            hit_edge = true;
        }
        if let Some(v) = parse_finite_f64_ascii(clean) {
            let has_dot = clean.contains(&b'.');
            nums.push((tail_offset + i, v, has_dot));
            if hit_edge {
                break;
            }
        } else if !nums.is_empty() {
            break;
        }
    }
    if nums.len() < 2 {
        return None;
    }
    let m = nums.len();
    let incr_v = nums[m - 2].1;
    let arr_v = nums[m - 1].1;
    let mut tran_v = 0.0f64;
    let mut cap_v = 0.0f64;
    let mut fanout_v = 0u32;

    let extra = &nums[..m - 2];
    if !extra.is_empty() {
        if is_net {
            if layout.has_fanout && layout.has_cap {
                if extra.len() >= 2 {
                    fanout_v = extra[0].1.round_ties_even().max(0.0) as u32;
                    cap_v = extra[1].1.max(0.0);
                } else {
                    let (col, val, has_dot) = extra[0];
                    if !has_dot && val >= 1.0 && col.abs_diff(layout.pos_fanout) <= col.abs_diff(layout.pos_cap) {
                        fanout_v = val.round_ties_even().max(0.0) as u32;
                    } else {
                        cap_v = val.max(0.0);
                    }
                }
            } else if layout.has_cap {
                cap_v = extra[0].1.max(0.0);
            } else if layout.has_fanout {
                fanout_v = extra[0].1.round_ties_even().max(0.0) as u32;
            }
        } else if layout.has_trans {
            if !layout.has_derate && !layout.has_delta {
                tran_v = extra[extra.len() - 1].1.max(0.0);
            } else if layout.pos_trans > 0 {
                // Pick the extra column closest to header `Trans` column position
                let best = extra
                    .iter()
                    .min_by_key(|(col, _, _)| col.abs_diff(layout.pos_trans))
                    .copied();
                if let Some((_, v, _)) = best {
                    tran_v = v.max(0.0);
                }
            } else {
                tran_v = extra[extra.len() - 1].1.max(0.0);
            }
        } else if extra.len() == 1 {
            // Legacy reports where `Trans` column appeared without explicit header match
            tran_v = extra[0].1.max(0.0);
        }
    }

    let cap_ff = if cap_is_pf {
        (cap_v * 1000.0 * 1000.0).round_ties_even() / 1000.0
    } else {
        (cap_v * 1000.0).round_ties_even() / 1000.0
    };
    Some((
        to_ps(incr_v, is_ns),
        to_ps(arr_v, is_ns),
        to_ps(tran_v, is_ns).max(0.0),
        cap_ff.max(0.0),
        fanout_v,
        is_rising,
    ))
}

fn rhs_has_unit_token(rhs_low: &str, tok: &str) -> bool {
    let bytes = rhs_low.as_bytes();
    let tb = tok.as_bytes();
    let n = bytes.len();
    let m = tb.len();
    if m == 0 || n < m {
        return false;
    }
    for i in 0..=n - m {
        if &bytes[i..i + m] == tb {
            let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphabetic();
            let right_ok = i + m == n || !bytes[i + m].is_ascii_alphabetic();
            if left_ok && right_ok {
                return true;
            }
        }
    }
    false
}

fn detect_report_time_unit_line(trimmed: &str) -> Option<bool> {
    let sep = trimmed.find(':').or_else(|| trimmed.find('='))?;
    let lhs = trimmed[..sep].trim().to_ascii_lowercase();
    let lhs_norm: String = lhs.split_whitespace().collect::<Vec<_>>().join("_");
    if lhs_norm != "time_unit" {
        return None;
    }
    let rhs = trimmed[sep + 1..].to_ascii_lowercase();
    if rhs_has_unit_token(&rhs, "ps") || rhs.contains("e-12") {
        return Some(false);
    }
    if rhs_has_unit_token(&rhs, "ns") || rhs.contains("e-09") || rhs.contains("e-9") {
        return Some(true);
    }
    None
}

fn detect_report_cap_unit_line(trimmed: &str) -> Option<bool> {
    let sep = trimmed.find(':').or_else(|| trimmed.find('='))?;
    let lhs = trimmed[..sep].trim().to_ascii_lowercase();
    let lhs_norm: String = lhs.split_whitespace().collect::<Vec<_>>().join("_");
    if lhs_norm != "capacitance_unit" {
        return None;
    }
    let rhs = trimmed[sep + 1..].to_ascii_lowercase();
    if rhs_has_unit_token(&rhs, "ff") || rhs.contains("e-15") {
        return Some(false);
    }
    if rhs_has_unit_token(&rhs, "pf") || rhs.contains("e-12") {
        return Some(true);
    }
    None
}

struct PtReportParser<'a> {
    scenario: &'a str,
    default_check_type: &'a str,
    is_ns: bool,
    explicit_cap_unit: bool,
    cap_is_pf: bool,
    max_traces: usize,
    endpoints: Vec<EpTuple>,
    traces: Vec<RsTrace>,
    active: bool,
    cur_sc: String,
    cur_sp: String,
    cur_ep: String,
    cur_lclk: String,
    cur_cclk: String,
    cur_pg: String,
    cur_ct: String,
    cur_slack: Option<f64>,
    cur_arr: f64,
    cur_arr_set: bool,
    cur_req: f64,
    cur_unc: f64,
    cur_crpr: f64,
    cur_stages: Vec<RsStage>,
    section: PtSection,
    col_layout: PtColumnLayout,
    expect_start_cont: bool,
    expect_end_cont: bool,
    seen_sp_ck: bool,
    saw_clock_header: bool,
    launch_edge_ps: Option<f64>,
    capture_edge_ps: Option<f64>,
    launch_net_dly_ps: Option<f64>,
    capture_net_dly_ps: Option<f64>,
    launch_ck_arr_ps: Option<f64>,
    capture_ck_arr_ps: Option<f64>,
    pending_wrapped: Option<(String, String)>,
}

impl<'a> PtReportParser<'a> {
    fn new(
        scenario: &'a str,
        default_check_type: &'a str,
        time_unit: &str,
        cap_unit: &str,
        max_traces: usize,
    ) -> Self {
        let is_ns = time_unit.eq_ignore_ascii_case("ns");
        let explicit_cap_unit = !cap_unit.is_empty();
        let cap_is_pf = if cap_unit.is_empty() {
            is_ns
        } else {
            cap_unit.eq_ignore_ascii_case("pf")
        };
        Self {
            scenario,
            default_check_type,
            is_ns,
            explicit_cap_unit,
            cap_is_pf,
            max_traces,
            endpoints: Vec::new(),
            traces: Vec::new(),
            active: false,
            cur_sc: String::new(),
            cur_sp: String::new(),
            cur_ep: String::new(),
            cur_lclk: String::new(),
            cur_cclk: String::new(),
            cur_pg: String::new(),
            cur_ct: String::new(),
            cur_slack: None,
            cur_arr: 0.0,
            cur_arr_set: false,
            cur_req: 0.0,
            cur_unc: 0.0,
            cur_crpr: 0.0,
            cur_stages: Vec::new(),
            section: PtSection::None,
            col_layout: PtColumnLayout::default(),
            expect_start_cont: false,
            expect_end_cont: false,
            seen_sp_ck: false,
            saw_clock_header: false,
            launch_edge_ps: None,
            capture_edge_ps: None,
            launch_net_dly_ps: None,
            capture_net_dly_ps: None,
            launch_ck_arr_ps: None,
            capture_ck_arr_ps: None,
            pending_wrapped: None,
        }
    }

    fn flush_current(&mut self) {
        if self.active && !self.cur_ep.is_empty() {
            if let Some(slk) = self.cur_slack {
                // Legacy fallback: minimal report without `clock ... edge` and no Startpoint match
                let has_data_stage = self.cur_stages.iter().any(|s| !s.is_clock_path);
                if !has_data_stage && !self.saw_clock_header {
                    for s in self.cur_stages.iter_mut() {
                        if !s.is_capture_clock {
                            s.is_clock_path = false;
                        }
                    }
                }

                // Detect `-input_pins` reports so interconnect delay on cell input pins counts as net_delay_ps
                let mut has_input_pin_pairs = false;
                let mut has_net_rows = false;
                for idx in 0..self.cur_stages.len() {
                    if self.cur_stages[idx].is_clock_path {
                        continue;
                    }
                    if self.cur_stages[idx].cell_ref.is_empty() {
                        has_net_rows = true;
                        continue;
                    }
                    if idx + 1 < self.cur_stages.len()
                        && !self.cur_stages[idx + 1].is_clock_path
                        && !self.cur_stages[idx + 1].cell_ref.is_empty()
                        && pin_instance_prefix(&self.cur_stages[idx].pin)
                            == pin_instance_prefix(&self.cur_stages[idx + 1].pin)
                    {
                        has_input_pin_pairs = true;
                        if self.cur_stages[idx].cell_delay_ps != 0.0 && self.cur_stages[idx].net_delay_ps == 0.0 {
                            self.cur_stages[idx].net_delay_ps = self.cur_stages[idx].cell_delay_ps;
                            self.cur_stages[idx].cell_delay_ps = 0.0;
                        }
                    }
                }
                if has_input_pin_pairs || has_net_rows {
                    // Endpoint sink input pin (e.g. `reg_b/D`) carries wire delay when preceded by a net/other cell
                    if let Some(last_data_idx) = self.cur_stages.iter().rposition(|s| !s.is_clock_path && !s.cell_ref.is_empty()) {
                        let is_ep = pin_matches_instance(&self.cur_stages[last_data_idx].pin, &self.cur_ep);
                        let prev_diff = last_data_idx > 0
                            && pin_instance_prefix(&self.cur_stages[last_data_idx - 1].pin)
                                != pin_instance_prefix(&self.cur_stages[last_data_idx].pin);
                        if is_ep
                            && prev_diff
                            && self.cur_stages[last_data_idx].cell_delay_ps != 0.0
                            && self.cur_stages[last_data_idx].net_delay_ps == 0.0
                        {
                            self.cur_stages[last_data_idx].net_delay_ps = self.cur_stages[last_data_idx].cell_delay_ps;
                            self.cur_stages[last_data_idx].cell_delay_ps = 0.0;
                        }
                    }
                }

                // Compute Data Path totals and deduplicated cell-instance logic depth
                let mut cell_sum = 0.0f64;
                let mut net_sum = 0.0f64;
                let mut distinct_cells: rustc_hash::FxHashSet<&str> = rustc_hash::FxHashSet::default();
                for st in self.cur_stages.iter() {
                    if !st.is_clock_path {
                        cell_sum += st.cell_delay_ps;
                        net_sum += st.net_delay_ps;
                        if !st.cell_ref.is_empty() {
                            let inst = pin_instance_prefix(&st.pin);
                            if !(pin_matches_instance(&st.pin, &self.cur_ep) && distinct_cells.len() >= 1) {
                                distinct_cells.insert(inst);
                            }
                        }
                    }
                }
                let depth = distinct_cells.len() as u32;

                // Mark CRPR common clock divergence point across Launch & Capture clock paths
                let launch_idxs: Vec<usize> = self
                    .cur_stages
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.is_clock_path && !s.is_capture_clock)
                    .map(|(i, _)| i)
                    .collect();
                let capture_idxs: Vec<usize> = self
                    .cur_stages
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.is_clock_path && s.is_capture_clock)
                    .map(|(i, _)| i)
                    .collect();
                let mut common_any: Option<(usize, usize)> = None;
                let mut common_cell: Option<(usize, usize)> = None;
                for (&li, &ci) in launch_idxs.iter().zip(capture_idxs.iter()) {
                    if self.cur_stages[li].pin == self.cur_stages[ci].pin {
                        common_any = Some((li, ci));
                        if !self.cur_stages[li].cell_ref.is_empty() {
                            common_cell = Some((li, ci));
                        }
                    } else {
                        break;
                    }
                }
                if let Some((li, ci)) = common_cell.or(common_any) {
                    self.cur_stages[li].is_common_point = true;
                    self.cur_stages[ci].is_common_point = true;
                }

                // Compute clock skew = capture_latency - launch_latency
                let launch_lat = match (self.launch_ck_arr_ps, self.launch_edge_ps) {
                    (Some(ck), Some(ed)) => Some(ck - ed),
                    _ => self.launch_net_dly_ps,
                };
                let capture_lat = match (self.capture_ck_arr_ps, self.capture_edge_ps) {
                    (Some(ck), Some(ed)) => Some(ck - ed),
                    _ => self.capture_net_dly_ps,
                };
                let skew_ps = match (launch_lat, capture_lat) {
                    (Some(l), Some(c)) => ((c - l) * 1000.0).round_ties_even() / 1000.0,
                    _ => 0.0,
                };

                let ct_raw = if self.cur_ct.is_empty() {
                    if self.default_check_type.is_empty() { "setup" } else { self.default_check_type }
                } else {
                    self.cur_ct.as_str()
                };
                let ep_idx = self.endpoints.len();
                self.endpoints.push((
                    if self.cur_sc.is_empty() { self.scenario.to_string() } else { self.cur_sc.clone() },
                    norm_check_type(ct_raw).to_string(),
                    if self.cur_pg.is_empty() { "reg2reg".to_string() } else { self.cur_pg.clone() },
                    if self.cur_sp.is_empty() { "(input)".to_string() } else { self.cur_sp.clone() },
                    self.cur_ep.clone(),
                    self.cur_lclk.clone(),
                    self.cur_cclk.clone(),
                    slk,
                    self.cur_arr,
                    self.cur_req,
                    (cell_sum * 1000.0).round_ties_even() / 1000.0,
                    (net_sum * 1000.0).round_ties_even() / 1000.0,
                    skew_ps,
                    self.cur_unc,
                    self.cur_crpr,
                    depth,
                ));
                if !self.cur_stages.is_empty() && self.traces.len() < self.max_traces {
                    self.traces.push((ep_idx, std::mem::take(&mut self.cur_stages)));
                }
            }
        }
        self.active = false;
        self.cur_sc.clear();
        self.cur_sp.clear();
        self.cur_ep.clear();
        self.cur_lclk.clear();
        self.cur_cclk.clear();
        self.cur_pg.clear();
        self.cur_ct.clear();
        self.cur_slack = None;
        self.cur_arr = 0.0;
        self.cur_arr_set = false;
        self.cur_req = 0.0;
        self.cur_unc = 0.0;
        self.cur_crpr = 0.0;
        self.cur_stages.clear();
        self.section = PtSection::None;
        self.expect_start_cont = false;
        self.expect_end_cont = false;
        self.seen_sp_ck = false;
        self.saw_clock_header = false;
        self.launch_edge_ps = None;
        self.capture_edge_ps = None;
        self.launch_net_dly_ps = None;
        self.capture_net_dly_ps = None;
        self.launch_ck_arr_ps = None;
        self.capture_ck_arr_ps = None;
        self.pending_wrapped = None;
    }

    fn feed_line(&mut self, line: &str) {
        let t = line.trim_start();
        let lead_ws = line.len() - t.len();
        let tb = t.as_bytes();
        if tb.len() >= 11 && eq_ignore_ascii_case(&tb[..11], b"STARTPOINT:") {
            self.flush_current();
            self.active = true;
            self.cur_sc.clear();
            self.cur_sc.push_str(self.scenario);
            let rest = t[11..].trim_start();
            self.cur_sp.clear();
            self.cur_sp.push_str(rest.split_whitespace().next().unwrap_or(""));
            self.cur_lclk = extract_clocked_by(rest);
            self.expect_start_cont = self.cur_lclk.is_empty();
            self.expect_end_cont = false;
            return;
        }
        if !self.active {
            if let Some(det_is_ns) = detect_report_time_unit_line(t) {
                self.is_ns = det_is_ns;
                if !self.explicit_cap_unit {
                    self.cap_is_pf = det_is_ns;
                }
            } else if !self.explicit_cap_unit {
                if let Some(det_cap_pf) = detect_report_cap_unit_line(t) {
                    self.cap_is_pf = det_cap_pf;
                }
            }
            return;
        }
        if self.expect_start_cont && tb.first() == Some(&b'(') {
            let clk = extract_clocked_by(t);
            if !clk.is_empty() {
                self.cur_lclk = clk;
            }
            self.expect_start_cont = false;
            return;
        }
        if self.expect_end_cont && tb.first() == Some(&b'(') {
            let clk = extract_clocked_by(t);
            if !clk.is_empty() {
                self.cur_cclk = clk;
            }
            self.expect_end_cont = false;
            return;
        }
        self.expect_start_cont = false;
        self.expect_end_cont = false;

        if tb.len() >= 9 && eq_ignore_ascii_case(&tb[..9], b"ENDPOINT:") {
            let rest = t[9..].trim_start();
            self.cur_ep.clear();
            self.cur_ep.push_str(rest.split_whitespace().next().unwrap_or(""));
            self.cur_cclk = extract_clocked_by(rest);
            self.expect_end_cont = self.cur_cclk.is_empty();
            return;
        }
        if tb.len() >= 9 && eq_ignore_ascii_case(&tb[..9], b"SCENARIO:") {
            self.cur_sc = t[9..].trim_start().split_whitespace().next().unwrap_or(self.scenario).to_string();
            return;
        }
        if tb.len() >= 11 && eq_ignore_ascii_case(&tb[..11], b"PATH GROUP:") {
            self.cur_pg = t[11..].trim_start().split_whitespace().next().unwrap_or("reg2reg").to_string();
            return;
        }
        if tb.len() >= 10 && eq_ignore_ascii_case(&tb[..10], b"PATH TYPE:") {
            self.cur_ct = t[10..].trim_start().split_whitespace().next().unwrap_or("setup").to_string();
            return;
        }
        if tb.len() >= 17 && eq_ignore_ascii_case(&tb[..17], b"CLOCK UNCERTAINTY") {
            let (first, _) = parse_last_two_floats(&t[17..]);
            if let Some(v) = first {
                self.cur_unc = to_ps(v, self.is_ns);
            }
            return;
        }
        if tb.len() >= 29 && eq_ignore_ascii_case(&tb[..29], b"CLOCK RECONVERGENCE PESSIMISM") {
            let (first, _) = parse_last_two_floats(&t[29..]);
            if let Some(v) = first {
                self.cur_crpr = to_ps(v, self.is_ns);
            }
            return;
        }
        if tb.len() >= 17 && eq_ignore_ascii_case(&tb[..17], b"DATA ARRIVAL TIME") {
            if !self.cur_arr_set {
                let (_, last) = parse_last_two_floats(&t[17..]);
                if let Some(v) = last {
                    self.cur_arr = to_ps(v, self.is_ns);
                    self.cur_arr_set = true;
                }
                self.section = PtSection::CaptureClock;
                self.pending_wrapped = None;
            }
            return;
        }
        if tb.len() >= 18 && eq_ignore_ascii_case(&tb[..18], b"DATA REQUIRED TIME") {
            let (_, last) = parse_last_two_floats(&t[18..]);
            if let Some(v) = last {
                self.cur_req = to_ps(v, self.is_ns);
            }
            self.section = PtSection::None;
            self.pending_wrapped = None;
            return;
        }
        if tb.len() >= 6 && eq_ignore_ascii_case(&tb[..5], b"SLACK") && tb[5].is_ascii_whitespace() {
            if let Some(rp) = t.find(')') {
                let inside_up = t[..rp].to_ascii_uppercase();
                if inside_up.contains("(VIOLATED") || inside_up.contains("(MET") {
                    let (_, last) = parse_last_two_floats(&t[rp + 1..]);
                    if let Some(v) = last {
                        self.cur_slack = Some(to_ps(v, self.is_ns));
                        self.flush_current();
                    }
                }
            }
            return;
        }
        if line.contains("Point") && line.contains("Incr") && line.contains("Path") {
            self.col_layout = PtColumnLayout::from_header(line);
            self.section = PtSection::LaunchClock;
            self.pending_wrapped = None;
            return;
        }
        if self.section == PtSection::None {
            return;
        }

        // Special PrimeTime summary lines inside clock/data sections
        if tb.len() >= 6 && eq_ignore_ascii_case(&tb[..6], b"CLOCK ") {
            let low = t.to_ascii_lowercase();
            if low.contains("(rise edge)") || low.contains("(fall edge)") {
                let (_, last) = parse_last_two_floats(t);
                if let Some(v) = last {
                    let ps = to_ps(v, self.is_ns);
                    if self.section == PtSection::LaunchClock {
                        self.launch_edge_ps = Some(ps);
                        self.saw_clock_header = true;
                    } else if self.section == PtSection::CaptureClock {
                        self.capture_edge_ps = Some(ps);
                    }
                }
                self.pending_wrapped = None;
                return;
            }
            if low.starts_with("clock network delay") {
                let (incr_opt, _) = parse_last_two_floats(t);
                if let Some(v) = incr_opt {
                    let ps = to_ps(v, self.is_ns);
                    if self.section == PtSection::LaunchClock {
                        if ps != 0.0 || self.launch_net_dly_ps.is_none() {
                            self.launch_net_dly_ps = Some(ps);
                        }
                        self.saw_clock_header = true;
                    } else if self.section == PtSection::CaptureClock {
                        if ps != 0.0 || self.capture_net_dly_ps.is_none() {
                            self.capture_net_dly_ps = Some(ps);
                        }
                    }
                }
                self.pending_wrapped = None;
                return;
            }
            if low.starts_with("clock source latency") || low.starts_with("clock gating") {
                self.pending_wrapped = None;
                return;
            }
        }
        if tb.len() >= 20 && eq_ignore_ascii_case(&tb[..20], b"INPUT EXTERNAL DELAY") {
            if self.section == PtSection::LaunchClock {
                self.section = PtSection::Data;
            }
            self.pending_wrapped = None;
            return;
        }
        if tb.len() >= 8 && eq_ignore_ascii_case(&tb[..8], b"LIBRARY ") {
            self.pending_wrapped = None;
            return;
        }

        // Parse stage line (either single-line `-nosplit` or 80-col wrapped continuation)
        let mut parsed_stage: Option<(String, String, f64, f64, f64, f64, u32, bool)> = None;
        if let Some((wp_pin, wp_ref)) = self.pending_wrapped.take() {
            let is_net = wp_ref.eq_ignore_ascii_case("net");
            if let Some((incr_ps, arr_ps, tran_ps, cap_ff, fo, rising)) =
                parse_stage_numbers(line, lead_ws, is_net, &self.col_layout, self.is_ns, self.cap_is_pf)
            {
                parsed_stage = Some((wp_pin, wp_ref, incr_ps, arr_ps, tran_ps, cap_ff, fo, rising));
            }
        }
        if parsed_stage.is_none() {
            if let Some(lp) = t.find('(') {
                if let Some(rp_rel) = t[lp + 1..].find(')') {
                    let pin = t[..lp].trim();
                    if is_valid_pt_pin_str(pin) {
                        let ref_raw = t[lp + 1..lp + 1 + rp_rel].trim();
                        let tail_offset = lead_ws + lp + 2 + rp_rel;
                        let is_net = ref_raw.eq_ignore_ascii_case("net");
                        if let Some((incr_ps, arr_ps, tran_ps, cap_ff, fo, rising)) =
                            parse_stage_numbers(line, tail_offset, is_net, &self.col_layout, self.is_ns, self.cap_is_pf)
                        {
                            parsed_stage = Some((
                                pin.to_string(),
                                ref_raw.to_string(),
                                incr_ps,
                                arr_ps,
                                tran_ps,
                                cap_ff,
                                fo,
                                rising,
                            ));
                        } else if line[tail_offset..].trim().is_empty() {
                            self.pending_wrapped = Some((pin.to_string(), ref_raw.to_string()));
                        }
                    }
                }
            }
        }

        if let Some((pin, ref_raw, incr_ps, arr_ps, tran_ps, cap_ff, fo, is_rising)) = parsed_stage {
            let is_net = ref_raw.eq_ignore_ascii_case("net");
            // Determine LaunchClock -> Data transition
            let (is_clk, is_cap_clk) = match self.section {
                PtSection::LaunchClock => {
                    if !self.cur_sp.is_empty() && pin_matches_instance(&pin, &self.cur_sp) {
                        if !self.seen_sp_ck && is_clock_leaf_pin(&pin) {
                            self.seen_sp_ck = true;
                            self.launch_ck_arr_ps = Some(arr_ps);
                            (true, false)
                        } else {
                            self.section = PtSection::Data;
                            (false, false)
                        }
                    } else if self.seen_sp_ck {
                        self.section = PtSection::Data;
                        (false, false)
                    } else {
                        (true, false)
                    }
                }
                PtSection::Data => (false, false),
                PtSection::CaptureClock => {
                    if !is_net {
                        self.capture_ck_arr_ps = Some(arr_ps);
                    }
                    (true, true)
                }
                PtSection::None => return,
            };

            self.cur_stages.push(RsStage {
                pin,
                cell_ref: if is_net { String::new() } else { ref_raw },
                cell_delay_ps: if is_net { 0.0 } else { incr_ps },
                net_delay_ps: if is_net { incr_ps } else { 0.0 },
                arrival_ps: arr_ps,
                tran_ps,
                cap_ff,
                fanout: fo,
                is_clock_path: is_clk,
                is_rising,
                x_um: None,
                y_um: None,
                is_capture_clock: is_cap_clk,
                is_common_point: false,
            });
        }
    }

    fn into_results(mut self) -> (Vec<EpTuple>, Vec<RsTrace>) {
        self.flush_current();
        (self.endpoints, self.traces)
    }
}

fn parse_report_timing_internal(
    text: &str,
    scenario: &str,
    default_check_type: &str,
    time_unit: &str,
    cap_unit: &str,
    max_traces: usize,
) -> (Vec<EpTuple>, Vec<RsTrace>) {
    let mut parser = PtReportParser::new(scenario, default_check_type, time_unit, cap_unit, max_traces);
    for line in text.lines() {
        parser.feed_line(line);
    }
    parser.into_results()
}

fn format_sta_size_limit_err(is_gz: bool, max_bytes: u64) -> String {
    let prefix = if is_gz { "Decompressed" } else { "Input" };
    let mib = max_bytes / (1024 * 1024);
    if mib > 0 {
        format!("{prefix} STA report exceeds size limit ({mib} MiB).")
    } else {
        format!("{prefix} STA report exceeds size limit ({max_bytes} bytes).")
    }
}

struct BoundedRead<R> {
    inner: R,
    read_bytes: u64,
    max_bytes: u64,
    is_gz: bool,
}

impl<R> BoundedRead<R> {
    fn new(inner: R, max_bytes: u64, is_gz: bool) -> Self {
        Self {
            inner,
            read_bytes: 0,
            max_bytes,
            is_gz,
        }
    }
}

impl<R: Read> Read for BoundedRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read_bytes = self.read_bytes.saturating_add(n as u64);
        if self.read_bytes > self.max_bytes {
            return Err(std::io::Error::new(
                ErrorKind::InvalidData,
                format_sta_size_limit_err(self.is_gz, self.max_bytes),
            ));
        }
        Ok(n)
    }
}

fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_line_bytes: usize,
    is_gz: bool,
) -> Result<usize, String> {
    buf.clear();
    loop {
        let available = reader.fill_buf().map_err(|e| {
            let msg = e.to_string();
            if e.kind() == ErrorKind::InvalidData && msg.contains("size limit") {
                msg
            } else if is_gz {
                format!("gzip decode error: {msg}")
            } else {
                format!("STA report read error: {msg}")
            }
        })?;
        if available.is_empty() {
            return Ok(buf.len());
        }
        if let Some(nl_pos) = memchr::memchr(b'\n', available) {
            let take_len = nl_pos + 1;
            if buf.len().saturating_add(take_len) > max_line_bytes {
                return Err(format!(
                    "STA report physical line exceeds size limit ({max_line_bytes} bytes)."
                ));
            }
            buf.extend_from_slice(&available[..take_len]);
            reader.consume(take_len);
            return Ok(buf.len());
        }
        let avail_len = available.len();
        if buf.len().saturating_add(avail_len) > max_line_bytes {
            return Err(format!(
                "STA report physical line exceeds size limit ({max_line_bytes} bytes)."
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(avail_len);
    }
}

fn parse_report_timing_from_bufread<R: BufRead>(
    mut reader: R,
    is_gz: bool,
    scenario: &str,
    default_check_type: &str,
    time_unit: &str,
    cap_unit: &str,
    max_traces: usize,
) -> Result<(Vec<EpTuple>, Vec<RsTrace>), String> {
    let mut parser = PtReportParser::new(scenario, default_check_type, time_unit, cap_unit, max_traces);
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut first_line = true;
    loop {
        let n = read_line_bounded(&mut reader, &mut line_buf, MAX_STA_REPORT_LINE_BYTES, is_gz)?;
        if n == 0 {
            break;
        }
        let mut slice = line_buf.as_slice();
        if first_line {
            first_line = false;
            if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
                slice = &slice[3..];
            }
        }
        if slice.ends_with(b"\n") {
            slice = &slice[..slice.len() - 1];
            if slice.ends_with(b"\r") {
                slice = &slice[..slice.len() - 1];
            }
        }
        match std::str::from_utf8(slice) {
            Ok(s) => parser.feed_line(s),
            Err(_) => {
                let owned_line = String::from_utf8_lossy(slice);
                parser.feed_line(&owned_line);
            }
        }
    }
    Ok(parser.into_results())
}

enum StaBatchPayload {
    Bytes(Vec<u8>),
    Path(PathBuf),
}

fn parse_sta_batch_payload(
    payload: &StaBatchPayload,
    scenario: &str,
    default_check_type: &str,
    time_unit: &str,
    cap_unit: &str,
    max_traces: usize,
    max_report_bytes: u64,
) -> Result<(Vec<EpTuple>, Vec<RsTrace>), String> {
    match payload {
        StaBatchPayload::Bytes(data) => {
            let is_gz = data.len() >= 2 && data[0] == 0x1F && data[1] == 0x8B;
            if is_gz {
                let dec = MultiGzDecoder::new(Cursor::new(data.as_slice()));
                let bounded = BoundedRead::new(dec, max_report_bytes, true);
                let br = BufReader::with_capacity(STA_STREAM_BUF_BYTES, bounded);
                parse_report_timing_from_bufread(
                    br,
                    true,
                    scenario,
                    default_check_type,
                    time_unit,
                    cap_unit,
                    max_traces,
                )
            } else {
                if (data.len() as u64) > max_report_bytes {
                    return Err(format_sta_size_limit_err(false, max_report_bytes));
                }
                let br = BufReader::with_capacity(STA_STREAM_BUF_BYTES, Cursor::new(data.as_slice()));
                parse_report_timing_from_bufread(
                    br,
                    false,
                    scenario,
                    default_check_type,
                    time_unit,
                    cap_unit,
                    max_traces,
                )
            }
        }
        StaBatchPayload::Path(path) => {
            let mut file = File::open(path)
                .map_err(|e| format!("Failed to open STA report {}: {e}", path.display()))?;
            let file_len = file.metadata().ok().map(|m| m.len());
            let mut head = [0u8; 2];
            let mut head_len = 0usize;
            while head_len < 2 {
                let n = file
                    .read(&mut head[head_len..])
                    .map_err(|e| format!("Failed to read STA report {}: {e}", path.display()))?;
                if n == 0 {
                    break;
                }
                head_len += n;
            }
            let is_gz = head_len == 2 && head[0] == 0x1F && head[1] == 0x8B;
            if !is_gz {
                if let Some(len) = file_len {
                    if len > max_report_bytes {
                        return Err(format_sta_size_limit_err(false, max_report_bytes));
                    }
                }
            }
            let chained = Cursor::new(head[..head_len].to_vec()).chain(file);
            if is_gz {
                let dec = MultiGzDecoder::new(BufReader::with_capacity(STA_STREAM_BUF_BYTES, chained));
                let bounded = BoundedRead::new(dec, max_report_bytes, true);
                let br = BufReader::with_capacity(STA_STREAM_BUF_BYTES, bounded);
                parse_report_timing_from_bufread(
                    br,
                    true,
                    scenario,
                    default_check_type,
                    time_unit,
                    cap_unit,
                    max_traces,
                )
            } else {
                let bounded = BoundedRead::new(chained, max_report_bytes, false);
                let br = BufReader::with_capacity(STA_STREAM_BUF_BYTES, bounded);
                parse_report_timing_from_bufread(
                    br,
                    false,
                    scenario,
                    default_check_type,
                    time_unit,
                    cap_unit,
                    max_traces,
                )
            }
        }
    }
}

/// Fast Rust parser for native PrimeTime / Tempus / Innovus `report_timing` text.
/// Parses all 3 sections (`Launch Clock`, `Data`, `Capture Clock`), detects CRPR common clock
/// divergence pin, computes `skew_ps`, and handles `-nets -input_pins -transition_time -capacitance`.
#[pyfunction]
#[pyo3(signature = (text, scenario, time_unit, max_traces, cap_unit="", default_check_type=""))]
pub fn parse_native_report_timing_rs<'py>(
    py: Python<'py>,
    text: &str,
    scenario: &str,
    time_unit: &str,
    max_traces: usize,
    cap_unit: &str,
    default_check_type: &str,
) -> PyResult<(Py<PyList>, Py<PyList>)> {
    let (eps, trs) = py.allow_threads(|| {
        parse_report_timing_internal(text, scenario, default_check_type, time_unit, cap_unit, max_traces)
    });

    let py_eps = PyList::empty(py);
    for e in eps {
        py_eps.append(ep_to_py_tuple(py, e)?)?;
    }
    let py_trs = PyList::empty(py);
    for t in trs {
        py_trs.append(trace_to_py_tuple(py, t)?)?;
    }
    Ok((py_eps.unbind(), py_trs.unbind()))
}

/// Rayon multi-core parallel streaming batch parser for MCMM STA reports (`.rpt` or `.rpt.gz`).
/// Input items: list of `(scenario, default_check_type, time_unit, cap_unit, bytes_or_path)`.
/// Streams gzip decompression line-by-line (~64 KiB buffer per thread) across all scenarios in
/// parallel, returning merged `(endpoints, traces)` without materializing decompressed text in RAM.
/// `max_report_bytes=0` uses the default 8 GiB per-report streaming ceiling.
#[pyfunction]
#[pyo3(signature = (items, max_traces_per_file, num_threads, max_report_bytes=DEFAULT_MAX_STA_REPORT_BYTES))]
pub fn parse_atlas_sta_batch_rs<'py>(
    py: Python<'py>,
    items: &Bound<'py, PyList>,
    max_traces_per_file: usize,
    num_threads: usize,
    max_report_bytes: u64,
) -> PyResult<(Py<PyList>, Py<PyList>)> {
    let eff_max_bytes = if max_report_bytes == 0 {
        DEFAULT_MAX_STA_REPORT_BYTES
    } else {
        max_report_bytes
    };
    let mut owned: Vec<(String, String, String, String, StaBatchPayload)> = Vec::with_capacity(items.len());
    for item in items.iter() {
        let sc = item.get_item(0)?.extract::<String>()?;
        let ct = item.get_item(1)?.extract::<String>()?;
        let tu = item.get_item(2)?.extract::<String>()?;
        let cu = item.get_item(3)?.extract::<String>()?;
        let raw_obj = item.get_item(4)?;
        let payload = if raw_obj.is_instance_of::<PyBytes>() || raw_obj.is_instance_of::<PyByteArray>() {
            StaBatchPayload::Bytes(raw_obj.extract::<Vec<u8>>()?)
        } else {
            StaBatchPayload::Path(raw_obj.extract::<PathBuf>()?)
        };
        owned.push((sc, ct, tu, cu, payload));
    }

    let (all_eps, all_trs) = py
        .allow_threads(|| -> Result<(Vec<EpTuple>, Vec<RsTrace>), String> {
            let parse_one = |entry: &(String, String, String, String, StaBatchPayload)| -> Result<(Vec<EpTuple>, Vec<RsTrace>), String> {
                parse_sta_batch_payload(
                    &entry.4,
                    &entry.0,
                    &entry.1,
                    &entry.2,
                    &entry.3,
                    max_traces_per_file,
                    eff_max_bytes,
                )
            };
            let eff = if num_threads == 0 {
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
            } else {
                num_threads.clamp(1, 32)
            };
            let results: Result<Vec<(Vec<EpTuple>, Vec<RsTrace>)>, String> = if eff <= 1 || owned.len() <= 1 {
                owned.iter().map(parse_one).collect()
            } else {
                let pool = build_pool(eff)?;
                pool.install(|| owned.par_iter().map(parse_one).collect())
            };
            let per_file = results?;
            let total_ep: usize = per_file.iter().map(|(e, _)| e.len()).sum();
            let total_tr: usize = per_file.iter().map(|(_, t)| t.len()).sum();
            let mut merged_eps = Vec::with_capacity(total_ep);
            let mut merged_trs = Vec::with_capacity(total_tr);
            for (eps, trs) in per_file {
                let base_ep = merged_eps.len();
                merged_eps.extend(eps);
                for (ei, stages) in trs {
                    merged_trs.push((base_ep + ei, stages));
                }
            }
            Ok((merged_eps, merged_trs))
        })
        .map_err(PyValueError::new_err)?;

    let py_eps = PyList::empty(py);
    for e in all_eps {
        py_eps.append(ep_to_py_tuple(py, e)?)?;
    }
    let py_trs = PyList::empty(py);
    for t in all_trs {
        py_trs.append(trace_to_py_tuple(py, t)?)?;
    }
    Ok((py_eps.unbind(), py_trs.unbind()))
}

/// Strict RFC-8259 JSON object validator that extracts top-level integer `"schema"` field.
fn validate_datim_meta_json_schema(s: &str) -> Result<Option<i64>, String> {
    let b = s.as_bytes();
    let n = b.len();
    let mut p = 0usize;

    fn skip_ws(b: &[u8], p: &mut usize) {
        while *p < b.len() && matches!(b[*p], b' ' | b'\t' | b'\r' | b'\n') {
            *p += 1;
        }
    }

    fn parse_str<'a>(s: &'a str, b: &[u8], p: &mut usize) -> Result<&'a str, String> {
        if *p >= b.len() || b[*p] != b'"' {
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
        *p += 1;
        let start = *p;
        while *p < b.len() {
            let c = b[*p];
            if c == b'"' {
                let out = &s[start..*p];
                *p += 1;
                return Ok(out);
            }
            if c == b'\\' {
                *p += 1;
                if *p >= b.len() {
                    return Err("Corrupt DATIM1 metadata JSON.".to_string());
                }
                match b[*p] {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *p += 1,
                    b'u' => {
                        if *p + 5 > b.len() || !b[*p + 1..*p + 5].iter().all(|h| h.is_ascii_hexdigit()) {
                            return Err("Corrupt DATIM1 metadata JSON.".to_string());
                        }
                        *p += 5;
                    }
                    _ => return Err("Corrupt DATIM1 metadata JSON.".to_string()),
                }
            } else if c < 0x20 {
                return Err("Corrupt DATIM1 metadata JSON.".to_string());
            } else {
                *p += 1;
            }
        }
        Err("Corrupt DATIM1 metadata JSON.".to_string())
    }

    fn parse_num_int(s: &str, b: &[u8], p: &mut usize) -> Result<Option<i64>, String> {
        let start = *p;
        if *p < b.len() && b[*p] == b'-' {
            *p += 1;
        }
        if *p >= b.len() {
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
        if b[*p] == b'0' {
            *p += 1;
        } else if b[*p].is_ascii_digit() {
            while *p < b.len() && b[*p].is_ascii_digit() {
                *p += 1;
            }
        } else {
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
        let mut is_int = true;
        if *p < b.len() && b[*p] == b'.' {
            is_int = false;
            *p += 1;
            let fs = *p;
            while *p < b.len() && b[*p].is_ascii_digit() {
                *p += 1;
            }
            if *p == fs {
                return Err("Corrupt DATIM1 metadata JSON.".to_string());
            }
        }
        if *p < b.len() && (b[*p] == b'e' || b[*p] == b'E') {
            is_int = false;
            *p += 1;
            if *p < b.len() && (b[*p] == b'+' || b[*p] == b'-') {
                *p += 1;
            }
            let es = *p;
            while *p < b.len() && b[*p].is_ascii_digit() {
                *p += 1;
            }
            if *p == es {
                return Err("Corrupt DATIM1 metadata JSON.".to_string());
            }
        }
        if is_int {
            Ok(s[start..*p].parse::<i64>().ok())
        } else {
            Ok(None)
        }
    }

    fn parse_val(s: &str, b: &[u8], p: &mut usize, depth: usize) -> Result<Option<i64>, String> {
        if depth > 64 {
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
        skip_ws(b, p);
        if *p >= b.len() {
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
        match b[*p] {
            b'"' => {
                parse_str(s, b, p)?;
                Ok(None)
            }
            b'{' => {
                *p += 1;
                skip_ws(b, p);
                if *p < b.len() && b[*p] == b'}' {
                    *p += 1;
                    return Ok(None);
                }
                loop {
                    skip_ws(b, p);
                    parse_str(s, b, p)?;
                    skip_ws(b, p);
                    if *p >= b.len() || b[*p] != b':' {
                        return Err("Corrupt DATIM1 metadata JSON.".to_string());
                    }
                    *p += 1;
                    parse_val(s, b, p, depth + 1)?;
                    skip_ws(b, p);
                    if *p < b.len() && b[*p] == b',' {
                        *p += 1;
                        continue;
                    }
                    if *p < b.len() && b[*p] == b'}' {
                        *p += 1;
                        return Ok(None);
                    }
                    return Err("Corrupt DATIM1 metadata JSON.".to_string());
                }
            }
            b'[' => {
                *p += 1;
                skip_ws(b, p);
                if *p < b.len() && b[*p] == b']' {
                    *p += 1;
                    return Ok(None);
                }
                loop {
                    parse_val(s, b, p, depth + 1)?;
                    skip_ws(b, p);
                    if *p < b.len() && b[*p] == b',' {
                        *p += 1;
                        continue;
                    }
                    if *p < b.len() && b[*p] == b']' {
                        *p += 1;
                        return Ok(None);
                    }
                    return Err("Corrupt DATIM1 metadata JSON.".to_string());
                }
            }
            b't' => {
                if b[*p..].starts_with(b"true") {
                    *p += 4;
                    Ok(None)
                } else {
                    Err("Corrupt DATIM1 metadata JSON.".to_string())
                }
            }
            b'f' => {
                if b[*p..].starts_with(b"false") {
                    *p += 5;
                    Ok(None)
                } else {
                    Err("Corrupt DATIM1 metadata JSON.".to_string())
                }
            }
            b'n' => {
                if b[*p..].starts_with(b"null") {
                    *p += 4;
                    Ok(None)
                } else {
                    Err("Corrupt DATIM1 metadata JSON.".to_string())
                }
            }
            b'-' | b'0'..=b'9' => parse_num_int(s, b, p),
            _ => Err("Corrupt DATIM1 metadata JSON.".to_string()),
        }
    }

    skip_ws(b, &mut p);
    if p >= n || b[p] != b'{' {
        return Err("Corrupt DATIM1 metadata JSON.".to_string());
    }
    p += 1;
    skip_ws(b, &mut p);
    let mut schema_val: Option<i64> = None;
    if p < n && b[p] == b'}' {
        p += 1;
    } else {
        loop {
            skip_ws(b, &mut p);
            let k = parse_str(s, b, &mut p)?;
            skip_ws(b, &mut p);
            if p >= n || b[p] != b':' {
                return Err("Corrupt DATIM1 metadata JSON.".to_string());
            }
            p += 1;
            let v_int = parse_val(s, b, &mut p, 1)?;
            if k == "schema" {
                schema_val = v_int;
            }
            skip_ws(b, &mut p);
            if p < n && b[p] == b',' {
                p += 1;
                continue;
            }
            if p < n && b[p] == b'}' {
                p += 1;
                break;
            }
            return Err("Corrupt DATIM1 metadata JSON.".to_string());
        }
    }
    skip_ws(b, &mut p);
    if p != n {
        return Err("Corrupt DATIM1 metadata JSON.".to_string());
    }
    Ok(schema_val)
}

/// Rayon-parallel `DATIM1` header + gzip stream integrity validator for `ingest_timing_cas_chunks_batch`.
/// Returns `Vec<usize>` (`uncompressed_bytes` per chunk), raising `ValueError` on any invalid/corrupt chunk.
#[pyfunction]
#[pyo3(signature = (chunks, max_uncompressed, num_threads))]
pub fn validate_timing_pack_headers_batch_rs(
    py: Python<'_>,
    chunks: Vec<Py<PyBytes>>,
    max_uncompressed: usize,
    num_threads: usize,
) -> PyResult<Vec<usize>> {
    if chunks.is_empty() {
        return Ok(Vec::new());
    }
    let owned: Vec<Vec<u8>> = chunks.iter().map(|b| b.as_bytes(py).to_vec()).collect();
    let res = py.allow_threads(|| -> Result<Vec<usize>, String> {
        let check_one = |data: &Vec<u8>| -> Result<usize, String> {
            if data.len() < 16 || &data[0..8] != b"DATIM1\x00\x01" {
                return Err("Invalid DATIM1 binary header.".to_string());
            }
            let kind = data[8];
            let codec = data[9];
            let flags = u16::from_le_bytes([data[10], data[11]]);
            let declared_len = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
            if kind != 1 && kind != 2 && kind != 3 {
                return Err("Unsupported DATIM1 pack kind.".to_string());
            }
            if codec != 1 || flags != 0 {
                return Err("Unsupported DATIM1 codec or flags.".to_string());
            }
            if declared_len <= 4 || declared_len > max_uncompressed {
                return Err("Invalid DATIM1 declared uncompressed size.".to_string());
            }
            let mut dec = flate2::bufread::GzDecoder::new(std::io::Cursor::new(&data[16..]));
            let mut raw = Vec::with_capacity(declared_len.min(4 * 1024 * 1024));
            let mut buf = [0u8; 65536];
            loop {
                let n = std::io::Read::read(&mut dec, &mut buf)
                    .map_err(|e| format!("Corrupt DATIM1 gzip stream: {e}"))?;
                if n == 0 {
                    break;
                }
                if raw.len() + n > declared_len {
                    return Err("Corrupt or oversized DATIM1 gzip stream.".to_string());
                }
                raw.extend_from_slice(&buf[..n]);
            }
            if raw.len() != declared_len {
                return Err("Corrupt or oversized DATIM1 gzip stream.".to_string());
            }
            if (dec.into_inner().position() as usize) != data.len() - 16 {
                return Err("Trailing garbage bytes after DATIM1 gzip stream.".to_string());
            }
            let meta_len = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
            if meta_len > raw.len().saturating_sub(4) {
                return Err("Truncated DATIM1 metadata header.".to_string());
            }
            let meta_str = std::str::from_utf8(&raw[4..4 + meta_len])
                .map_err(|_| "Corrupt DATIM1 metadata JSON.".to_string())?;
            let schema_v = validate_datim_meta_json_schema(meta_str)?;
            if schema_v != Some(1) {
                return Err("Unsupported DATIM1 schema version.".to_string());
            }
            Ok(declared_len)
        };
        let eff = if num_threads == 0 {
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(16)
        } else {
            num_threads.clamp(1, 32)
        };
        if eff <= 1 || owned.len() <= 1 {
            owned.iter().map(check_one).collect()
        } else {
            let pool = build_pool(eff)?;
            pool.install(|| owned.par_iter().map(check_one).collect())
        }
    });
    res.map_err(PyValueError::new_err)
}
