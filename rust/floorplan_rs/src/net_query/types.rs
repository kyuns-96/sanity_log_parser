use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyList};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;

#[inline]
pub(crate) fn check_only_bit(only_bitset: Option<&[u8]>, bit_idx: usize) -> bool {
    match only_bitset {
        None => true,
        Some(bs) => {
            let byte_i = bit_idx >> 3;
            byte_i < bs.len() && ((bs[byte_i] >> (bit_idx & 7)) & 1) != 0
        }
    }
}

#[inline]
pub(crate) fn seg_point_distance_um(x0: f64, y0: f64, x1: f64, y1: f64, px: f64, py: f64) -> f64 {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let ll = dx * dx + dy * dy;
    let t = if ll <= 0.0 {
        0.0
    } else {
        (((px - x0) * dx + (py - y0) * dy) / ll).clamp(0.0, 1.0)
    };
    (x0 + t * dx - px).hypot(y0 + t * dy - py)
}

#[inline]
pub(crate) fn f64_canon_bits(v: f64) -> u64 {
    if v == 0.0 {
        0u64
    } else {
        v.to_bits()
    }
}

pub(crate) struct LayerMeta {
    pub base_coord_scale: f64,
    pub global_metal_layers: Vec<String>,
    pub layer_default_widths_um: Vec<f64>,
    pub ndr_layer_widths: HashMap<String, (Option<f64>, HashMap<String, f64>)>,
    pub default_via_pairs: Vec<(u32, u32)>,
    pub bare_set: FxHashSet<(u32, u32)>,
    pub orient_set: FxHashSet<(u32, u32, u8)>,
    pub width_set: FxHashSet<(u32, u32, u8, u8)>,
    pub ndr_rank_by_name: HashMap<String, Vec<u8>>,
    pub layer_remap: Vec<u32>,
    pub bare_via_master: FxHashMap<(u32, u32), String>,
    pub orient_via_master: FxHashMap<(u32, u32, u8), String>,
    pub width_via_master: FxHashMap<(u32, u32, u8, u8), String>,
}

impl LayerMeta {
    pub fn from_single_chunk_args(
        base_coord_scale: f64,
        global_metal_layers: Vec<String>,
        layer_default_widths_um: Vec<f64>,
        ndr_layer_widths: HashMap<String, (Option<f64>, HashMap<String, f64>)>,
        default_via_pairs: Vec<(u32, u32)>,
        bare_default_pairs: Vec<(u32, u32)>,
        oriented_default_keys: Vec<(u32, u32, u8)>,
        width_default_keys: Vec<(u32, u32, u8, u8)>,
        ndr_rank_by_name: HashMap<String, Vec<u8>>,
    ) -> Self {
        let layer_remap = (0..global_metal_layers.len() as u32).collect();
        Self {
            base_coord_scale,
            global_metal_layers,
            layer_default_widths_um,
            ndr_layer_widths,
            default_via_pairs,
            bare_set: bare_default_pairs.into_iter().collect(),
            orient_set: oriented_default_keys.into_iter().collect(),
            width_set: width_default_keys.into_iter().collect(),
            ndr_rank_by_name,
            layer_remap,
            bare_via_master: FxHashMap::default(),
            orient_via_master: FxHashMap::default(),
            width_via_master: FxHashMap::default(),
        }
    }

