use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;

use crate::net_overlay::{
    push_f32_le, NET_ROUTE_TAG_ADDED, NET_ROUTE_TAG_MODIFIED_NEW, NET_ROUTE_TAG_MODIFIED_OLD,
    NET_ROUTE_TAG_NORMAL, NET_ROUTE_TAG_REMOVED,
};
use crate::util::{build_pool, round3};

use super::netc_decoder::decode_chunk_nets;
use super::types::{
    extract_chunk_tasks, extract_layer_metas, f64_canon_bits, ChunkTask, DecNet, DecSeg, DecVia,
    LayerMeta,
};

#[derive(Hash, Eq, PartialEq)]
struct SegKey {
    layer: String,
    x0: u64,
    y0: u64,
    x1: u64,
    y1: u64,
    w: u64,
}

#[derive(Hash, Eq, PartialEq)]
struct ViaKey {
    fl: String,
    tl: String,
    x: u64,
    y: u64,
    master: String,
}

#[inline]
fn seg_key(s: &DecSeg) -> SegKey {
    SegKey {
        layer: s.layer_name.clone(),
        x0: f64_canon_bits(s.x0),
        y0: f64_canon_bits(s.y0),
        x1: f64_canon_bits(s.x1),
        y1: f64_canon_bits(s.y1),
        w: f64_canon_bits(s.width),
    }
}

#[inline]
fn via_key(v: &DecVia) -> ViaKey {
    ViaKey {
        fl: v.from_layer.clone(),
        tl: v.to_layer.clone(),
        x: f64_canon_bits(v.x),
        y: f64_canon_bits(v.y),
        master: v.master.clone(),
    }
}

fn compute_net_bbox(
    segs_a: &[DecSeg],
    segs_b: &[DecSeg],
    vias_a: &[DecVia],
    vias_b: &[DecVia],
) -> Option<[f64; 4]> {
    let mut lx = 1e30f64;
    let mut ly = 1e30f64;
    let mut hx = -1e30f64;
    let mut hy = -1e30f64;
    for s in segs_a.iter().chain(segs_b.iter()) {
        lx = lx.min(s.x0).min(s.x1);
        hx = hx.max(s.x0).max(s.x1);
        ly = ly.min(s.y0).min(s.y1);
        hy = hy.max(s.y0).max(s.y1);
    }
    for v in vias_a.iter().chain(vias_b.iter()) {
        lx = lx.min(v.x);
        hx = hx.max(v.x);
        ly = ly.min(v.y);
        hy = hy.max(v.y);
    }
    if lx <= hx {
        Some([round3(lx), round3(ly), round3(hx), round3(hy)])
    } else {
        None
    }
}

