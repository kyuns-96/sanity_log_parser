use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyDict, PyList, PyTuple};
use pyo3::IntoPyObjectExt;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeSet;

use crate::sdc_rs::fnmatch_case;
use crate::util::{
    build_pool, point_in_polygon, point_in_polygon_ext, quantize_coord_u16_even, round_even,
    zlib_compress,
};

use super::classify::{is_placeholder_pin, is_scan_clock_leaf, norm_inst_key, role_name_to_id};
use super::{
    CtsNodeRow, CtsRouteRow, CtsSinkRow, CTS_NODE_FLAG_OUT_OF_BOUND, CTS_NODE_FLAG_RECONVERGENT,
    CTS_NODE_FLAG_SLEW_VIOL, CTS_NO_BOUND, CTS_NO_SKEW_GROUP, CTS_NO_SKEW_I16, CTS_NO_TIMING_I32,
    CTS_ROLE_ROOT, CTS_ROUTE_FLAG_LEAF, CTS_ROUTE_FLAG_NDR, CTS_ROUTE_FLAG_SHIELD,
    CTS_ROUTE_FLAG_TRUNK, CTS_SINK_FLAG_LATCH, CTS_SINK_FLAG_MACRO_CLK,
    CTS_SINK_FLAG_OUT_OF_BOUND, CTS_SINK_FLAG_SKEW_OUTLIER, CTS_SINK_FLAG_SLEW_VIOL,
};

// ---------------------------------------------------------------------------
// 1. Parallel Columnar CTS Block Encoder (`encode_cts_blocks_rs`)
// ---------------------------------------------------------------------------

