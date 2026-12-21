use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyList, PyTuple};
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
    traces: &[TraceTuple],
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
            for v in [st.2, st.3, st.4, st.5, st.6] {
                if !v.is_finite() || v.abs() > MAX_ABS_PS {
                    return Err("Timing trace stage contains non-finite or out-of-range numeric value.".to_string());
                }
            }
            if let Some(x) = st.10 {
                if !x.is_finite() || x.abs() > 1.0e12 {
                    return Err("Timing trace coordinate x_um is non-finite or out of range.".to_string());
                }
            }
            if let Some(y) = st.11 {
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

/// Stage tuple:
/// (pin, cell_ref, cell_delay_ps, net_delay_ps, arrival_ps, tran_ps, cap_ff, fanout, is_clock_path, is_rising, x_um, y_um)
pub type StageTuple = (
    String,
    String,
    f64,
    f64,
    f64,
    f64,
    f64,
    u32,
    bool,
    bool,
    Option<f64>,
    Option<f64>,
);

/// Trace tuple: `(endpoint_index, stages)`
pub type TraceTuple = (usize, Vec<StageTuple>);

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
    traces: &[(usize, &[StageTuple])],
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
            st_pins.push(st.0.as_bytes());
            st_refs.push(if st.1.is_empty() { 0 } else { intern_str(&mut cell_refs, &mut ref_map, &st.1) + 1 });
            let has_xy = st.10.is_some() && st.11.is_some();
            let fl = (if st.8 { 1u8 } else { 0 })
                | (if has_xy { 2u8 } else { 0 })
                | (if st.9 { 4u8 } else { 0 });
            st_flags.push(fl);
            st_cdly.push(ps_to_i(st.2));
            st_ndly.push(ps_to_i(st.3));
            st_arr.push(ps_to_i(st.4));
            st_tran.push(ps_to_i(st.5).max(0) as u64);
            st_cap.push(ff_to_i(st.6));
            st_fo.push(st.7 as u64);
            if let (Some(x), Some(y)) = (st.10, st.11) {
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

/// Fast Rust `DATIM1` v1 encoder (exact binary match with `common/timing/binary_pack.py`).
#[pyfunction]
#[pyo3(signature = (endpoints, traces, compress_level))]
pub fn encode_timing_pack_v1_rs<'py>(
    py: Python<'py>,
    endpoints: &Bound<'py, PyList>,
    traces: Vec<TraceTuple>,
    compress_level: u32,
) -> PyResult<Py<PyBytes>> {
    let endpoints = extract_endpoints_py(endpoints)?;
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
            let remapped: Vec<(usize, &[StageTuple])> = traces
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
#[pyfunction]
#[pyo3(signature = (endpoints, traces, compress_level, num_threads))]
pub fn build_timing_pack_v2_cdc_rs<'py>(
    py: Python<'py>,
    endpoints: &Bound<'py, PyList>,
    traces: Vec<TraceTuple>,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<Py<PyList>> {
    let endpoints = extract_endpoints_py(endpoints)?;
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
                let remapped: Vec<(usize, &[StageTuple])> = traces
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

            let pool = build_pool(num_threads.max(1).min(16))?;
            pool.install(|| {
                plans
                    .par_iter()
                    .map(|pl| {
                        let mut sub_eps: Vec<&EpTuple> = Vec::with_capacity(pl.ep_indices.len());
                        let mut sub_traces: Vec<(usize, &[StageTuple])> = Vec::new();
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
            let has_slack_ps = headers.iter().any(|h| h == "slack_ps");
            let idx_slack = find_col(&["slack_ps", "slack"]);
            let idx_arr = find_col(&["arrival_ps", "arrival"]);
            let idx_req = find_col(&["required_ps", "required"]);
            let idx_cdly = find_col(&["cell_delay_ps", "cell_delay"]);
            let idx_ndly = find_col(&["net_delay_ps", "net_delay"]);
            let idx_skew = find_col(&["skew_ps", "skew"]);
            let idx_unc = find_col(&["uncertainty_ps", "uncertainty"]);
            let idx_crpr = find_col(&["crpr_ps", "crpr"]);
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
                    to_ps(parse_opt_f64_str(get_s(idx_slack))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_arr))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_req))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_cdly))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_ndly))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_skew))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_unc))?, is_ns),
                    to_ps(parse_opt_f64_str(get_s(idx_crpr))?, is_ns),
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