fn serialize_dec_net_py<'py>(py: Python<'py>, nr: &DecNet) -> PyResult<Py<PyDict>> {
    let segs_py = PyList::empty(py);
    for s in &nr.segs {
        let d = PyDict::new(py);
        d.set_item("layer", &s.layer_name)?;
        d.set_item("x0", s.x0)?;
        d.set_item("y0", s.y0)?;
        d.set_item("x1", s.x1)?;
        d.set_item("y1", s.y1)?;
        d.set_item("width", s.width)?;
        let os = match s.orient {
            0 => "H",
            1 => "V",
            _ => "D",
        };
        d.set_item("o", os)?;
        segs_py.append(d)?;
    }
    let vias_py = PyList::empty(py);
    for v in &nr.vias {
        let d = PyDict::new(py);
        d.set_item("master", &v.master)?;
        d.set_item("from_layer", &v.from_layer)?;
        d.set_item("to_layer", &v.to_layer)?;
        d.set_item("x", v.x)?;
        d.set_item("y", v.y)?;
        d.set_item("implicit", v.implicit)?;
        vias_py.append(d)?;
    }
    let out = PyDict::new(py);
    out.set_item("ndr_name", &nr.ndr_name)?;
    out.set_item("segment_count", nr.segs.len())?;
    out.set_item("via_count", nr.vias.len())?;
    out.set_item("segments", segs_py)?;
    out.set_item("vias", vias_py)?;
    Ok(out.unbind())
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    unified_metal_layers,
    layer_metas_a,
    chunks_a,
    layer_metas_b,
    chunks_b,
    include_vias,
    max_changed_nets,
    max_segments,
    emit_binary_soa,
    include_geometry,
    num_threads
))]
pub fn diff_net_route_chunks_rs<'py>(
    py: Python<'py>,
    unified_metal_layers: Vec<String>,
    layer_metas_a: &Bound<'py, PyList>,
    chunks_a: &Bound<'py, PyList>,
    layer_metas_b: &Bound<'py, PyList>,
    chunks_b: &Bound<'py, PyList>,
    include_vias: bool,
    max_changed_nets: usize,
    max_segments: usize,
    emit_binary_soa: bool,
    include_geometry: bool,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let metas_a = extract_layer_metas(layer_metas_a)?;
    let tasks_a_guard = extract_chunk_tasks(py, chunks_a)?;
    let tasks_a = &tasks_a_guard.tasks;
    let metas_b = extract_layer_metas(layer_metas_b)?;
    let tasks_b_guard = extract_chunk_tasks(py, chunks_b)?;
    let tasks_b = &tasks_b_guard.tasks;

    struct ChangedBinMeta {
        name: String,
        status: &'static str,
        before_segments: usize,
        after_segments: usize,
        bbox_um: Option<[f64; 4]>,
    }
    struct JsonDiffEntry {
        name: String,
        before_segments: usize,
        after_segments: usize,
        before_vias: usize,
        after_vias: usize,
        before_net: Option<DecNet>,
        after_net: Option<DecNet>,
    }
    struct DiffOutput {
        seg_bytes: Vec<u8>,
        via_bytes: Vec<u8>,
        truncated: bool,
        added_cnt: usize,
        removed_cnt: usize,
        modified_cnt: usize,
        unchanged_in_dirty: usize,
        data_bbox: Option<[f64; 4]>,
        changed_meta: Vec<ChangedBinMeta>,
        added_json: Vec<JsonDiffEntry>,
        removed_json: Vec<JsonDiffEntry>,
        modified_json: Vec<JsonDiffEntry>,
    }

    let diff_out = py
        .allow_threads(|| -> Result<DiffOutput, String> {
            let eff = if num_threads == 0 {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .min(8)
            } else {
                num_threads.clamp(1, 32)
            };

            let decode_side =
                |metas: &[LayerMeta], tasks: &[ChunkTask]| -> Result<BTreeMap<String, DecNet>, String> {
                    if tasks.is_empty() {
                        return Ok(BTreeMap::new());
                    }
                    let run_one = |t: &ChunkTask| -> Result<Vec<DecNet>, String> {
                        let meta = metas
                            .get(t.layer_k)
                            .ok_or_else(|| format!("Invalid layer_k {}", t.layer_k))?;
                        decode_chunk_nets(t, meta, None, None, include_vias)
                    };
                    let per_chunk: Vec<Vec<DecNet>> = if eff <= 1 || tasks.len() <= 1 {
                        tasks.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
                    } else {
                        let pool = build_pool(eff)?;
                        pool.install(|| tasks.par_iter().map(run_one).collect::<Result<Vec<_>, _>>())?
                    };
                    let mut map: BTreeMap<String, DecNet> = BTreeMap::new();
                    for nets in per_chunk {
                        for nr in nets {
                            map.insert(nr.name.clone(), nr);
                        }
                    }
                    Ok(map)
                };

            let mut nets_a = decode_side(&metas_a, &tasks_a)?;
            let mut nets_b = decode_side(&metas_b, &tasks_b)?;

            let mut all_names: Vec<String> = Vec::with_capacity(nets_a.len() + nets_b.len());
            for k in nets_a.keys() {
                all_names.push(k.clone());
            }
            for k in nets_b.keys() {
                if !nets_a.contains_key(k) {
                    all_names.push(k.clone());
                }
            }
            all_names.sort_unstable();

            let mut layer_id_by_name: FxHashMap<&str, u32> = FxHashMap::default();
            for (i, nm) in unified_metal_layers.iter().enumerate() {
                layer_id_by_name.insert(nm.as_str(), i as u32);
            }

            let mut seg_bytes: Vec<u8> = Vec::new();
            let mut via_bytes: Vec<u8> = Vec::new();
            let mut emitted_segs = 0usize;
            let mut truncated = false;
            let mut added_cnt = 0usize;
            let mut removed_cnt = 0usize;
            let mut modified_cnt = 0usize;
            let mut unchanged_in_dirty = 0usize;
            let mut g_min_x = 1e30f64;
            let mut g_min_y = 1e30f64;
            let mut g_max_x = -1e30f64;
            let mut g_max_y = -1e30f64;

            let mut changed_meta: Vec<ChangedBinMeta> = Vec::new();
            let mut added_json: Vec<JsonDiffEntry> = Vec::new();
            let mut removed_json: Vec<JsonDiffEntry> = Vec::new();
            let mut modified_json: Vec<JsonDiffEntry> = Vec::new();

            let emit_seg = |s: &DecSeg,
                            tag: u32,
                            seg_bytes: &mut Vec<u8>,
                            emitted_segs: &mut usize,
                            truncated: &mut bool,
                            g_min_x: &mut f64,
                            g_min_y: &mut f64,
                            g_max_x: &mut f64,
                            g_max_y: &mut f64|
             -> bool {
                if *emitted_segs >= max_segments {
                    *truncated = true;
                    return false;
                }
                let li = layer_id_by_name
                    .get(s.layer_name.as_str())
                    .copied()
                    .unwrap_or(s.gidx)
                    & 0xFF;
                push_f32_le(seg_bytes, s.x0 as f32);
                push_f32_le(seg_bytes, s.y0 as f32);
                push_f32_le(seg_bytes, s.x1 as f32);
                push_f32_le(seg_bytes, s.y1 as f32);
                push_f32_le(seg_bytes, s.width as f32);
                push_f32_le(seg_bytes, (li | (tag << 8)) as f32);
                *emitted_segs += 1;
                *g_min_x = g_min_x.min(s.x0).min(s.x1);
                *g_max_x = g_max_x.max(s.x0).max(s.x1);
                *g_min_y = g_min_y.min(s.y0).min(s.y1);
                *g_max_y = g_max_y.max(s.y0).max(s.y1);
                true
            };

            let emit_via = |v: &DecVia, tag: u32, via_bytes: &mut Vec<u8>| {
                let fl = layer_id_by_name
                    .get(v.from_layer.as_str())
                    .copied()
                    .unwrap_or(v.from_gidx)
                    & 0xFF;
                let tl = layer_id_by_name
                    .get(v.to_layer.as_str())
                    .copied()
                    .unwrap_or(v.to_gidx)
                    & 0xFF;
                push_f32_le(via_bytes, v.x as f32);
                push_f32_le(via_bytes, v.y as f32);
                push_f32_le(via_bytes, fl as f32);
                push_f32_le(via_bytes, (tl | (tag << 8)) as f32);
            };

            for name in all_names {
                let na = nets_a.remove(&name);
                let nb = nets_b.remove(&name);
                match (na, nb) {
                    (None, Some(nb)) => {
                        added_cnt += 1;
                        if emit_binary_soa {
                            if changed_meta.len() < max_changed_nets {
                                changed_meta.push(ChangedBinMeta {
                                    name: name.clone(),
                                    status: "added",
                                    before_segments: 0,
                                    after_segments: nb.segs.len(),
                                    bbox_um: compute_net_bbox(&[], &nb.segs, &[], &nb.vias),
                                });
                            }
                            if !truncated {
                                for s in &nb.segs {
                                    if !emit_seg(
                                        s,
                                        NET_ROUTE_TAG_ADDED,
                                        &mut seg_bytes,
                                        &mut emitted_segs,
                                        &mut truncated,
                                        &mut g_min_x,
                                        &mut g_min_y,
                                        &mut g_max_x,
                                        &mut g_max_y,
                                    ) {
                                        break;
                                    }
                                }
                                if include_vias && !truncated {
                                    for v in &nb.vias {
                                        emit_via(v, NET_ROUTE_TAG_ADDED, &mut via_bytes);
                                    }
                                }
                            }
                        } else if added_json.len() < max_changed_nets {
                            let as_ = nb.segs.len();
                            let av = nb.vias.len();
                            added_json.push(JsonDiffEntry {
                                name,
                                before_segments: 0,
                                after_segments: as_,
                                before_vias: 0,
                                after_vias: av,
                                before_net: None,
                                after_net: if include_geometry { Some(nb) } else { None },
                            });
                        }
                    }
                    (Some(na), None) => {
                        removed_cnt += 1;
                        if emit_binary_soa {
                            if changed_meta.len() < max_changed_nets {
                                changed_meta.push(ChangedBinMeta {
                                    name: name.clone(),
                                    status: "removed",
                                    before_segments: na.segs.len(),
                                    after_segments: 0,
                                    bbox_um: compute_net_bbox(&na.segs, &[], &na.vias, &[]),
                                });
                            }
                            if !truncated {
                                for s in &na.segs {
                                    if !emit_seg(
                                        s,
                                        NET_ROUTE_TAG_REMOVED,
                                        &mut seg_bytes,
                                        &mut emitted_segs,
                                        &mut truncated,
                                        &mut g_min_x,
                                        &mut g_min_y,
                                        &mut g_max_x,
                                        &mut g_max_y,
                                    ) {
                                        break;
                                    }
                                }
                                if include_vias && !truncated {
                                    for v in &na.vias {
                                        emit_via(v, NET_ROUTE_TAG_REMOVED, &mut via_bytes);
                                    }
                                }
                            }
                        } else if removed_json.len() < max_changed_nets {
                            let bs = na.segs.len();
                            let bv = na.vias.len();
                            removed_json.push(JsonDiffEntry {
                                name,
                                before_segments: bs,
                                after_segments: 0,
                                before_vias: bv,
                                after_vias: 0,
                                before_net: if include_geometry { Some(na) } else { None },
                                after_net: None,
                            });
                        }
                    }
                    (Some(na), Some(nb)) => {
                        let keys_a: FxHashSet<SegKey> = na.segs.iter().map(seg_key).collect();
                        let keys_b: FxHashSet<SegKey> = nb.segs.iter().map(seg_key).collect();
                        let vkeys_a: FxHashSet<ViaKey> = na.vias.iter().map(via_key).collect();
                        let vkeys_b: FxHashSet<ViaKey> = nb.vias.iter().map(via_key).collect();
                        let same_sets = if emit_binary_soa {
                            na.ndr_name == nb.ndr_name && keys_a == keys_b && vkeys_a == vkeys_b
                        } else {
                            na.ndr_name == nb.ndr_name
                                && na.segs.len() == nb.segs.len()
                                && na.vias.len() == nb.vias.len()
                                && na
                                    .segs
                                    .iter()
                                    .zip(nb.segs.iter())
                                    .all(|(a, b)| seg_key(a) == seg_key(b))
                                && na
                                    .vias
                                    .iter()
                                    .zip(nb.vias.iter())
                                    .all(|(a, b)| via_key(a) == via_key(b))
                        };
                        if same_sets {
                            unchanged_in_dirty += 1;
                            continue;
                        }
                        modified_cnt += 1;
                        if emit_binary_soa {
                            if changed_meta.len() < max_changed_nets {
                                changed_meta.push(ChangedBinMeta {
                                    name: name.clone(),
                                    status: "modified",
                                    before_segments: na.segs.len(),
                                    after_segments: nb.segs.len(),
                                    bbox_um: compute_net_bbox(
                                        &na.segs, &nb.segs, &na.vias, &nb.vias,
                                    ),
                                });
                            }
                            if !truncated {
                                for s in &nb.segs {
                                    if keys_a.contains(&seg_key(s))
                                        && !emit_seg(
                                            s,
                                            NET_ROUTE_TAG_NORMAL,
                                            &mut seg_bytes,
                                            &mut emitted_segs,
                                            &mut truncated,
                                            &mut g_min_x,
                                            &mut g_min_y,
                                            &mut g_max_x,
                                            &mut g_max_y,
                                        )
                                    {
                                        break;
                                    }
                                }
                                if !truncated {
                                    for s in &na.segs {
                                        if !keys_b.contains(&seg_key(s))
                                            && !emit_seg(
                                                s,
                                                NET_ROUTE_TAG_MODIFIED_OLD,
                                                &mut seg_bytes,
                                                &mut emitted_segs,
                                                &mut truncated,
                                                &mut g_min_x,
                                                &mut g_min_y,
                                                &mut g_max_x,
                                                &mut g_max_y,
                                            )
                                        {
                                            break;
                                        }
                                    }
                                }
                                if !truncated {
                                    for s in &nb.segs {
                                        if !keys_a.contains(&seg_key(s))
                                            && !emit_seg(
                                                s,
                                                NET_ROUTE_TAG_MODIFIED_NEW,
                                                &mut seg_bytes,
                                                &mut emitted_segs,
                                                &mut truncated,
                                                &mut g_min_x,
                                                &mut g_min_y,
                                                &mut g_max_x,
                                                &mut g_max_y,
                                            )
                                        {
                                            break;
                                        }
                                    }
                                }
                                if include_vias && !truncated {
                                    for v in &na.vias {
                                        if !vkeys_b.contains(&via_key(v)) {
                                            emit_via(v, NET_ROUTE_TAG_MODIFIED_OLD, &mut via_bytes);
                                        }
                                    }
                                    for v in &nb.vias {
                                        if !vkeys_a.contains(&via_key(v)) {
                                            emit_via(v, NET_ROUTE_TAG_MODIFIED_NEW, &mut via_bytes);
                                        }
                                    }
                                }
                            }
                        } else if modified_json.len() < max_changed_nets {
                            let bs = na.segs.len();
                            let as_ = nb.segs.len();
                            let bv = na.vias.len();
                            let av = nb.vias.len();
                            modified_json.push(JsonDiffEntry {
                                name,
                                before_segments: bs,
                                after_segments: as_,
                                before_vias: bv,
                                after_vias: av,
                                before_net: if include_geometry { Some(na) } else { None },
                                after_net: if include_geometry { Some(nb) } else { None },
                            });
                        }
                    }
                    (None, None) => {}
                }
            }

            let data_bbox = if g_min_x <= g_max_x {
                Some([
                    round3(g_min_x),
                    round3(g_min_y),
                    round3(g_max_x),
                    round3(g_max_y),
                ])
            } else {
                None
            };

            Ok(DiffOutput {
                seg_bytes,
                via_bytes,
                truncated,
                added_cnt,
                removed_cnt,
                modified_cnt,
                unchanged_in_dirty,
                data_bbox,
                changed_meta,
                added_json,
                removed_json,
                modified_json,
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    out.set_item("seg_f32_bytes", PyBytes::new(py, &diff_out.seg_bytes))?;
    out.set_item("via_f32_bytes", PyBytes::new(py, &diff_out.via_bytes))?;
    out.set_item("truncated", diff_out.truncated)?;
    out.set_item("added_nets", diff_out.added_cnt)?;
    out.set_item("removed_nets", diff_out.removed_cnt)?;
    out.set_item("modified_nets", diff_out.modified_cnt)?;
    out.set_item(
        "unchanged_nets_in_dirty_chunks",
        diff_out.unchanged_in_dirty,
    )?;
    if let Some(bb) = diff_out.data_bbox {
        out.set_item("data_bbox_um", PyList::new(py, &bb)?)?;
    } else {
        out.set_item("data_bbox_um", py.None())?;
    }

    let changed_py = PyList::empty(py);
    for c in diff_out.changed_meta {
        let d = PyDict::new(py);
        d.set_item("name", c.name)?;
        d.set_item("status", c.status)?;
        d.set_item("before_segments", c.before_segments)?;
        d.set_item("after_segments", c.after_segments)?;
        if let Some(bb) = c.bbox_um {
            d.set_item("bbox_um", PyList::new(py, &bb)?)?;
        } else {
            d.set_item("bbox_um", py.None())?;
        }
        changed_py.append(d)?;
    }
    out.set_item("changed_nets", changed_py)?;

    let mk_json_list = |items: Vec<JsonDiffEntry>, kind: &str| -> PyResult<Py<PyList>> {
        let lst = PyList::empty(py);
        for it in items {
            let d = PyDict::new(py);
            d.set_item("net_name", it.name)?;
            match kind {
                "added" => {
                    d.set_item("after_segments", it.after_segments)?;
                    d.set_item("after_vias", it.after_vias)?;
                    if let Some(ref nb) = it.after_net {
                        d.set_item("after", serialize_dec_net_py(py, nb)?)?;
                    }
                }
                "removed" => {
                    d.set_item("before_segments", it.before_segments)?;
                    d.set_item("before_vias", it.before_vias)?;
                    if let Some(ref na) = it.before_net {
                        d.set_item("before", serialize_dec_net_py(py, na)?)?;
                    }
                }
                _ => {
                    d.set_item("before_segments", it.before_segments)?;
                    d.set_item("after_segments", it.after_segments)?;
                    d.set_item("before_vias", it.before_vias)?;
                    d.set_item("after_vias", it.after_vias)?;
                    if let Some(ref na) = it.before_net {
                        d.set_item("before", serialize_dec_net_py(py, na)?)?;
                    }
                    if let Some(ref nb) = it.after_net {
                        d.set_item("after", serialize_dec_net_py(py, nb)?)?;
                    }
                }
            }
            lst.append(d)?;
        }
        Ok(lst.unbind())
    };
    out.set_item("added", mk_json_list(diff_out.added_json, "added")?)?;
    out.set_item("removed", mk_json_list(diff_out.removed_json, "removed")?)?;
    out.set_item("modified", mk_json_list(diff_out.modified_json, "modified")?)?;

    Ok(out.unbind())
}