fn encode_cts_nodes_one(rows: &[CtsNodeRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (4 * 4 + 7 * 2 + 3);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.5.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.6.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.7.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.8.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.9.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.10.to_le_bytes()); }
    for r in rows { raw.push(r.11); }
    for r in rows { raw.push(r.12); }
    for r in rows { raw.push(r.13); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_sinks_one(rows: &[CtsSinkRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (2 * 4 + 7 * 2 + 2);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.5.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.6.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.7.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.8.to_le_bytes()); }
    for r in rows { raw.push(r.9); }
    for r in rows { raw.push(r.10); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_routes_one(rows: &[CtsRouteRow], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = rows.len();
    let raw_len = 4 + n * (5 * 2 + 4);
    let mut raw = Vec::with_capacity(raw_len);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows { raw.extend_from_slice(&r.0.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.1.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.2.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.3.to_le_bytes()); }
    for r in rows { raw.extend_from_slice(&r.4.to_le_bytes()); }
    for r in rows { raw.push(r.5); }
    for r in rows { raw.push(r.6); }
    for r in rows { raw.push(r.7); }
    for r in rows { raw.push(r.8); }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

fn encode_cts_sink_names_one(names: &[String], compress_level: u32) -> Result<(Vec<u8>, usize), String> {
    let n = names.len();
    let mut raw = Vec::with_capacity(4 + n * 24);
    raw.extend_from_slice(&(n as u32).to_le_bytes());
    let mut prev: Vec<u8> = Vec::new();
    for s in names {
        let cur = s.as_bytes();
        if cur.is_empty() {
            raw.extend_from_slice(&[0u8; 4]);
            continue;
        }
        let lim = prev.len().min(cur.len()).min(65535);
        let mut plen = 0usize;
        while plen < lim && prev[plen] == cur[plen] {
            plen += 1;
        }
        let mut suf = &cur[plen..];
        if suf.len() > 65535 {
            suf = &suf[..65535];
        }
        raw.extend_from_slice(&(plen as u16).to_le_bytes());
        raw.extend_from_slice(&(suf.len() as u16).to_le_bytes());
        raw.extend_from_slice(suf);
        prev.truncate(plen);
        prev.extend_from_slice(suf);
    }
    let comp = zlib_compress(&raw, compress_level)?;
    Ok((comp, raw.len()))
}

#[pyfunction]
#[pyo3(signature = (node_chunks, sink_chunks, sink_name_chunks, route_chunks, compress_level, num_threads))]
pub fn encode_cts_blocks_rs<'py>(
    py: Python<'py>,
    node_chunks: &Bound<'py, PyList>,
    sink_chunks: Vec<Vec<CtsSinkRow>>,
    sink_name_chunks: Vec<Vec<String>>,
    route_chunks: Vec<Vec<CtsRouteRow>>,
    compress_level: u32,
    num_threads: usize,
) -> PyResult<(Py<PyList>, Py<PyList>, Py<PyList>, Py<PyList>)> {
    let mut parsed_nodes: Vec<Vec<CtsNodeRow>> = Vec::with_capacity(node_chunks.len());
    for chunk_obj in node_chunks.iter() {
        let mut rows = Vec::new();
        for row_obj in chunk_obj.try_iter()? {
            let r = row_obj?;
            rows.push((
                r.get_item(0)?.extract::<u32>()?,
                r.get_item(1)?.extract::<i32>()?,
                r.get_item(2)?.extract::<i32>()?,
                r.get_item(3)?.extract::<u32>()?,
                r.get_item(4)?.extract::<u16>()?,
                r.get_item(5)?.extract::<u16>()?,
                r.get_item(6)?.extract::<u16>()?,
                r.get_item(7)?.extract::<u16>()?,
                r.get_item(8)?.extract::<u16>()?,
                r.get_item(9)?.extract::<u16>()?,
                r.get_item(10)?.extract::<u16>()?,
                r.get_item(11)?.extract::<u8>()?,
                r.get_item(12)?.extract::<u8>()?,
                r.get_item(13)?.extract::<u8>()?,
            ));
        }
        parsed_nodes.push(rows);
    }
    let (n_out, s_out, sn_out, r_out) = py
        .allow_threads(|| -> Result<_, String> {
            let pool = build_pool(num_threads)?;
            pool.install(|| {
                let n_res: Result<Vec<(Vec<u8>, usize)>, String> = parsed_nodes
                    .par_iter()
                    .map(|c| encode_cts_nodes_one(c, compress_level))
                    .collect();
                let s_res: Result<Vec<(Vec<u8>, usize)>, String> = sink_chunks
                    .par_iter()
                    .map(|c| encode_cts_sinks_one(c, compress_level))
                    .collect();
                let sn_res: Result<Vec<(Vec<u8>, usize)>, String> = sink_name_chunks
                    .par_iter()
                    .map(|c| encode_cts_sink_names_one(c, compress_level))
                    .collect();
                let r_res: Result<Vec<(Vec<u8>, usize)>, String> = route_chunks
                    .par_iter()
                    .map(|c| encode_cts_routes_one(c, compress_level))
                    .collect();
                Ok((n_res?, s_res?, sn_res?, r_res?))
            })
        })
        .map_err(PyValueError::new_err)?;

    let to_py = |items: Vec<(Vec<u8>, usize)>| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for (cb, rl) in items {
            lst.append((PyBytes::new(py, &cb).unbind(), rl))?;
        }
        Ok(lst.unbind())
    };
    Ok((to_py(n_out)?, to_py(s_out)?, to_py(sn_out)?, to_py(r_out)?))
}

// ---------------------------------------------------------------------------
// 2. Full `build_cts_pack_from_raw` Compute Core (`build_cts_pack_rows_rs`)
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
        node_rows: Vec<CtsNodeRow>,
        sink_rows: Vec<CtsSinkRow>,
        sink_names: Vec<String>,
        route_rows: Vec<CtsRouteRow>,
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
                .any(|poly| point_in_polygon(px, py, poly, 0.01))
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
        let clock_meta_map: FxHashMap<String, ClockMetaIn> =
            clock_meta_in.into_iter().map(|m| (m.0.clone(), m)).collect();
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
            let bx =
                (((px - hm_min_x) / hm_span_x * HM_GRID as f64) as i32).clamp(0, HM_GRID - 1);
            let by =
                (((py - hm_min_y) / hm_span_y * HM_GRID as f64) as i32).clamp(0, HM_GRID - 1);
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
                        if !point_in_polygon_ext(px, py, wp, false, 0.01) {
                            continue;
                        }
                    }
                    return Some(m.0.as_str());
                }
                if px < gx0 - margin
                    || px > gx1 + margin
                    || py < gy0 - margin
                    || py > gy1 + margin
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
                        if point_in_polygon(px, py, wp, 0.01) {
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
                    quantize_coord_u16_even(nd.3, x0_die, x1_die),
                    quantize_coord_u16_even(nd.4, y0_die, y1_die),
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
            let qx = quantize_coord_u16_even(sk.x, x0_die, x1_die);
            let qy = quantize_coord_u16_even(sk.y, y0_die, y1_die);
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
                children_map
                    .entry(nd.parent_id)
                    .or_default()
                    .push(nd.node_id);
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
        let mut bound_seen_cells: Vec<FxHashSet<(u8, String)>> =
            vec![FxHashSet::default(); n_bounds];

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

        let mut node_rows: Vec<CtsNodeRow> = Vec::with_capacity(merged_nodes.len());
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
                quantize_coord_u16_even(nd.x, x0_die, x1_die),
                quantize_coord_u16_even(nd.y, y0_die, y1_die),
                slew_q,
                nd.fanout.clamp(0, 65535) as u16,
                bid,
                depth,
                role_id,
                flags,
            ));
        }

        let mut sink_rows: Vec<CtsSinkRow> = Vec::with_capacity(deduped_sinks.len());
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
        let mut route_rows: Vec<CtsRouteRow> = Vec::new();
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
                let qx0 = quantize_coord_u16_even(rt.2, x0_die, x1_die);
                let qy0 = quantize_coord_u16_even(rt.3, y0_die, y1_die);
                let qx1 = quantize_coord_u16_even(rt.4, x0_die, x1_die);
                let qy1 = quantize_coord_u16_even(rt.5, y0_die, y1_die);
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