/// Fast Rust parser for native PrimeTime / Tempus / Innovus `report_timing` text.
#[pyfunction]
#[pyo3(signature = (text, scenario, time_unit, max_traces))]
pub fn parse_native_report_timing_rs<'py>(
    py: Python<'py>,
    text: &str,
    scenario: &str,
    time_unit: &str,
    max_traces: usize,
) -> PyResult<(Py<PyList>, Py<PyList>)> {
    let (eps, trs) = py.allow_threads(|| {
        let is_ns = time_unit.eq_ignore_ascii_case("ns");
        let mut endpoints: Vec<EpTuple> = Vec::new();
        let mut traces: Vec<TraceTuple> = Vec::new();

        let mut active = false;
        let mut cur_sc = String::new();
        let mut cur_sp = String::new();
        let mut cur_ep = String::new();
        let mut cur_lclk = String::new();
        let mut cur_cclk = String::new();
        let mut cur_pg = String::new();
        let mut cur_ct = String::new();
        let mut cur_slack: Option<f64> = None;
        let mut cur_arr = 0.0f64;
        let mut cur_req = 0.0f64;
        let mut cur_unc = 0.0f64;
        let mut cur_crpr = 0.0f64;
        let mut cur_stages: Vec<StageTuple> = Vec::new();
        let mut in_data = false;

        let finish = |active: &mut bool,
                      cur_sc: &mut String,
                      cur_sp: &mut String,
                      cur_ep: &mut String,
                      cur_lclk: &mut String,
                      cur_cclk: &mut String,
                      cur_pg: &mut String,
                      cur_ct: &mut String,
                      cur_slack: &mut Option<f64>,
                      cur_arr: &mut f64,
                      cur_req: &mut f64,
                      cur_unc: &mut f64,
                      cur_crpr: &mut f64,
                      cur_stages: &mut Vec<StageTuple>,
                      in_data: &mut bool,
                      endpoints: &mut Vec<EpTuple>,
                      traces: &mut Vec<TraceTuple>| {
            if *active && !cur_ep.is_empty() {
                if let Some(slk) = *cur_slack {
                    let mut cell_sum = 0.0f64;
                    let mut net_sum = 0.0f64;
                    let mut depth = 0u32;
                    for st in cur_stages.iter() {
                        if !st.8 {
                            cell_sum += st.2;
                            net_sum += st.3;
                            if !st.1.is_empty() {
                                depth += 1;
                            }
                        }
                    }
                    let ep_idx = endpoints.len();
                    endpoints.push((
                        if cur_sc.is_empty() { scenario.to_string() } else { cur_sc.clone() },
                        norm_check_type(if cur_ct.is_empty() { "setup" } else { cur_ct.as_str() }).to_string(),
                        if cur_pg.is_empty() { "reg2reg".to_string() } else { cur_pg.clone() },
                        if cur_sp.is_empty() { "(input)".to_string() } else { cur_sp.clone() },
                        cur_ep.clone(),
                        cur_lclk.clone(),
                        cur_cclk.clone(),
                        slk,
                        *cur_arr,
                        *cur_req,
                        (cell_sum * 1000.0).round() / 1000.0,
                        (net_sum * 1000.0).round() / 1000.0,
                        0.0,
                        *cur_unc,
                        *cur_crpr,
                        depth,
                    ));
                    if !cur_stages.is_empty() && traces.len() < max_traces {
                        traces.push((ep_idx, std::mem::take(cur_stages)));
                    }
                }
            }
            *active = false;
            cur_sc.clear();
            cur_sp.clear();
            cur_ep.clear();
            cur_lclk.clear();
            cur_cclk.clear();
            cur_pg.clear();
            cur_ct.clear();
            *cur_slack = None;
            *cur_arr = 0.0;
            *cur_req = 0.0;
            *cur_unc = 0.0;
            *cur_crpr = 0.0;
            cur_stages.clear();
            *in_data = false;
        };

        for line in text.lines() {
            let t = line.trim_start();
            let tb = t.as_bytes();
            if tb.len() >= 11 && eq_ignore_ascii_case(&tb[..11], b"STARTPOINT:") {
                finish(
                    &mut active, &mut cur_sc, &mut cur_sp, &mut cur_ep, &mut cur_lclk,
                    &mut cur_cclk, &mut cur_pg, &mut cur_ct, &mut cur_slack, &mut cur_arr,
                    &mut cur_req, &mut cur_unc, &mut cur_crpr, &mut cur_stages, &mut in_data,
                    &mut endpoints, &mut traces,
                );
                active = true;
                cur_sc = scenario.to_string();
                let rest = t[11..].trim_start();
                cur_sp = rest.split_whitespace().next().unwrap_or("").to_string();
                cur_lclk = extract_clocked_by(rest);
                continue;
            }
            if !active {
                continue;
            }
            if tb.len() >= 9 && eq_ignore_ascii_case(&tb[..9], b"ENDPOINT:") {
                let rest = t[9..].trim_start();
                cur_ep = rest.split_whitespace().next().unwrap_or("").to_string();
                cur_cclk = extract_clocked_by(rest);
            } else if tb.len() >= 9 && eq_ignore_ascii_case(&tb[..9], b"SCENARIO:") {
                cur_sc = t[9..].trim_start().split_whitespace().next().unwrap_or(scenario).to_string();
            } else if tb.len() >= 11 && eq_ignore_ascii_case(&tb[..11], b"PATH GROUP:") {
                cur_pg = t[11..].trim_start().split_whitespace().next().unwrap_or("reg2reg").to_string();
            } else if tb.len() >= 10 && eq_ignore_ascii_case(&tb[..10], b"PATH TYPE:") {
                cur_ct = t[10..].trim_start().split_whitespace().next().unwrap_or("setup").to_string();
            } else if tb.len() >= 17 && eq_ignore_ascii_case(&tb[..17], b"CLOCK UNCERTAINTY") {
                if let Some(tok) = t[17..].split_whitespace().next() {
                    if let Some(v) = parse_finite_f64_ascii(tok.as_bytes()) {
                        cur_unc = to_ps(v, is_ns);
                    }
                }
            } else if tb.len() >= 29 && eq_ignore_ascii_case(&tb[..29], b"CLOCK RECONVERGENCE PESSIMISM") {
                if let Some(tok) = t[29..].split_whitespace().next() {
                    if let Some(v) = parse_finite_f64_ascii(tok.as_bytes()) {
                        cur_crpr = to_ps(v, is_ns);
                    }
                }
            } else if tb.len() >= 17 && eq_ignore_ascii_case(&tb[..17], b"DATA ARRIVAL TIME") {
                if let Some(tok) = t[17..].split_whitespace().next() {
                    if let Some(v) = parse_finite_f64_ascii(tok.as_bytes()) {
                        cur_arr = to_ps(v, is_ns);
                    }
                }
                in_data = false;
            } else if tb.len() >= 18 && eq_ignore_ascii_case(&tb[..18], b"DATA REQUIRED TIME") {
                if let Some(tok) = t[18..].split_whitespace().next() {
                    if let Some(v) = parse_finite_f64_ascii(tok.as_bytes()) {
                        cur_req = to_ps(v, is_ns);
                    }
                }
            } else if tb.len() >= 6 && eq_ignore_ascii_case(&tb[..5], b"SLACK") && tb[5].is_ascii_whitespace() {
                if let Some(rp) = t.find(')') {
                    let inside = &t[..rp];
                    let inside_up = inside.to_ascii_uppercase();
                    if inside_up.contains("(VIOLATED") || inside_up.contains("(MET") {
                        if let Some(tok) = t[rp + 1..].split_whitespace().next() {
                            if let Some(v) = parse_finite_f64_ascii(tok.as_bytes()) {
                                cur_slack = Some(to_ps(v, is_ns));
                                finish(
                                    &mut active, &mut cur_sc, &mut cur_sp, &mut cur_ep, &mut cur_lclk,
                                    &mut cur_cclk, &mut cur_pg, &mut cur_ct, &mut cur_slack, &mut cur_arr,
                                    &mut cur_req, &mut cur_unc, &mut cur_crpr, &mut cur_stages, &mut in_data,
                                    &mut endpoints, &mut traces,
                                );
                            }
                        }
                    }
                }
            } else if line.contains("Point") && line.contains("Incr") && line.contains("Path") {
                in_data = true;
            } else if in_data {
                // Stage line: `pin (cell_ref) [tran] incr path [r|f]`
                if let Some(lp) = t.find('(') {
                    if let Some(rp_rel) = t[lp + 1..].find(')') {
                        let pin = t[..lp].trim();
                        if is_valid_pt_pin_str(pin) {
                            let ref_raw = t[lp + 1..lp + 1 + rp_rel].trim();
                            let tail = t[lp + 2 + rp_rel..].trim();
                            let toks: Vec<&str> = tail.split_whitespace().collect();
                            if toks.len() >= 2 {
                                // Check optional edge token at end
                                let mut nums: Vec<f64> = Vec::with_capacity(4);
                                let mut is_rising = true;
                                for tok in &toks {
                                    if matches!(*tok, "r" | "R" | "f" | "F") {
                                        is_rising = !matches!(*tok, "f" | "F");
                                        break;
                                    }
                                    // Handle trailing edge attached like `1.23r`
                                    let b = tok.as_bytes();
                                    if b.len() >= 2 && matches!(b[b.len() - 1], b'r' | b'R' | b'f' | b'F') {
                                        if let Some(v) = parse_finite_f64_ascii(&b[..b.len() - 1]) {
                                            nums.push(v);
                                            is_rising = !matches!(b[b.len() - 1], b'f' | b'F');
                                            break;
                                        }
                                    }
                                    if let Some(v) = parse_finite_f64_ascii(b) {
                                        nums.push(v);
                                    } else {
                                        break;
                                    }
                                }
                                if nums.len() >= 2 {
                                    let (tran_v, incr_v, arr_v) = if nums.len() >= 3 {
                                        (nums[0], nums[1], nums[2])
                                    } else {
                                        (0.0, nums[0], nums[1])
                                    };
                                    let is_net = ref_raw.eq_ignore_ascii_case("net");
                                    let incr_ps = to_ps(incr_v, is_ns);
                                    cur_stages.push((
                                        pin.to_string(),
                                        if is_net { String::new() } else { ref_raw.to_string() },
                                        if is_net { 0.0 } else { incr_ps },
                                        if is_net { incr_ps } else { 0.0 },
                                        to_ps(arr_v, is_ns),
                                        to_ps(tran_v, is_ns).max(0.0),
                                        0.0,
                                        0,
                                        false,
                                        is_rising,
                                        None,
                                        None,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        finish(
            &mut active, &mut cur_sc, &mut cur_sp, &mut cur_ep, &mut cur_lclk,
            &mut cur_cclk, &mut cur_pg, &mut cur_ct, &mut cur_slack, &mut cur_arr,
            &mut cur_req, &mut cur_unc, &mut cur_crpr, &mut cur_stages, &mut in_data,
            &mut endpoints, &mut traces,
        );
        (endpoints, traces)
    });

    let py_eps = PyList::empty(py);
    for e in eps {
        py_eps.append(ep_to_py_tuple(py, e)?)?;
    }
    let py_trs = PyList::empty(py);
    for t in trs {
        py_trs.append(t)?;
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
