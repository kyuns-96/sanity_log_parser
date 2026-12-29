use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::collections::{BTreeSet, HashSet};

use crate::util::{build_pool, round3, round4, round5};

use super::netc_decoder::decode_chunk_nets;
use super::types::{
    extract_chunk_tasks, extract_layer_metas, f64_canon_bits, seg_point_distance_um, ChunkTask,
    DecNet, DecSeg, DecVia,
};

#[derive(Clone)]
struct HitCandidate {
    edge: f64,
    neg_uni_li: i64,
    dist: f64,
    net_name: String,
    layer: String,
    uni_li: u32,
    width_um: f64,
    orient: u8,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

impl HitCandidate {
    fn is_better_than(&self, other: &Self) -> bool {
        if self.edge != other.edge {
            return self.edge < other.edge;
        }
        if self.neg_uni_li != other.neg_uni_li {
            return self.neg_uni_li < other.neg_uni_li;
        }
        self.dist < other.dist
    }
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (layer_metas, chunks, px, py_coord, radius_um, bbox_um, num_threads))]
pub fn hit_test_net_route_chunks_rs<'py>(
    py: Python<'py>,
    layer_metas: &Bound<'py, PyList>,
    chunks: &Bound<'py, PyList>,
    px: f64,
    py_coord: f64,
    radius_um: f64,
    bbox_um: (f64, f64, f64, f64),
    num_threads: usize,
) -> PyResult<Option<Py<PyDict>>> {
    let metas = extract_layer_metas(layer_metas)?;
    let tasks_guard = extract_chunk_tasks(py, chunks)?;
    let tasks = &tasks_guard.tasks;

    let best = py
        .allow_threads(|| -> Result<Option<HitCandidate>, String> {
            if tasks.is_empty() {
                return Ok(None);
            }
            let eval_chunk = |t: &ChunkTask| -> Result<Option<HitCandidate>, String> {
                let meta = metas
                    .get(t.layer_k)
                    .ok_or_else(|| format!("Invalid layer_k {}", t.layer_k))?;
                let nets = decode_chunk_nets(t, meta, None, Some(bbox_um), false)?;
                let mut best_local: Option<HitCandidate> = None;
                for nr in nets {
                    for sg in nr.segs {
                        let d = seg_point_distance_um(sg.x0, sg.y0, sg.x1, sg.y1, px, py_coord);
                        let edge = (d - 0.5 * sg.width).max(0.0);
                        if edge > radius_um {
                            continue;
                        }
                        let cand = HitCandidate {
                            edge,
                            neg_uni_li: -(sg.uni_li as i64),
                            dist: d,
                            net_name: nr.name.clone(),
                            layer: sg.layer_name,
                            uni_li: sg.uni_li,
                            width_um: sg.width,
                            orient: sg.orient,
                            x0: sg.x0,
                            y0: sg.y0,
                            x1: sg.x1,
                            y1: sg.y1,
                        };
                        if best_local.as_ref().map_or(true, |b| cand.is_better_than(b)) {
                            best_local = Some(cand);
                        }
                    }
                }
                Ok(best_local)
            };

            let eff = if num_threads == 0 {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .min(8)
            } else {
                num_threads.clamp(1, 32)
            };
            let results: Vec<Option<HitCandidate>> = if eff <= 1 || tasks.len() <= 1 {
                tasks.iter().map(eval_chunk).collect::<Result<Vec<_>, _>>()?
            } else {
                let pool = build_pool(eff)?;
                pool.install(|| tasks.par_iter().map(eval_chunk).collect::<Result<Vec<_>, _>>())?
            };

            let mut best_all: Option<HitCandidate> = None;
            for item in results.into_iter().flatten() {
                if best_all.as_ref().map_or(true, |b| item.is_better_than(b)) {
                    best_all = Some(item);
                }
            }
            Ok(best_all)
        })
        .map_err(PyValueError::new_err)?;

    let Some(hit) = best else {
        return Ok(None);
    };
    let hit_d = PyDict::new(py);
    hit_d.set_item("layer", &hit.layer)?;
    hit_d.set_item("layer_idx", hit.uni_li)?;
    hit_d.set_item("width_um", hit.width_um)?;
    let orient_s = match hit.orient {
        0 => "H",
        1 => "V",
        _ => "D",
    };
    hit_d.set_item("orientation", orient_s)?;
    hit_d.set_item("x0", hit.x0)?;
    hit_d.set_item("y0", hit.y0)?;
    hit_d.set_item("x1", hit.x1)?;
    hit_d.set_item("y1", hit.y1)?;
    hit_d.set_item("length_um", round4((hit.x1 - hit.x0).hypot(hit.y1 - hit.y0)))?;
    hit_d.set_item("distance_um", round4(hit.dist))?;

    let out = PyDict::new(py);
    out.set_item("net_name", &hit.net_name)?;
    out.set_item("hit", hit_d)?;
    Ok(Some(out.unbind()))
}