    pub fn from_py_tuple(item: &Bound<'_, PyAny>) -> PyResult<Self> {
        let len = item.len()?;
        let base_coord_scale: f64 = item.get_item(0)?.extract()?;
        let global_metal_layers: Vec<String> = item.get_item(1)?.extract()?;
        let layer_default_widths_um: Vec<f64> = item.get_item(2)?.extract()?;
        let ndr_layer_widths: HashMap<String, (Option<f64>, HashMap<String, f64>)> =
            item.get_item(3)?.extract()?;
        let default_via_pairs: Vec<(u32, u32)> = item.get_item(4)?.extract()?;
        let bare_default_pairs: Vec<(u32, u32)> = item.get_item(5)?.extract()?;
        let oriented_default_keys: Vec<(u32, u32, u8)> = item.get_item(6)?.extract()?;
        let width_default_keys: Vec<(u32, u32, u8, u8)> = item.get_item(7)?.extract()?;
        let ndr_rank_by_name: HashMap<String, Vec<u8>> = item.get_item(8)?.extract()?;
        let layer_remap: Vec<u32> = if len > 9 {
            item.get_item(9)?.extract()?
        } else {
            (0..global_metal_layers.len() as u32).collect()
        };
        let bare_via_master: FxHashMap<(u32, u32), String> = if len > 10 {
            item.get_item(10)?
                .extract::<HashMap<(u32, u32), String>>()?
                .into_iter()
                .collect()
        } else {
            FxHashMap::default()
        };
        let orient_via_master: FxHashMap<(u32, u32, u8), String> = if len > 11 {
            item.get_item(11)?
                .extract::<HashMap<(u32, u32, u8), String>>()?
                .into_iter()
                .collect()
        } else {
            FxHashMap::default()
        };
        let width_via_master: FxHashMap<(u32, u32, u8, u8), String> = if len > 12 {
            item.get_item(12)?
                .extract::<HashMap<(u32, u32, u8, u8), String>>()?
                .into_iter()
                .collect()
        } else {
            FxHashMap::default()
        };
        Ok(Self {
            base_coord_scale,
            global_metal_layers,
            layer_default_widths_um,
            ndr_layer_widths,
            default_via_pairs,
            bare_set: bare_default_pairs.into_iter().collect(),
            orient_set: oriented_default_keys.into_iter().collect(),
            width_set: width_default_keys.into_iter().collect(),
            ndr_rank_by_name,
            layer_remap,
            bare_via_master,
            orient_via_master,
            width_via_master,
        })
    }

    #[inline(always)]
    pub fn remap_layer(&self, gidx: u32) -> u32 {
        let i = gidx as usize;
        if i < self.layer_remap.len() {
            self.layer_remap[i]
        } else {
            gidx
        }
    }

    #[inline]
    pub fn layer_name(&self, gidx: u32) -> String {
        self.global_metal_layers
            .get(gidx as usize)
            .cloned()
            .unwrap_or_else(|| format!("M{}", gidx + 1))
    }

    #[inline]
    pub fn width_ratio_to_class_rank(width_um: f64, default_width_um: f64) -> u8 {
        if default_width_um <= 0.0 || width_um <= 0.0 {
            return 0;
        }
        let ratio = width_um / default_width_um;
        if ratio <= 1.25 {
            0
        } else if ratio <= 1.75 {
            1
        } else if ratio <= 2.5 {
            2
        } else if ratio <= 3.5 {
            3
        } else {
            4
        }
    }

    pub fn resolve_implicit_via_master(
        &self,
        fl: u32,
        tl: u32,
        oc: u8,
        ndr_name_opt: Option<&str>,
        taper_ranks: Option<(u8, u8)>,
    ) -> Option<String> {
        let has_bare = self.bare_set.contains(&(fl, tl));
        if !self.width_set.is_empty() {
            let (r_fl, r_tl) = if let Some(pair) = taper_ranks {
                pair
            } else {
                let ndr_r = ndr_name_opt.and_then(|nm| self.ndr_rank_by_name.get(nm));
                (
                    ndr_r.and_then(|r| r.get(fl as usize).copied()).unwrap_or(0),
                    ndr_r.and_then(|r| r.get(tl as usize).copied()).unwrap_or(0),
                )
            };
            let wc = r_fl * 5 + r_tl;
            if oc != 0 {
                if let Some(m) = self.width_via_master.get(&(fl, tl, oc, wc)) {
                    return Some(m.clone());
                }
                if self.width_set.contains(&(fl, tl, oc, wc)) {
                    return Some(format!("VIA_{fl}_{tl}"));
                }
            }
            if let Some(m) = self.width_via_master.get(&(fl, tl, 0, wc)) {
                return Some(m.clone());
            }
            if self.width_set.contains(&(fl, tl, 0, wc)) {
                return Some(format!("VIA_{fl}_{tl}"));
            }
        }
        if oc != 0 {
            if let Some(m) = self.orient_via_master.get(&(fl, tl, oc)) {
                return Some(m.clone());
            }
            if self.orient_set.contains(&(fl, tl, oc)) {
                return Some(format!("VIA_{fl}_{tl}"));
            }
        }
        if has_bare {
            if let Some(m) = self.bare_via_master.get(&(fl, tl)) {
                return Some(m.clone());
            }
            return Some(format!("VIA_{fl}_{tl}"));
        }
        None
    }
}

/// Zero-copy Send+Sync byte slice backed by `Py<PyBytes>` kept alive across `py.allow_threads(...)`.
#[derive(Clone, Copy)]
pub(crate) struct PySlice {
    ptr: *const u8,
    len: usize,
}