#[pyfunction]
#[pyo3(signature = (layer_metas, chunks, target_net, num_threads))]
pub fn summarize_net_route_chunks_rs<'py>(
    py: Python<'py>,
    layer_metas: &Bound<'py, PyList>,
    chunks: &Bound<'py, PyList>,
    target_net: String,
    num_threads: usize,
) -> PyResult<Option<Py<PyDict>>> {
    let metas = extract_layer_metas(layer_metas)?;
    let tasks_guard = extract_chunk_tasks(py, chunks)?;
    let tasks = &tasks_guard.tasks;

    struct NetSummary {
        ndr_name: Option<String>,
        total_length_um: f64,
        segment_count: usize,
        via_count: usize,
        layers: Vec<(String, u32, f64, usize, Vec<f64>)>,
        bbox: Option<[f64; 4]>,
    }

    let summary = py
        .allow_threads(|| -> Result<Option<NetSummary>, String> {
            if tasks.is_empty() {
                return Ok(None);
            }
            let mut tset = HashSet::with_capacity(1);
            tset.insert(target_net.clone());

            let run_one = |t: &ChunkTask| -> Result<Vec<DecNet>, String> {
                let meta = metas
                    .get(t.layer_k)
                    .ok_or_else(|| format!("Invalid layer_k {}", t.layer_k))?;
                decode_chunk_nets(t, meta, Some(&tset), None, true)
            };

            let eff = if num_threads == 0 {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .min(8)
            } else {
                num_threads.clamp(1, 32)
            };
            let per_chunk: Vec<Vec<DecNet>> = if eff <= 1 || tasks.len() <= 1 {
                tasks.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
            } else {
                let pool = build_pool(eff)?;
                pool.install(|| tasks.par_iter().map(run_one).collect::<Result<Vec<_>, _>>())?
            };

            let mut segs: Vec<DecSeg> = Vec::new();
            let mut vias: Vec<DecVia> = Vec::new();
            let mut ndr_name: Option<String> = None;
            let mut found_any = false;
            for nets in per_chunk {
                for nr in nets {
                    found_any = true;
                    segs.extend(nr.segs);
                    vias.extend(nr.vias);
                    if ndr_name.is_none() {
                        ndr_name = nr.ndr_name;
                    }
                }
                if found_any {
                    break;
                }
            }
            if !found_any {
                return Ok(None);
            }

            let mut by_layer: FxHashMap<String, (u32, f64, usize, BTreeSet<u64>)> =
                FxHashMap::default();
            let mut total = 0.0f64;
            let mut bx0 = f64::INFINITY;
            let mut by0 = f64::INFINITY;
            let mut bx1 = f64::NEG_INFINITY;
            let mut by1 = f64::NEG_INFINITY;

            for sg in &segs {
                let ln = (sg.x1 - sg.x0).hypot(sg.y1 - sg.y0);
                total += ln;
                let ent = by_layer
                    .entry(sg.layer_name.clone())
                    .or_insert_with(|| (sg.uni_li, 0.0, 0, BTreeSet::new()));
                ent.1 += ln;
                ent.2 += 1;
                ent.3.insert(f64_canon_bits(round5(sg.width)));
                bx0 = bx0.min(sg.x0).min(sg.x1);
                by0 = by0.min(sg.y0).min(sg.y1);
                bx1 = bx1.max(sg.x0).max(sg.x1);
                by1 = by1.max(sg.y0).max(sg.y1);
            }
            for v in &vias {
                bx0 = bx0.min(v.x);
                by0 = by0.min(v.y);
                bx1 = bx1.max(v.x);
                by1 = by1.max(v.y);
            }

            let mut layers: Vec<(String, u32, f64, usize, Vec<f64>)> = by_layer
                .into_iter()
                .map(|(lname, (lidx, len_um, cnt, wset))| {
                    let mut ws: Vec<f64> = wset.into_iter().map(f64::from_bits).collect();
                    ws.sort_by(|a, b| a.total_cmp(b));
                    (lname, lidx, round3(len_um), cnt, ws)
                })
                .collect();
            layers.sort_by_key(|e| e.1);

            let bbox = if bx0 <= bx1 {
                Some([round4(bx0), round4(by0), round4(bx1), round4(by1)])
            } else {
                None
            };

            Ok(Some(NetSummary {
                ndr_name,
                total_length_um: round3(total),
                segment_count: segs.len(),
                via_count: vias.len(),
                layers,
                bbox,
            }))
        })
        .map_err(PyValueError::new_err)?;

    let Some(s) = summary else {
        return Ok(None);
    };
    let layers_py = PyList::empty(py);
    for (lname, lidx, len_um, cnt, ws) in s.layers {
        let d = PyDict::new(py);
        d.set_item("layer", lname)?;
        d.set_item("layer_idx", lidx)?;
        d.set_item("length_um", len_um)?;
        d.set_item("segment_count", cnt)?;
        d.set_item("widths_um", PyList::new(py, &ws)?)?;
        layers_py.append(d)?;
    }
    let out = PyDict::new(py);
    out.set_item("name", target_net)?;
    out.set_item("ndr_name", s.ndr_name)?;
    out.set_item("total_length_um", s.total_length_um)?;
    out.set_item("segment_count", s.segment_count)?;
    out.set_item("via_count", s.via_count)?;
    out.set_item("layers", layers_py)?;
    if let Some(bb) = s.bbox {
        out.set_item("bbox_um", PyList::new(py, &bb)?)?;
    } else {
        out.set_item("bbox_um", py.None())?;
    }
    Ok(Some(out.unbind()))
}