unsafe impl Send for PySlice {}
unsafe impl Sync for PySlice {}

impl PySlice {
    #[inline]
    pub fn from_bytes(b: &[u8]) -> Self {
        Self {
            ptr: b.as_ptr(),
            len: b.len(),
        }
    }

    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        if self.len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
        }
    }
}

pub(crate) struct ChunkTask {
    pub layer_k: usize,
    pub chunk_bytes: PySlice,
    pub is_framed: bool,
    pub layer_indices: Option<Vec<u32>>,
    pub skip_bitset: Option<PySlice>,
    pub skip_bit_offset: usize,
    pub only_bitset: Option<PySlice>,
    pub only_bit_offset: usize,
}

pub(crate) struct ChunkTasksGuard {
    pub _refs: Vec<Py<PyBytes>>,
    pub tasks: Vec<ChunkTask>,
}

pub(crate) fn extract_layer_metas(py_list: &Bound<'_, PyList>) -> PyResult<Vec<LayerMeta>> {
    let mut out = Vec::with_capacity(py_list.len());
    for item in py_list.iter() {
        out.push(LayerMeta::from_py_tuple(&item)?);
    }
    Ok(out)
}

pub(crate) fn extract_chunk_tasks(py: Python<'_>, py_list: &Bound<'_, PyList>) -> PyResult<ChunkTasksGuard> {
    let n = py_list.len();
    let mut refs: Vec<Py<PyBytes>> = Vec::with_capacity(n * 2);
    let mut out = Vec::with_capacity(n);
    for item in py_list.iter() {
        let len = item.len()?;
        let layer_k: usize = item.get_item(0)?.extract()?;
        let cb: Py<PyBytes> = item.get_item(1)?.extract()?;
        let chunk_bytes = PySlice::from_bytes(cb.as_bytes(py));
        refs.push(cb);
        let is_framed: bool = item.get_item(2)?.extract()?;
        let layer_indices: Option<Vec<u32>> = item.get_item(3)?.extract()?;
        let skip_bitset: Option<PySlice> = item
            .get_item(4)?
            .extract::<Option<Py<PyBytes>>>()?
            .map(|b| {
                let s = PySlice::from_bytes(b.as_bytes(py));
                refs.push(b);
                s
            });
        let skip_bit_offset: usize = item.get_item(5)?.extract()?;
        let only_bitset: Option<PySlice> = if len > 6 {
            item.get_item(6)?
                .extract::<Option<Py<PyBytes>>>()?
                .map(|b| {
                    let s = PySlice::from_bytes(b.as_bytes(py));
                    refs.push(b);
                    s
                })
        } else {
            None
        };
        let only_bit_offset: usize = if len > 7 {
            item.get_item(7)?.extract()?
        } else {
            0
        };
        out.push(ChunkTask {
            layer_k,
            chunk_bytes,
            is_framed,
            layer_indices,
            skip_bitset,
            skip_bit_offset,
            only_bitset,
            only_bit_offset,
        });
    }
    Ok(ChunkTasksGuard {
        _refs: refs,
        tasks: out,
    })
}

#[derive(Clone)]
pub(crate) struct DecSeg {
    pub layer_name: String,
    pub gidx: u32,
    pub uni_li: u32,
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub width: f64,
    pub orient: u8, // 0=H, 1=V, 2=D
}

#[derive(Clone)]
pub(crate) struct DecVia {
    pub master: String,
    pub from_layer: String,
    pub to_layer: String,
    pub from_gidx: u32,
    pub to_gidx: u32,
    pub x: f64,
    pub y: f64,
    pub implicit: bool,
}

pub(crate) struct DecNet {
    pub name: String,
    pub ndr_name: Option<String>,
    pub segs: Vec<DecSeg>,
    pub vias: Vec<DecVia>,
}

pub(crate) struct SoaChunkOut {
    pub seg_bytes: Vec<u8>,
    pub via_bytes: Vec<u8>,
    pub sample_names: Vec<String>,
    pub matched_nets: usize,
    pub added_segs: usize,
    pub added_vias: usize,
    pub truncated: bool,
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

impl SoaChunkOut {
    #[inline]
    pub fn empty() -> Self {
        Self {
            seg_bytes: Vec::new(),
            via_bytes: Vec::new(),
            sample_names: Vec::new(),
            matched_nets: 0,
            added_segs: 0,
            added_vias: 0,
            truncated: false,
            min_x: 1e30,
            min_y: 1e30,
            max_x: -1e30,
            max_y: -1e30,
        }
    }
}
