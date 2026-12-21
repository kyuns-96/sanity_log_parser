//! High-throughput OA query, hit-test, whole-net summary, and ECO diff kernels for `DAFPNET1` packs.
//!
//! Eliminates serial per-chunk PyO3 overhead, pure-Python `decode_net_route_chunk` dataclass
//! allocation, Python SoA layer-remapping/bbox scans, and Python set-diff loops in OA.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::net_overlay::{
    check_tombstoned, orient_code_pair, push_f32_le, read_str_table, read_svarint, read_uvarint,
    skip_uvarints, unpack_net_route_frame_raw, NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_CHUNK_BODY_MAGIC, NET_ROUTE_TAG_ADDED, NET_ROUTE_TAG_MODIFIED_NEW,
    NET_ROUTE_TAG_MODIFIED_OLD, NET_ROUTE_TAG_NDR, NET_ROUTE_TAG_NORMAL, NET_ROUTE_TAG_REMOVED,
};
use crate::util::build_pool;

#[inline]
fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

#[inline]
fn round4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

#[inline]
fn round5(v: f64) -> f64 {
    (v * 100000.0).round() / 100000.0
}

#[inline]
fn check_only_bit(only_bitset: Option<&[u8]>, bit_idx: usize) -> bool {
    match only_bitset {
        None => true,
        Some(bs) => {
            let byte_i = bit_idx >> 3;
            byte_i < bs.len() && ((bs[byte_i] >> (bit_idx & 7)) & 1) != 0
        }
    }
}

#[inline]
fn seg_point_distance_um(x0: f64, y0: f64, x1: f64, y1: f64, px: f64, py: f64) -> f64 {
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
fn f64_canon_bits(v: f64) -> u64 {
    if v == 0.0 {
        0u64
    } else {
        v.to_bits()
    }
}

struct LayerMeta {
    base_coord_scale: f64,
    global_metal_layers: Vec<String>,
    layer_default_widths_um: Vec<f64>,
    ndr_layer_widths: HashMap<String, (Option<f64>, HashMap<String, f64>)>,
    default_via_pairs: Vec<(u32, u32)>,
    bare_set: FxHashSet<(u32, u32)>,
    orient_set: FxHashSet<(u32, u32, u8)>,
    width_set: FxHashSet<(u32, u32, u8, u8)>,
    ndr_rank_by_name: HashMap<String, Vec<u8>>,
    layer_remap: Vec<u32>,
    // Optional via-master resolution tables (populated for ECO diff)
    bare_via_master: FxHashMap<(u32, u32), String>,
    orient_via_master: FxHashMap<(u32, u32, u8), String>,
    width_via_master: FxHashMap<(u32, u32, u8, u8), String>,
}

impl LayerMeta {
    fn from_py_tuple(item: &Bound<'_, PyAny>) -> PyResult<Self> {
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

    #[inline]
    fn remap_layer(&self, gidx: u32) -> u32 {
        let i = gidx as usize;
        if i < self.layer_remap.len() {
            self.layer_remap[i]
        } else {
            gidx
        }
    }

    #[inline]
    fn layer_name(&self, gidx: u32) -> String {
        self.global_metal_layers
            .get(gidx as usize)
            .cloned()
            .unwrap_or_else(|| format!("M{}", gidx + 1))
    }

    #[inline]
    fn width_ratio_to_class_rank(width_um: f64, default_width_um: f64) -> u8 {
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

    fn resolve_implicit_via_master(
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

use std::fmt::Write as FmtWrite;

/// Zero-copy Send+Sync byte slice backed by `Py<PyBytes>` kept alive in `ChunkTasksGuard`
/// across `py.allow_threads(...)`.
#[derive(Clone, Copy)]
struct PySlice {
    ptr: *const u8,
    len: usize,
}

unsafe impl Send for PySlice {}
unsafe impl Sync for PySlice {}

impl PySlice {
    #[inline]
    fn from_bytes(b: &[u8]) -> Self {
        Self {
            ptr: b.as_ptr(),
            len: b.len(),
        }
    }

    #[inline]
    fn as_slice(&self) -> &[u8] {
        if self.len == 0 {
            &[]
        } else {
            // SAFETY: Backing `Py<PyBytes>` object is owned on the caller's stack for the
            // entire lifetime of `py.allow_threads`, and Python `bytes` are immutable.
            unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
        }
    }
}

struct ChunkTask {
    layer_k: usize,
    chunk_bytes: PySlice,
    is_framed: bool,
    layer_indices: Option<Vec<u32>>,
    skip_bitset: Option<PySlice>,
    skip_bit_offset: usize,
    only_bitset: Option<PySlice>,
    only_bit_offset: usize,
}

struct ChunkTasksGuard {
    _refs: Vec<Py<PyBytes>>,
    tasks: Vec<ChunkTask>,
}

fn extract_layer_metas(py_list: &Bound<'_, PyList>) -> PyResult<Vec<LayerMeta>> {
    let mut out = Vec::with_capacity(py_list.len());
    for item in py_list.iter() {
        out.push(LayerMeta::from_py_tuple(&item)?);
    }
    Ok(out)
}

fn extract_chunk_tasks(py: Python<'_>, py_list: &Bound<'_, PyList>) -> PyResult<ChunkTasksGuard> {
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

/// Fast byte-scan varint skipper (avoids zigzag/shift decoding and heap writes for inactive nets).
#[inline]
fn skip_varints_fast(buf: &[u8], pos: &mut usize, mut count: usize) -> Result<(), String> {
    if count == 0 {
        return Ok(());
    }
    let mut i = *pos;
    let n = buf.len();
    while count > 0 {
        if i >= n {
            return Err("Truncated varint stream in DAFPNET1 chunk.".to_string());
        }
        let b = buf[i];
        i += 1;
        if b < 0x80 {
            count -= 1;
        }
    }
    *pos = i;
    Ok(())
}

fn read_filtered_svarints(
    buf: &[u8],
    pos: &mut usize,
    counts: &[usize],
    active_mask: &[u8],
    active_total: usize,
) -> Result<Vec<i64>, String> {
    let mut out = Vec::with_capacity(active_total);
    let mut skip_run = 0usize;
    for (&cnt, &act) in counts.iter().zip(active_mask.iter()) {
        if act == 0 {
            skip_run += cnt;
        } else {
            if skip_run > 0 {
                skip_varints_fast(buf, pos, skip_run)?;
                skip_run = 0;
            }
            for _ in 0..cnt {
                out.push(read_svarint(buf, pos)?);
            }
        }
    }
    if skip_run > 0 {
        skip_varints_fast(buf, pos, skip_run)?;
    }
    Ok(out)
}

fn read_filtered_uvarints_i64(
    buf: &[u8],
    pos: &mut usize,
    counts: &[usize],
    active_mask: &[u8],
    active_total: usize,
) -> Result<Vec<i64>, String> {
    let mut out = Vec::with_capacity(active_total);
    let mut skip_run = 0usize;
    for (&cnt, &act) in counts.iter().zip(active_mask.iter()) {
        if act == 0 {
            skip_run += cnt;
        } else {
            if skip_run > 0 {
                skip_varints_fast(buf, pos, skip_run)?;
                skip_run = 0;
            }
            for _ in 0..cnt {
                out.push(read_uvarint(buf, pos)? as i64);
            }
        }
    }
    if skip_run > 0 {
        skip_varints_fast(buf, pos, skip_run)?;
    }
    Ok(out)
}

#[inline]
fn orient_code_pair_small(
    fl: u32,
    tl: u32,
    vx: i64,
    vy: i64,
    net_h_segs: &[(u32, i64, i64, i64)],
    net_v_segs: &[(u32, i64, i64, i64)],
) -> u8 {
    let mut fl_h = false;
    let mut fl_v = false;
    let mut tl_h = false;
    let mut tl_v = false;
    for &(g, y, x0, x1) in net_h_segs {
        if y == vy && x0 <= vx && vx <= x1 {
            if g == fl {
                fl_h = true;
            } else if g == tl {
                tl_h = true;
            }
        }
    }
    for &(g, x, y0, y1) in net_v_segs {
        if x == vx && y0 <= vy && vy <= y1 {
            if g == fl {
                fl_v = true;
            } else if g == tl {
                tl_v = true;
            }
        }
    }
    if fl_h && !fl_v {
        if tl_v && !tl_h {
            return 2;
        }
        if tl_h && !tl_v {
            return 1;
        }
    } else if fl_v && !fl_h {
        if tl_h && !tl_v {
            return 4;
        }
        if tl_v && !tl_h {
            return 3;
        }
    }
    0
}

// ── Shared Decoded Net Representation for Hit-Test / Summary / Diff ──────────

#[derive(Clone)]
struct DecSeg {
    layer_name: String,
    gidx: u32,
    uni_li: u32,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    width: f64,
    orient: u8, // 0=H, 1=V, 2=D
}

#[derive(Clone)]
struct DecVia {
    master: String,
    from_layer: String,
    to_layer: String,
    from_gidx: u32,
    to_gidx: u32,
    x: f64,
    y: f64,
    implicit: bool,
}

struct DecNet {
    name: String,
    ndr_name: Option<String>,
    segs: Vec<DecSeg>,
    vias: Vec<DecVia>,
}

struct SoaChunkOut {
    seg_bytes: Vec<u8>,
    via_bytes: Vec<u8>,
    sample_names: Vec<String>,
    matched_nets: usize,
    added_segs: usize,
    added_vias: usize,
    truncated: bool,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

#[inline]
fn decode_chunk_soa(
    task: &ChunkTask,
    meta: &LayerMeta,
    target_nets: Option<&HashSet<String>>,
    net_prefix: Option<&str>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    include_vias: bool,
    max_nets: usize,
    max_segments: usize,
    max_vias: usize,
    max_net_names: usize,
    tag_override: Option<u32>,
    compute_bbox: bool,
) -> Result<SoaChunkOut, String> {
    let owned_raw: Vec<u8>;
    let task_bytes = task.chunk_bytes.as_slice();
    let mv: &[u8] = if task.is_framed {
        owned_raw = unpack_net_route_frame_raw(task_bytes, NET_ROUTE_ARTIFACT_TYPE_CHUNK)?;
        &owned_raw
    } else {
        task_bytes
    };

    let empty = || SoaChunkOut {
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
    };

    if mv.len() < 36 || &mv[0..4] != NET_ROUTE_CHUNK_BODY_MAGIC {
        return Err("Corrupt DAFPNET1 chunk body header.".to_string());
    }
    let ver = u32::from_le_bytes([mv[4], mv[5], mv[6], mv[7]]);
    if !(1..=4).contains(&ver) {
        return Err(format!("Unsupported NETC chunk version {ver}."));
    }
    let net_count = u32::from_le_bytes([mv[8], mv[9], mv[10], mv[11]]) as usize;
    let h_cnt = u32::from_le_bytes([mv[12], mv[13], mv[14], mv[15]]) as usize;
    let v_cnt = u32::from_le_bytes([mv[16], mv[17], mv[18], mv[19]]) as usize;
    let d_cnt = u32::from_le_bytes([mv[20], mv[21], mv[22], mv[23]]) as usize;
    let via_exc_cnt = u32::from_le_bytes([mv[24], mv[25], mv[26], mv[27]]) as usize;
    let ndr_exc_cnt = u32::from_le_bytes([mv[28], mv[29], mv[30], mv[31]]) as usize;
    let taper_exc_cnt = u32::from_le_bytes([mv[32], mv[33], mv[34], mv[35]]) as usize;
    let mut pos = 36usize;

    if net_count == 0 {
        return Ok(empty());
    }

    let skip_bs = task.skip_bitset.as_ref().map(|s| s.as_slice());
    let only_bs = task.only_bitset.as_ref().map(|s| s.as_slice());
    if skip_bs.is_some() || only_bs.is_some() {
        let mut any_alive = false;
        for ni in 0..net_count {
            if !check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                && check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                any_alive = true;
                break;
            }
        }
        if !any_alive {
            return Ok(empty());
        }
    }

    let chunk_coord_gcd = read_uvarint(mv, &mut pos)?.max(1);
    let local_layer_names = read_str_table(mv, &mut pos)?;
    let local_ndr_names = read_str_table(mv, &mut pos)?;
    let _local_via_names = read_str_table(mv, &mut pos)?;
    let taper_tbl_cnt = read_uvarint(mv, &mut pos)? as usize;
    let t_bytes = taper_tbl_cnt
        .checked_mul(4)
        .ok_or_else(|| "Truncated taper width table in DAFPNET1 chunk.".to_string())?;
    if t_bytes > mv.len().saturating_sub(pos) {
        return Err("Truncated taper width table in DAFPNET1 chunk.".to_string());
    }
    let mut local_taper_vals: Vec<f64> = Vec::with_capacity(taper_tbl_cnt);
    if taper_tbl_cnt > 0 {
        for i in 0..taper_tbl_cnt {
            let o = pos + i * 4;
            local_taper_vals.push(f32::from_le_bytes([mv[o], mv[o + 1], mv[o + 2], mv[o + 3]]) as f64);
        }
        pos += t_bytes;
    }

    let mut spec_cnt = 0usize;
    let mut spec_fl: &[u8] = &[];
    let mut spec_tl: &[u8] = &[];
    if ver >= 2 && via_exc_cnt > 0 {
        spec_cnt = read_uvarint(mv, &mut pos)? as usize;
        if spec_cnt > 0 {
            let spec_bytes = spec_cnt
                .checked_mul(2)
                .ok_or_else(|| "Truncated via spec table in DAFPNET1 chunk.".to_string())?;
            if spec_bytes > mv.len().saturating_sub(pos) {
                return Err("Truncated via spec table in DAFPNET1 chunk.".to_string());
            }
            spec_fl = &mv[pos..pos + spec_cnt];
            pos += spec_cnt;
            spec_tl = &mv[pos..pos + spec_cnt];
            pos += spec_cnt;
            skip_uvarints(mv, &mut pos, spec_cnt)?;
        }
    }

    let mut global_layer_id_by_name: FxHashMap<&str, u32> = FxHashMap::default();
    for (i, nm) in meta.global_metal_layers.iter().enumerate() {
        global_layer_id_by_name.insert(nm.as_str(), i as u32);
    }
    let mut local_to_global_layer = [0u32; 256];
    for i in 0..256 {
        local_to_global_layer[i] = if i < local_layer_names.len() {
            global_layer_id_by_name
                .get(local_layer_names[i].as_str())
                .copied()
                .unwrap_or(i as u32)
        } else {
            i as u32
        };
    }

    let mut prefix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
    for _ in 0..net_count {
        prefix_lens.push(read_uvarint(mv, &mut pos)? as usize);
    }
    let mut suffix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
    let mut total_suf: usize = 0;
    for _ in 0..net_count {
        let sl = read_uvarint(mv, &mut pos)? as usize;
        suffix_lens.push(sl);
        total_suf = total_suf
            .checked_add(sl)
            .ok_or_else(|| "Corrupt front-coded net names in DAFPNET1 chunk.".to_string())?;
    }
    if total_suf > mv.len().saturating_sub(pos) {
        return Err("Corrupt front-coded net names in DAFPNET1 chunk.".to_string());
    }

    let need_names = target_nets.is_some() || net_prefix.is_some() || max_net_names > 0;
    let has_name_filter = target_nets.is_some() || net_prefix.is_some();
    let mut names: Vec<String> = Vec::new();
    let mut name_match_mask: Option<Vec<u8>> = None;

    if need_names {
        names.reserve(net_count);
        let mut m_mask = if has_name_filter { vec![0u8; net_count] } else { Vec::new() };
        let mut any_nm_match = false;
        let mut prev_b: Vec<u8> = Vec::new();
        for i in 0..net_count {
            let plen = prefix_lens[i];
            let slen = suffix_lens[i];
            if plen > prev_b.len() {
                return Err("Corrupt prefix len in DAFPNET1 chunk.".to_string());
            }
            prev_b.truncate(plen);
            prev_b.extend_from_slice(&mv[pos..pos + slen]);
            pos += slen;
            let nm = String::from_utf8_lossy(&prev_b).into_owned();
            if has_name_filter
                && !check_tombstoned(skip_bs, task.skip_bit_offset + i)
                && check_only_bit(only_bs, task.only_bit_offset + i)
            {
                let ok_t = target_nets.map_or(true, |s| s.contains(&nm));
                let ok_p = net_prefix.map_or(true, |p| nm.starts_with(p));
                if ok_t && ok_p {
                    m_mask[i] = 1;
                    any_nm_match = true;
                }
            }
            names.push(nm);
        }
        if has_name_filter {
            if !any_nm_match {
                return Ok(empty());
            }
            name_match_mask = Some(m_mask);
        }
    } else {
        pos += total_suf;
    }

    let mut anchor_xd: Vec<i64> = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        anchor_xd.push(read_svarint(mv, &mut pos)?);
    }
    let mut anchor_yd: Vec<i64> = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        anchor_yd.push(read_svarint(mv, &mut pos)?);
    }
    let mut net_bw: Vec<i64> = Vec::new();
    let mut net_bh: Vec<i64> = Vec::new();
    if ver >= 4 {
        net_bw.reserve(net_count);
        net_bh.reserve(net_count);
        for _ in 0..net_count {
            net_bw.push(read_uvarint(mv, &mut pos)? as i64);
        }
        for _ in 0..net_count {
            net_bh.push(read_uvarint(mv, &mut pos)? as i64);
        }
    }

    let scale = meta.base_coord_scale * (chunk_coord_gcd as f64);
    let has_bbox = bbox_um.is_some();
    let (q_bx0, q_by0, q_bx1, q_by1) = if let Some((bx0, by0, bx1, by1)) = bbox_um {
        (
            (bx0 / scale).floor() as i64,
            (by0 / scale).floor() as i64,
            (bx1 / scale).ceil() as i64,
            (by1 / scale).ceil() as i64,
        )
    } else {
        (0i64, 0i64, 0i64, 0i64)
    };

    let mut active_mask: Vec<u8> = vec![0u8; net_count];
    let mut active_net_count = 0usize;
    if has_bbox && ver >= 4 {
        let mut ax = 0i64;
        let mut ay = 0i64;
        for ni in 0..net_count {
            ax += anchor_xd[ni];
            ay += anchor_yd[ni];
            if check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                || !check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                continue;
            }
            if let Some(ref mm) = name_match_mask {
                if mm[ni] == 0 {
                    continue;
                }
            }
            if ax <= q_bx1 && ay <= q_by1 && ax + net_bw[ni] >= q_bx0 && ay + net_bh[ni] >= q_by0 {
                active_mask[ni] = 1;
                active_net_count += 1;
            }
        }
    } else {
        for ni in 0..net_count {
            if check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                || !check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                continue;
            }
            if let Some(ref mm) = name_match_mask {
                if mm[ni] == 0 {
                    continue;
                }
            }
            active_mask[ni] = 1;
            active_net_count += 1;
        }
    }
    if active_net_count == 0 {
        return Ok(empty());
    }

    // Stream 2: NDR exceptions
    let mut ndr_by_net: FxHashMap<usize, u8> = FxHashMap::default();
    if ndr_exc_cnt > 0 {
        let mut ndr_d = Vec::with_capacity(ndr_exc_cnt);
        for _ in 0..ndr_exc_cnt {
            ndr_d.push(read_uvarint(mv, &mut pos)? as usize);
        }
        if pos + ndr_exc_cnt > mv.len() {
            return Err("Truncated NDR stream in DAFPNET1 chunk.".to_string());
        }
        let ndr_vals = &mv[pos..pos + ndr_exc_cnt];
        pos += ndr_exc_cnt;
        let mut cur_n = 0usize;
        for i in 0..ndr_exc_cnt {
            cur_n += ndr_d[i];
            if cur_n < net_count && active_mask[cur_n] != 0 {
                ndr_by_net.insert(cur_n, ndr_vals[i]);
            }
        }
    }

    // Stream 3: segment counts
    let mut h_counts = Vec::with_capacity(net_count.min(mv.len()));
    let mut h_sum = 0usize;
    for _ in 0..net_count {
        let c = read_uvarint(mv, &mut pos)? as usize;
        h_sum = h_sum
            .checked_add(c)
            .ok_or_else(|| "Corrupt H segment count sum in DAFPNET1 chunk.".to_string())?;
        h_counts.push(c);
    }
    if h_sum > h_cnt {
        return Err("H segment count sum exceeds chunk header h_cnt.".to_string());
    }
    let mut v_counts = Vec::with_capacity(net_count.min(mv.len()));
    let mut v_sum = 0usize;
    for _ in 0..net_count {
        let c = read_uvarint(mv, &mut pos)? as usize;
        v_sum = v_sum
            .checked_add(c)
            .ok_or_else(|| "Corrupt V segment count sum in DAFPNET1 chunk.".to_string())?;
        v_counts.push(c);
    }
    if v_sum > v_cnt {
        return Err("V segment count sum exceeds chunk header v_cnt.".to_string());
    }
    let d_counts = if d_cnt > 0 {
        let mut v = Vec::with_capacity(net_count.min(mv.len()));
        let mut d_sum = 0usize;
        for _ in 0..net_count {
            let c = read_uvarint(mv, &mut pos)? as usize;
            d_sum = d_sum
                .checked_add(c)
                .ok_or_else(|| "Corrupt D segment count sum in DAFPNET1 chunk.".to_string())?;
            v.push(c);
        }
        if d_sum > d_cnt {
            return Err("D segment count sum exceeds chunk header d_cnt.".to_string());
        }
        v
    } else {
        vec![0usize; net_count]
    };

    let mut active_h_total = 0usize;
    let mut active_v_total = 0usize;
    let mut active_d_total = 0usize;
    let sparse_filter = active_net_count < net_count;
    if sparse_filter {
        for ni in 0..net_count {
            if active_mask[ni] != 0 {
                active_h_total += h_counts[ni];
                active_v_total += v_counts[ni];
                active_d_total += d_counts[ni];
            }
        }
    } else {
        active_h_total = h_cnt;
        active_v_total = v_cnt;
        active_d_total = d_cnt;
    }

    // Stream 4: H-segments (fast-skip inactive nets when sparse)
    if pos + h_cnt > mv.len() {
        return Err("Truncated H layers in DAFPNET1 chunk.".to_string());
    }
    let h_layers = &mv[pos..pos + h_cnt];
    pos += h_cnt;
    let (h_yd, h_xd, h_ln) = if sparse_filter {
        (
            read_filtered_svarints(mv, &mut pos, &h_counts, &active_mask, active_h_total)?,
            read_filtered_svarints(mv, &mut pos, &h_counts, &active_mask, active_h_total)?,
            read_filtered_uvarints_i64(mv, &mut pos, &h_counts, &active_mask, active_h_total)?,
        )
    } else {
        let mut yd = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            yd.push(read_svarint(mv, &mut pos)?);
        }
        let mut xd = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            xd.push(read_svarint(mv, &mut pos)?);
        }
        let mut ln = Vec::with_capacity(h_cnt);
        for _ in 0..h_cnt {
            ln.push(read_uvarint(mv, &mut pos)? as i64);
        }
        (yd, xd, ln)
    };

    // Stream 5: V-segments (fast-skip inactive nets when sparse)
    if pos + v_cnt > mv.len() {
        return Err("Truncated V layers in DAFPNET1 chunk.".to_string());
    }
    let v_layers = &mv[pos..pos + v_cnt];
    pos += v_cnt;
    let (v_xd, v_yd, v_ln) = if sparse_filter {
        (
            read_filtered_svarints(mv, &mut pos, &v_counts, &active_mask, active_v_total)?,
            read_filtered_svarints(mv, &mut pos, &v_counts, &active_mask, active_v_total)?,
            read_filtered_uvarints_i64(mv, &mut pos, &v_counts, &active_mask, active_v_total)?,
        )
    } else {
        let mut xd = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            xd.push(read_svarint(mv, &mut pos)?);
        }
        let mut yd = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            yd.push(read_svarint(mv, &mut pos)?);
        }
        let mut ln = Vec::with_capacity(v_cnt);
        for _ in 0..v_cnt {
            ln.push(read_uvarint(mv, &mut pos)? as i64);
        }
        (xd, yd, ln)
    };

    // Stream 6: D-segments (fast-skip inactive nets when sparse)
    if pos + d_cnt > mv.len() {
        return Err("Truncated D layers in DAFPNET1 chunk.".to_string());
    }
    let d_layers = &mv[pos..pos + d_cnt];
    pos += d_cnt;
    let (d_x0d, d_y0d, d_dxv, d_dyv) = if d_cnt == 0 {
        (Vec::new(), Vec::new(), Vec::new(), Vec::new())
    } else if sparse_filter {
        (
            read_filtered_svarints(mv, &mut pos, &d_counts, &active_mask, active_d_total)?,
            read_filtered_svarints(mv, &mut pos, &d_counts, &active_mask, active_d_total)?,
            read_filtered_svarints(mv, &mut pos, &d_counts, &active_mask, active_d_total)?,
            read_filtered_svarints(mv, &mut pos, &d_counts, &active_mask, active_d_total)?,
        )
    } else {
        let mut x0d = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            x0d.push(read_svarint(mv, &mut pos)?);
        }
        let mut y0d = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            y0d.push(read_svarint(mv, &mut pos)?);
        }
        let mut dxv = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            dxv.push(read_svarint(mv, &mut pos)?);
        }
        let mut dyv = Vec::with_capacity(d_cnt);
        for _ in 0..d_cnt {
            dyv.push(read_svarint(mv, &mut pos)?);
        }
        (x0d, y0d, dxv, dyv)
    };

    // Stream 7: Via exceptions
    let mut v1_vias_by_net: FxHashMap<usize, Vec<(u8, u8, i64, i64)>> = FxHashMap::default();
    let mut ep_vias_by_net: FxHashMap<usize, Vec<(usize, usize)>> = FxHashMap::default();
    let mut int_vias_by_net: FxHashMap<usize, Vec<(usize, usize, i64)>> = FxHashMap::default();
    let mut coord_vias_by_net: FxHashMap<usize, Vec<(usize, i64, i64)>> = FxHashMap::default();

    if via_exc_cnt > 0 && include_vias {
        if ver == 1 {
            let mut vn_d = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                vn_d.push(read_uvarint(mv, &mut pos)? as usize);
            }
            skip_uvarints(mv, &mut pos, via_exc_cnt)?;
            if pos + via_exc_cnt * 2 > mv.len() {
                return Err("Truncated v1 via layers.".to_string());
            }
            let v_fl = &mv[pos..pos + via_exc_cnt];
            pos += via_exc_cnt;
            let v_tl = &mv[pos..pos + via_exc_cnt];
            pos += via_exc_cnt;
            let mut v_xr = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                v_xr.push(read_uvarint(mv, &mut pos)? as i64);
            }
            let mut v_yr = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                v_yr.push(read_uvarint(mv, &mut pos)? as i64);
            }
            let mut cur_vn = 0usize;
            for i in 0..via_exc_cnt {
                cur_vn += vn_d[i];
                if cur_vn < net_count && active_mask[cur_vn] != 0 {
                    v1_vias_by_net
                        .entry(cur_vn)
                        .or_default()
                        .push((v_fl[i], v_tl[i], v_xr[i], v_yr[i]));
                }
            }
        } else {
            let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
            let int_cnt = read_uvarint(mv, &mut pos)? as usize;
            let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
            if ep_cnt
                .checked_add(int_cnt)
                .and_then(|s| s.checked_add(coord_cnt))
                != Some(via_exc_cnt)
            {
                return Err("Corrupt v2 via exception tier counts.".to_string());
            }
            if ep_cnt > 0 {
                let mut en_d = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    en_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut es_ids = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    es_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut e_refs = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    e_refs.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut cur_vn = 0usize;
                let mut prev_vn: isize = -1;
                let mut cur_ep = 0usize;
                for i in 0..ep_cnt {
                    cur_vn += en_d[i];
                    let ref_val = if ver >= 3 {
                        if (cur_vn as isize) != prev_vn {
                            cur_ep = 0;
                            prev_vn = cur_vn as isize;
                        }
                        cur_ep += e_refs[i];
                        cur_ep
                    } else {
                        e_refs[i]
                    };
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        ep_vias_by_net.entry(cur_vn).or_default().push((es_ids[i], ref_val));
                    }
                }
            }
            if int_cnt > 0 {
                let mut in_d = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    in_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut is_ids = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    is_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut i_segs = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    i_segs.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut i_offs = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    i_offs.push(read_uvarint(mv, &mut pos)? as i64);
                }
                let mut cur_vn = 0usize;
                let mut prev_vn: isize = -1;
                let mut cur_si = 0usize;
                for i in 0..int_cnt {
                    cur_vn += in_d[i];
                    let si_val = if ver >= 3 {
                        if (cur_vn as isize) != prev_vn {
                            cur_si = 0;
                            prev_vn = cur_vn as isize;
                        }
                        cur_si += i_segs[i];
                        cur_si
                    } else {
                        i_segs[i]
                    };
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        int_vias_by_net
                            .entry(cur_vn)
                            .or_default()
                            .push((is_ids[i], si_val, i_offs[i]));
                    }
                }
            }
            if coord_cnt > 0 {
                let mut cn_d = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    cn_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut cs_ids = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    cs_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut c_dx = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    c_dx.push(read_svarint(mv, &mut pos)?);
                }
                let mut c_dy = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    c_dy.push(read_svarint(mv, &mut pos)?);
                }
                let mut cur_vn = 0usize;
                for i in 0..coord_cnt {
                    cur_vn += cn_d[i];
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        coord_vias_by_net
                            .entry(cur_vn)
                            .or_default()
                            .push((cs_ids[i], c_dx[i], c_dy[i]));
                    }
                }
            }
        }
    } else if via_exc_cnt > 0 && taper_exc_cnt > 0 {
        if ver == 1 {
            skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
            pos += via_exc_cnt * 2;
            skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
        } else {
            let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
            let int_cnt = read_uvarint(mv, &mut pos)? as usize;
            let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
            if ep_cnt > 0 {
                skip_uvarints(mv, &mut pos, ep_cnt * 3)?;
            }
            if int_cnt > 0 {
                skip_uvarints(mv, &mut pos, int_cnt * 4)?;
            }
            if coord_cnt > 0 {
                skip_uvarints(mv, &mut pos, coord_cnt * 4)?;
            }
        }
    }

    // Stream 8: Taper exceptions
    let mut taper_map: FxHashMap<(u8, usize), f64> = FxHashMap::default();
    if taper_exc_cnt > 0 {
        if pos + taper_exc_cnt > mv.len() {
            return Err("Truncated taper kinds.".to_string());
        }
        let t_kinds = &mv[pos..pos + taper_exc_cnt];
        pos += taper_exc_cnt;
        let mut t_idx_d = Vec::with_capacity(taper_exc_cnt);
        for _ in 0..taper_exc_cnt {
            t_idx_d.push(read_uvarint(mv, &mut pos)? as usize);
        }
        let mut t_w_ids = Vec::with_capacity(taper_exc_cnt);
        for _ in 0..taper_exc_cnt {
            t_w_ids.push(read_uvarint(mv, &mut pos)? as usize);
        }
        let mut prev_k: i32 = -1;
        let mut prev_si: usize = 0;
        for i in 0..taper_exc_cnt {
            let k = t_kinds[i];
            if (k as i32) != prev_k {
                prev_k = k as i32;
                prev_si = 0;
            }
            prev_si += t_idx_d[i];
            let tw_i = t_w_ids[i];
            if tw_i < local_taper_vals.len() {
                taper_map.insert((k, prev_si), local_taper_vals[tw_i]);
            }
        }
    }

    let mut dlw = [0.05f64; 256];
    for (i, &w) in meta.layer_default_widths_um.iter().enumerate().take(256) {
        dlw[i] = w;
    }
    let mut ndr_width_cache: FxHashMap<(u8, u8), f64> = FxHashMap::default();
    let resolve_ndr_width = |lndr_id: u8, ll: u8, gidx: u32, cache: &mut FxHashMap<(u8, u8), f64>| -> f64 {
        if let Some(&w) = cache.get(&(lndr_id, ll)) {
            return w;
        }
        let mut w = dlw[(gidx as usize).min(255)];
        if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
            let rname = &local_ndr_names[(lndr_id - 1) as usize];
            if let Some((def_w, lmap)) = meta.ndr_layer_widths.get(rname) {
                let lname_up = if (ll as usize) < local_layer_names.len() {
                    local_layer_names[ll as usize].to_ascii_uppercase()
                } else {
                    format!("M{}", ll + 1)
                };
                if let Some(&lw) = lmap.get(&lname_up) {
                    if lw > 0.0 {
                        w = lw;
                    }
                } else if let Some(dw) = def_w {
                    if *dw > 0.0 {
                        w = *dw;
                    }
                }
            }
        }
        cache.insert((lndr_id, ll), w);
        w
    };

    let layer_filter_set: Option<FxHashSet<u32>> = task
        .layer_indices
        .as_ref()
        .map(|v| v.iter().copied().collect());
    let via_relevant_layers: Option<FxHashSet<u32>> = if let Some(ref lf) = layer_filter_set {
        if include_vias && !meta.default_via_pairs.is_empty() {
            let mut s = FxHashSet::default();
            for &(fl, tl) in &meta.default_via_pairs {
                if lf.contains(&fl) || lf.contains(&tl) {
                    s.insert(fl);
                    s.insert(tl);
                }
            }
            Some(s)
        } else {
            None
        }
    } else {
        None
    };

    let mut spec_gfl = Vec::with_capacity(spec_cnt);
    let mut spec_gtl = Vec::with_capacity(spec_cnt);
    if ver >= 2 && spec_cnt > 0 {
        for s_i in 0..spec_cnt {
            let mut ga = local_to_global_layer[spec_fl[s_i] as usize];
            let mut gb = local_to_global_layer[spec_tl[s_i] as usize];
            if ga > gb {
                std::mem::swap(&mut ga, &mut gb);
            }
            spec_gfl.push(ga);
            spec_gtl.push(gb);
        }
    }

    let track_implicit = include_vias && !meta.default_via_pairs.is_empty();
    let has_taper = !taper_map.is_empty();

    let mut seg_bytes: Vec<u8> =
        Vec::with_capacity(((active_h_total + active_v_total + active_d_total).min(max_segments)) * 24);
    let mut via_bytes: Vec<u8> = Vec::with_capacity(if include_vias { 4096 } else { 0 });
    let mut sample_names: Vec<String> = Vec::new();
    let mut matched_nets = 0usize;
    let mut added_segs = 0usize;
    let mut added_vias = 0usize;
    let mut truncated = false;
    let mut min_x = 1e30f64;
    let mut min_y = 1e30f64;
    let mut max_x = -1e30f64;
    let mut max_y = -1e30f64;

    // Hoisted reusable scratch buffers (eliminates tens of thousands of per-net heap allocs)
    let mut seg_refs: Vec<(i64, i64, i64, i64)> = Vec::new();
    let mut explicit_coords: FxHashSet<(u32, u32, i64, i64)> = FxHashSet::default();
    let mut net_h_segs: Vec<(u32, i64, i64, i64)> = Vec::new();
    let mut net_v_segs: Vec<(u32, i64, i64, i64)> = Vec::new();
    let mut net_d_eps: Vec<(u32, i64, i64)> = Vec::new();
    let mut small_pts_a: Vec<(i64, i64)> = Vec::new();
    let mut small_pts_b: Vec<(i64, i64)> = Vec::new();
    let mut small_common: Vec<(i64, i64)> = Vec::new();
    let mut ep_by_glayer: FxHashMap<u32, FxHashSet<(i64, i64)>> = FxHashMap::default();
    let mut h_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
    let mut v_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
    let mut common_set: FxHashSet<(i64, i64)> = FxHashSet::default();

    let mut h_glob_off = 0usize;
    let mut v_glob_off = 0usize;
    let mut d_glob_off = 0usize;
    let mut h_act_off = 0usize;
    let mut v_act_off = 0usize;
    let mut d_act_off = 0usize;
    let mut cur_ax = 0i64;
    let mut cur_ay = 0i64;

    for ni in 0..net_count {
        cur_ax += anchor_xd[ni];
        cur_ay += anchor_yd[ni];
        let hc = h_counts[ni];
        let vc = v_counts[ni];
        let dc = d_counts[ni];

        if active_mask[ni] == 0 {
            h_glob_off += hc;
            v_glob_off += vc;
            d_glob_off += dc;
            continue;
        }
        if has_bbox && ver < 4 && (cur_ax > q_bx1 || cur_ay > q_by1) {
            h_glob_off += hc;
            v_glob_off += vc;
            d_glob_off += dc;
            h_act_off += hc;
            v_act_off += vc;
            d_act_off += dc;
            continue;
        }
        if matched_nets >= max_nets || added_segs >= max_segments {
            truncated = true;
            break;
        }

        let lndr_id = ndr_by_net.get(&ni).copied().unwrap_or(0);
        let ndr_name_opt: Option<&str> = if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
            Some(local_ndr_names[(lndr_id - 1) as usize].as_str())
        } else {
            None
        };
        let tag = tag_override.unwrap_or(if ndr_name_opt.is_some() {
            NET_ROUTE_TAG_NDR
        } else {
            NET_ROUTE_TAG_NORMAL
        });
        let tag_shift = tag << 8;

        let seg_start_len = seg_bytes.len();
        let via_start_len = via_bytes.len();
        let mut cur_hx = cur_ax;
        let mut cur_hy = cur_ay;
        let mut cur_vx = cur_ax;
        let mut cur_vy = cur_ay;
        let mut cur_dx = cur_ax;
        let mut cur_dy = cur_ay;

        let net_ep_vias = if include_vias && ver >= 2 { ep_vias_by_net.get(&ni) } else { None };
        let net_int_vias = if include_vias && ver >= 2 { int_vias_by_net.get(&ni) } else { None };
        let need_seg_refs = net_ep_vias.is_some() || net_int_vias.is_some();
        seg_refs.clear();
        if need_seg_refs {
            seg_refs.reserve(hc + vc + dc);
        }

        let want_implicit_this_net = track_implicit && (max_vias == 0 || added_vias < max_vias);
        net_h_segs.clear();
        net_v_segs.clear();
        net_d_eps.clear();
        let mut touched_layers_mask: u64 = 0;
        let mut touched_high_layer = false;

        for k in 0..hc {
            let jg = h_glob_off + k;
            let ja = h_act_off + k;
            cur_hy += h_yd[ja];
            cur_hx += h_xd[ja];
            let x0_q = cur_hx;
            let x1_q = x0_q + h_ln[ja];
            let y_q = cur_hy;
            if need_seg_refs {
                seg_refs.push((x0_q, y_q, x1_q, y_q));
            }
            if has_bbox && (x1_q < q_bx0 || x0_q > q_bx1 || y_q < q_by0 || y_q > q_by1) {
                continue;
            }
            let ll = h_layers[jg];
            let gidx = local_to_global_layer[ll as usize];
            if want_implicit_this_net && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                net_h_segs.push((gidx, y_q, x0_q, x1_q));
                if gidx < 64 {
                    touched_layers_mask |= 1u64 << gidx;
                } else {
                    touched_high_layer = true;
                }
            }
            if let Some(ref lf) = layer_filter_set {
                if !lf.contains(&gidx) {
                    continue;
                }
            }
            if added_segs >= max_segments {
                truncated = true;
                break;
            }
            let w_u = if has_taper {
                taper_map.get(&(0u8, jg)).copied().unwrap_or_else(|| {
                    if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    }
                })
            } else if lndr_id == 0 {
                dlw[(gidx as usize).min(255)]
            } else {
                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
            };
            let x0_f = (x0_q as f64 * scale) as f32;
            let x1_f = (x1_q as f64 * scale) as f32;
            let y_f = (y_q as f64 * scale) as f32;
            if compute_bbox {
                let x0_d = x0_f as f64;
                let x1_d = x1_f as f64;
                let y_d = y_f as f64;
                min_x = min_x.min(x0_d).min(x1_d);
                max_x = max_x.max(x0_d).max(x1_d);
                min_y = min_y.min(y_d);
                max_y = max_y.max(y_d);
            }
            let uni_li = meta.remap_layer(gidx);
            push_f32_le(&mut seg_bytes, x0_f);
            push_f32_le(&mut seg_bytes, y_f);
            push_f32_le(&mut seg_bytes, x1_f);
            push_f32_le(&mut seg_bytes, y_f);
            push_f32_le(&mut seg_bytes, w_u as f32);
            push_f32_le(&mut seg_bytes, ((uni_li & 0xFF) | tag_shift) as f32);
            added_segs += 1;
        }

        if !truncated {
            for k in 0..vc {
                let jg = v_glob_off + k;
                let ja = v_act_off + k;
                cur_vx += v_xd[ja];
                cur_vy += v_yd[ja];
                let x_q = cur_vx;
                let y0_q = cur_vy;
                let y1_q = y0_q + v_ln[ja];
                if need_seg_refs {
                    seg_refs.push((x_q, y0_q, x_q, y1_q));
                }
                if has_bbox && (x_q < q_bx0 || x_q > q_bx1 || y1_q < q_by0 || y0_q > q_by1) {
                    continue;
                }
                let ll = v_layers[jg];
                let gidx = local_to_global_layer[ll as usize];
                if want_implicit_this_net && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                    net_v_segs.push((gidx, x_q, y0_q, y1_q));
                    if gidx < 64 {
                        touched_layers_mask |= 1u64 << gidx;
                    } else {
                        touched_high_layer = true;
                    }
                }
                if let Some(ref lf) = layer_filter_set {
                    if !lf.contains(&gidx) {
                        continue;
                    }
                }
                if added_segs >= max_segments {
                    truncated = true;
                    break;
                }
                let w_u = if has_taper {
                    taper_map.get(&(1u8, jg)).copied().unwrap_or_else(|| {
                        if lndr_id == 0 {
                            dlw[(gidx as usize).min(255)]
                        } else {
                            resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                        }
                    })
                } else if lndr_id == 0 {
                    dlw[(gidx as usize).min(255)]
                } else {
                    resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                };
                let x_f = (x_q as f64 * scale) as f32;
                let y0_f = (y0_q as f64 * scale) as f32;
                let y1_f = (y1_q as f64 * scale) as f32;
                if compute_bbox {
                    let x_d = x_f as f64;
                    let y0_d = y0_f as f64;
                    let y1_d = y1_f as f64;
                    min_x = min_x.min(x_d);
                    max_x = max_x.max(x_d);
                    min_y = min_y.min(y0_d).min(y1_d);
                    max_y = max_y.max(y0_d).max(y1_d);
                }
                let uni_li = meta.remap_layer(gidx);
                push_f32_le(&mut seg_bytes, x_f);
                push_f32_le(&mut seg_bytes, y0_f);
                push_f32_le(&mut seg_bytes, x_f);
                push_f32_le(&mut seg_bytes, y1_f);
                push_f32_le(&mut seg_bytes, w_u as f32);
                push_f32_le(&mut seg_bytes, ((uni_li & 0xFF) | tag_shift) as f32);
                added_segs += 1;
            }
        }

        if !truncated && dc > 0 {
            for k in 0..dc {
                let jg = d_glob_off + k;
                let ja = d_act_off + k;
                cur_dx += d_x0d[ja];
                cur_dy += d_y0d[ja];
                let x0_q = cur_dx;
                let y0_q = cur_dy;
                let x1_q = x0_q + d_dxv[ja];
                let y1_q = y0_q + d_dyv[ja];
                if need_seg_refs {
                    seg_refs.push((x0_q, y0_q, x1_q, y1_q));
                }
                if has_bbox
                    && (x0_q.max(x1_q) < q_bx0
                        || x0_q.min(x1_q) > q_bx1
                        || y0_q.max(y1_q) < q_by0
                        || y0_q.min(y1_q) > q_by1)
                {
                    continue;
                }
                let ll = d_layers[jg];
                let gidx = local_to_global_layer[ll as usize];
                if want_implicit_this_net && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx)) {
                    net_d_eps.push((gidx, x0_q, y0_q));
                    net_d_eps.push((gidx, x1_q, y1_q));
                    if gidx < 64 {
                        touched_layers_mask |= 1u64 << gidx;
                    } else {
                        touched_high_layer = true;
                    }
                }
                if let Some(ref lf) = layer_filter_set {
                    if !lf.contains(&gidx) {
                        continue;
                    }
                }
                if added_segs >= max_segments {
                    truncated = true;
                    break;
                }
                let w_u = if has_taper {
                    taper_map.get(&(2u8, jg)).copied().unwrap_or_else(|| {
                        if lndr_id == 0 {
                            dlw[(gidx as usize).min(255)]
                        } else {
                            resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                        }
                    })
                } else if lndr_id == 0 {
                    dlw[(gidx as usize).min(255)]
                } else {
                    resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                };
                let x0_f = (x0_q as f64 * scale) as f32;
                let y0_f = (y0_q as f64 * scale) as f32;
                let x1_f = (x1_q as f64 * scale) as f32;
                let y1_f = (y1_q as f64 * scale) as f32;
                if compute_bbox {
                    min_x = min_x.min(x0_f as f64).min(x1_f as f64);
                    max_x = max_x.max(x0_f as f64).max(x1_f as f64);
                    min_y = min_y.min(y0_f as f64).min(y1_f as f64);
                    max_y = max_y.max(y0_f as f64).max(y1_f as f64);
                }
                let uni_li = meta.remap_layer(gidx);
                push_f32_le(&mut seg_bytes, x0_f);
                push_f32_le(&mut seg_bytes, y0_f);
                push_f32_le(&mut seg_bytes, x1_f);
                push_f32_le(&mut seg_bytes, y1_f);
                push_f32_le(&mut seg_bytes, w_u as f32);
                push_f32_le(&mut seg_bytes, ((uni_li & 0xFF) | tag_shift) as f32);
                added_segs += 1;
            }
        }

        h_glob_off += hc;
        v_glob_off += vc;
        d_glob_off += dc;
        h_act_off += hc;
        v_act_off += vc;
        d_act_off += dc;

        if include_vias && !truncated && (max_vias == 0 || added_vias < max_vias) {
            explicit_coords.clear();
            let mut emit_via = |fl: u32, tl: u32, vx: i64, vy: i64| {
                if max_vias > 0 && added_vias >= max_vias {
                    return;
                }
                if has_bbox && (vx < q_bx0 || vx > q_bx1 || vy < q_by0 || vy > q_by1) {
                    return;
                }
                if let Some(ref lf) = layer_filter_set {
                    if !lf.contains(&fl) && !lf.contains(&tl) {
                        return;
                    }
                }
                let ufl = meta.remap_layer(fl);
                let utl = meta.remap_layer(tl);
                push_f32_le(&mut via_bytes, (vx as f64 * scale) as f32);
                push_f32_le(&mut via_bytes, (vy as f64 * scale) as f32);
                push_f32_le(&mut via_bytes, (ufl & 0xFF) as f32);
                push_f32_le(&mut via_bytes, ((utl & 0xFF) | tag_shift) as f32);
                added_vias += 1;
            };

            if ver == 1 {
                if let Some(nv) = v1_vias_by_net.get(&ni) {
                    for &(lfl, ltl, vxr, vyr) in nv {
                        let vx = cur_ax + vxr;
                        let vy = cur_ay + vyr;
                        let mut fl = local_to_global_layer[lfl as usize];
                        let mut tl = local_to_global_layer[ltl as usize];
                        if fl > tl {
                            std::mem::swap(&mut fl, &mut tl);
                        }
                        explicit_coords.insert((fl, tl, vx, vy));
                        emit_via(fl, tl, vx, vy);
                    }
                }
            } else {
                if let Some(ev) = net_ep_vias {
                    for &(sp_id, ep_ref) in ev {
                        let seg_idx = ep_ref >> 1;
                        if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                            let (sx0, sy0, sx1, sy1) = seg_refs[seg_idx];
                            let (vx, vy) = if (ep_ref & 1) != 0 { (sx1, sy1) } else { (sx0, sy0) };
                            let fl = spec_gfl[sp_id];
                            let tl = spec_gtl[sp_id];
                            explicit_coords.insert((fl, tl, vx, vy));
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                }
                if let Some(iv) = net_int_vias {
                    for &(sp_id, seg_idx, off_g) in iv {
                        if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                            let (sx0, sy0, _, _) = seg_refs[seg_idx];
                            let (vx, vy) = if seg_idx < hc {
                                (sx0 + off_g, sy0)
                            } else {
                                (sx0, sy0 + off_g)
                            };
                            let fl = spec_gfl[sp_id];
                            let tl = spec_gtl[sp_id];
                            explicit_coords.insert((fl, tl, vx, vy));
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                }
                if let Some(cv) = coord_vias_by_net.get(&ni) {
                    let mut cx = cur_ax;
                    let mut cy = cur_ay;
                    for &(sp_id, dx_g, dy_g) in cv {
                        cx += dx_g;
                        cy += dy_g;
                        if sp_id < spec_cnt {
                            let fl = spec_gfl[sp_id];
                            let tl = spec_gtl[sp_id];
                            explicit_coords.insert((fl, tl, cx, cy));
                            emit_via(fl, tl, cx, cy);
                        }
                    }
                }
            }

            let has_multi_layer = touched_high_layer || touched_layers_mask.count_ones() >= 2;
            if want_implicit_this_net && has_multi_layer {
                let total_via_segs = net_h_segs.len() + net_v_segs.len() + (net_d_eps.len() >> 1);
                if total_via_segs <= 24 {
                    // L1-resident zero-allocation fast path (covers ~95% of signal nets)
                    let pt_on_layer_small = |layer: u32, vx: i64, vy: i64| -> bool {
                        for &(g, y, x0, x1) in &net_h_segs {
                            if g == layer && y == vy && x0 <= vx && vx <= x1 {
                                return true;
                            }
                        }
                        for &(g, x, y0, y1) in &net_v_segs {
                            if g == layer && x == vx && y0 <= vy && vy <= y1 {
                                return true;
                            }
                        }
                        false
                    };
                    for &(fl, tl) in &meta.default_via_pairs {
                        if !touched_high_layer {
                            if fl >= 64
                                || tl >= 64
                                || (touched_layers_mask & (1u64 << fl)) == 0
                                || (touched_layers_mask & (1u64 << tl)) == 0
                            {
                                continue;
                            }
                        }
                        if let Some(ref lf) = layer_filter_set {
                            if !lf.contains(&fl) && !lf.contains(&tl) {
                                continue;
                            }
                        }
                        small_pts_a.clear();
                        small_pts_b.clear();
                        for &(g, y, x0, x1) in &net_h_segs {
                            if g == fl {
                                small_pts_a.push((x0, y));
                                small_pts_a.push((x1, y));
                            } else if g == tl {
                                small_pts_b.push((x0, y));
                                small_pts_b.push((x1, y));
                            }
                        }
                        for &(g, x, y0, y1) in &net_v_segs {
                            if g == fl {
                                small_pts_a.push((x, y0));
                                small_pts_a.push((x, y1));
                            } else if g == tl {
                                small_pts_b.push((x, y0));
                                small_pts_b.push((x, y1));
                            }
                        }
                        for &(g, x, y) in &net_d_eps {
                            if g == fl {
                                small_pts_a.push((x, y));
                            } else if g == tl {
                                small_pts_b.push((x, y));
                            }
                        }
                        if small_pts_a.is_empty() || small_pts_b.is_empty() {
                            continue;
                        }
                        let has_bare = meta.bare_set.contains(&(fl, tl));
                        small_common.clear();
                        for &(vx, vy) in &small_pts_a {
                            if (small_pts_b.contains(&(vx, vy)) || pt_on_layer_small(tl, vx, vy))
                                && !small_common.contains(&(vx, vy))
                            {
                                small_common.push((vx, vy));
                            }
                        }
                        for &(vx, vy) in &small_pts_b {
                            if !small_common.contains(&(vx, vy)) && pt_on_layer_small(fl, vx, vy) {
                                small_common.push((vx, vy));
                            }
                        }
                        for &(vx, vy) in &small_common {
                            if !explicit_coords.is_empty() && explicit_coords.contains(&(fl, tl, vx, vy)) {
                                continue;
                            }
                            if !has_bare {
                                let oc = orient_code_pair_small(fl, tl, vx, vy, &net_h_segs, &net_v_segs);
                                let mut matched = oc != 0 && meta.orient_set.contains(&(fl, tl, oc));
                                if !matched && !meta.width_set.is_empty() {
                                    let ndr_r = ndr_name_opt.and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                    let r_fl = ndr_r.and_then(|r| r.get(fl as usize).copied()).unwrap_or(0);
                                    let r_tl = ndr_r.and_then(|r| r.get(tl as usize).copied()).unwrap_or(0);
                                    let wc = r_fl * 5 + r_tl;
                                    matched = (oc != 0 && meta.width_set.contains(&(fl, tl, oc, wc)))
                                        || meta.width_set.contains(&(fl, tl, 0, wc));
                                }
                                if !matched {
                                    continue;
                                }
                            }
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                } else {
                    // Large high-fanout net fallback reusing hoisted hash maps
                    ep_by_glayer.clear();
                    h_by_ly.clear();
                    v_by_lx.clear();
                    for &(g, y, x0, x1) in &net_h_segs {
                        let pts = ep_by_glayer.entry(g).or_default();
                        pts.insert((x0, y));
                        pts.insert((x1, y));
                        h_by_ly.entry((g, y)).or_default().push((x0, x1));
                    }
                    for &(g, x, y0, y1) in &net_v_segs {
                        let pts = ep_by_glayer.entry(g).or_default();
                        pts.insert((x, y0));
                        pts.insert((x, y1));
                        v_by_lx.entry((g, x)).or_default().push((y0, y1));
                    }
                    for &(g, x, y) in &net_d_eps {
                        ep_by_glayer.entry(g).or_default().insert((x, y));
                    }
                    let pt_on_layer = |layer: u32, vx: i64, vy: i64| -> bool {
                        if let Some(hs) = h_by_ly.get(&(layer, vy)) {
                            for &(x0, x1) in hs {
                                if x0 <= vx && vx <= x1 {
                                    return true;
                                }
                            }
                        }
                        if let Some(vs) = v_by_lx.get(&(layer, vx)) {
                            for &(y0, y1) in vs {
                                if y0 <= vy && vy <= y1 {
                                    return true;
                                }
                            }
                        }
                        false
                    };
                    for &(fl, tl) in &meta.default_via_pairs {
                        if !touched_high_layer {
                            if fl >= 64
                                || tl >= 64
                                || (touched_layers_mask & (1u64 << fl)) == 0
                                || (touched_layers_mask & (1u64 << tl)) == 0
                            {
                                continue;
                            }
                        }
                        let (Some(pts_a), Some(pts_b)) = (ep_by_glayer.get(&fl), ep_by_glayer.get(&tl)) else {
                            continue;
                        };
                        if let Some(ref lf) = layer_filter_set {
                            if !lf.contains(&fl) && !lf.contains(&tl) {
                                continue;
                            }
                        }
                        let has_bare = meta.bare_set.contains(&(fl, tl));
                        common_set.clear();
                        for &(vx, vy) in pts_a {
                            if pts_b.contains(&(vx, vy)) || pt_on_layer(tl, vx, vy) {
                                common_set.insert((vx, vy));
                            }
                        }
                        for &(vx, vy) in pts_b {
                            if !common_set.contains(&(vx, vy)) && pt_on_layer(fl, vx, vy) {
                                common_set.insert((vx, vy));
                            }
                        }
                        for &(vx, vy) in &common_set {
                            if !explicit_coords.is_empty() && explicit_coords.contains(&(fl, tl, vx, vy)) {
                                continue;
                            }
                            if !has_bare {
                                let oc = orient_code_pair(fl, tl, vx, vy, &h_by_ly, &v_by_lx);
                                let mut matched = oc != 0 && meta.orient_set.contains(&(fl, tl, oc));
                                if !matched && !meta.width_set.is_empty() {
                                    let ndr_r = ndr_name_opt.and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                    let r_fl = ndr_r.and_then(|r| r.get(fl as usize).copied()).unwrap_or(0);
                                    let r_tl = ndr_r.and_then(|r| r.get(tl as usize).copied()).unwrap_or(0);
                                    let wc = r_fl * 5 + r_tl;
                                    matched = (oc != 0 && meta.width_set.contains(&(fl, tl, oc, wc)))
                                        || meta.width_set.contains(&(fl, tl, 0, wc));
                                }
                                if !matched {
                                    continue;
                                }
                            }
                            emit_via(fl, tl, vx, vy);
                        }
                    }
                }
            }
        }

        let wrote_anything = seg_bytes.len() > seg_start_len || via_bytes.len() > via_start_len;
        if (has_bbox || layer_filter_set.is_some()) && !wrote_anything {
            continue;
        }
        matched_nets += 1;
        if !names.is_empty() && sample_names.len() < max_net_names {
            sample_names.push(names[ni].clone());
        }
        if truncated {
            break;
        }
    }

    Ok(SoaChunkOut {
        seg_bytes,
        via_bytes,
        sample_names,
        matched_nets,
        added_segs,
        added_vias,
        truncated,
        min_x,
        min_y,
        max_x,
        max_y,
    })
}

/// Decode one chunk into full `DecNet` structs (used by hit-test, summary, and ECO diff).
fn decode_chunk_nets(
    task: &ChunkTask,
    meta: &LayerMeta,
    target_nets: Option<&HashSet<String>>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    include_vias: bool,
) -> Result<Vec<DecNet>, String> {
    let owned_raw: Vec<u8>;
    let task_bytes = task.chunk_bytes.as_slice();
    let mv: &[u8] = if task.is_framed {
        owned_raw = unpack_net_route_frame_raw(task_bytes, NET_ROUTE_ARTIFACT_TYPE_CHUNK)?;
        &owned_raw
    } else {
        task_bytes
    };

    if mv.len() < 36 || &mv[0..4] != NET_ROUTE_CHUNK_BODY_MAGIC {
        return Err("Corrupt DAFPNET1 chunk body header.".to_string());
    }
    let ver = u32::from_le_bytes([mv[4], mv[5], mv[6], mv[7]]);
    if !(1..=4).contains(&ver) {
        return Err(format!("Unsupported NETC chunk version {ver}."));
    }
    let net_count = u32::from_le_bytes([mv[8], mv[9], mv[10], mv[11]]) as usize;
    let h_cnt = u32::from_le_bytes([mv[12], mv[13], mv[14], mv[15]]) as usize;
    let v_cnt = u32::from_le_bytes([mv[16], mv[17], mv[18], mv[19]]) as usize;
    let d_cnt = u32::from_le_bytes([mv[20], mv[21], mv[22], mv[23]]) as usize;
    let via_exc_cnt = u32::from_le_bytes([mv[24], mv[25], mv[26], mv[27]]) as usize;
    let ndr_exc_cnt = u32::from_le_bytes([mv[28], mv[29], mv[30], mv[31]]) as usize;
    let taper_exc_cnt = u32::from_le_bytes([mv[32], mv[33], mv[34], mv[35]]) as usize;
    let mut pos = 36usize;

    if net_count == 0 {
        return Ok(Vec::new());
    }

    let skip_bs = task.skip_bitset.as_ref().map(|s| s.as_slice());
    let only_bs = task.only_bitset.as_ref().map(|s| s.as_slice());
    if skip_bs.is_some() || only_bs.is_some() {
        let mut any_alive = false;
        for ni in 0..net_count {
            if !check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                && check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                any_alive = true;
                break;
            }
        }
        if !any_alive {
            return Ok(Vec::new());
        }
    }

    let chunk_coord_gcd = read_uvarint(mv, &mut pos)?.max(1);
    let local_layer_names = read_str_table(mv, &mut pos)?;
    let local_ndr_names = read_str_table(mv, &mut pos)?;
    let local_via_names = read_str_table(mv, &mut pos)?;
    let taper_tbl_cnt = read_uvarint(mv, &mut pos)? as usize;
    let t_bytes = taper_tbl_cnt
        .checked_mul(4)
        .ok_or_else(|| "Truncated taper width table in DAFPNET1 chunk.".to_string())?;
    if t_bytes > mv.len().saturating_sub(pos) {
        return Err("Truncated taper width table in DAFPNET1 chunk.".to_string());
    }
    let mut local_taper_vals: Vec<f64> = Vec::with_capacity(taper_tbl_cnt);
    if taper_tbl_cnt > 0 {
        for i in 0..taper_tbl_cnt {
            let o = pos + i * 4;
            local_taper_vals.push(round5(
                f32::from_le_bytes([mv[o], mv[o + 1], mv[o + 2], mv[o + 3]]) as f64,
            ));
        }
        pos += t_bytes;
    }

    let mut spec_cnt = 0usize;
    let mut spec_fl: &[u8] = &[];
    let mut spec_tl: &[u8] = &[];
    let mut spec_vm_ids: Vec<usize> = Vec::new();
    if ver >= 2 && via_exc_cnt > 0 {
        spec_cnt = read_uvarint(mv, &mut pos)? as usize;
        if spec_cnt > 0 {
            let spec_bytes = spec_cnt
                .checked_mul(2)
                .ok_or_else(|| "Truncated via spec table in DAFPNET1 chunk.".to_string())?;
            if spec_bytes > mv.len().saturating_sub(pos) {
                return Err("Truncated via spec table in DAFPNET1 chunk.".to_string());
            }
            spec_fl = &mv[pos..pos + spec_cnt];
            pos += spec_cnt;
            spec_tl = &mv[pos..pos + spec_cnt];
            pos += spec_cnt;
            spec_vm_ids.reserve(spec_cnt.min(mv.len()));
            for _ in 0..spec_cnt {
                spec_vm_ids.push(read_uvarint(mv, &mut pos)? as usize);
            }
        }
    }

    let mut global_layer_id_by_name: FxHashMap<&str, u32> = FxHashMap::default();
    for (i, nm) in meta.global_metal_layers.iter().enumerate() {
        global_layer_id_by_name.insert(nm.as_str(), i as u32);
    }
    let mut local_to_global_layer = [0u32; 256];
    for i in 0..256 {
        local_to_global_layer[i] = if i < local_layer_names.len() {
            global_layer_id_by_name
                .get(local_layer_names[i].as_str())
                .copied()
                .unwrap_or(i as u32)
        } else {
            i as u32
        };
    }

    let mut prefix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
    for _ in 0..net_count {
        prefix_lens.push(read_uvarint(mv, &mut pos)? as usize);
    }
    let mut suffix_lens: Vec<usize> = Vec::with_capacity(net_count.min(mv.len()));
    let mut total_suf: usize = 0;
    for _ in 0..net_count {
        let sl = read_uvarint(mv, &mut pos)? as usize;
        suffix_lens.push(sl);
        total_suf = total_suf
            .checked_add(sl)
            .ok_or_else(|| "Corrupt front-coded net names in DAFPNET1 chunk.".to_string())?;
    }
    if total_suf > mv.len().saturating_sub(pos) {
        return Err("Corrupt front-coded net names in DAFPNET1 chunk.".to_string());
    }

    let mut names: Vec<String> = Vec::with_capacity(net_count);
    let mut name_match_mask: Option<Vec<u8>> = if target_nets.is_some() {
        Some(vec![0u8; net_count])
    } else {
        None
    };
    let mut any_nm_match = false;
    let mut prev_b: Vec<u8> = Vec::new();
    for i in 0..net_count {
        let plen = prefix_lens[i];
        let slen = suffix_lens[i];
        if plen > prev_b.len() {
            return Err("Corrupt prefix len in DAFPNET1 chunk.".to_string());
        }
        prev_b.truncate(plen);
        prev_b.extend_from_slice(&mv[pos..pos + slen]);
        pos += slen;
        let nm = String::from_utf8_lossy(&prev_b).into_owned();
        if let Some(ref mut mm) = name_match_mask {
            if !check_tombstoned(skip_bs, task.skip_bit_offset + i)
                && check_only_bit(only_bs, task.only_bit_offset + i)
                && target_nets.map_or(true, |s| s.contains(&nm))
            {
                mm[i] = 1;
                any_nm_match = true;
            }
        }
        names.push(nm);
    }
    if name_match_mask.is_some() && !any_nm_match {
        return Ok(Vec::new());
    }

    let mut anchor_xd: Vec<i64> = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        anchor_xd.push(read_svarint(mv, &mut pos)?);
    }
    let mut anchor_yd: Vec<i64> = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        anchor_yd.push(read_svarint(mv, &mut pos)?);
    }
    let mut net_bw: Vec<i64> = Vec::new();
    let mut net_bh: Vec<i64> = Vec::new();
    if ver >= 4 {
        net_bw.reserve(net_count);
        net_bh.reserve(net_count);
        for _ in 0..net_count {
            net_bw.push(read_uvarint(mv, &mut pos)? as i64);
        }
        for _ in 0..net_count {
            net_bh.push(read_uvarint(mv, &mut pos)? as i64);
        }
    }

    let scale = meta.base_coord_scale * (chunk_coord_gcd as f64);
    let has_bbox = bbox_um.is_some();
    let (bx0, by0, bx1, by1) = bbox_um.unwrap_or((0.0, 0.0, 0.0, 0.0));
    let (q_bx0, q_by0, q_bx1, q_by1) = if has_bbox {
        (
            (bx0 / scale).floor() as i64 - 1,
            (by0 / scale).floor() as i64 - 1,
            (bx1 / scale).ceil() as i64 + 1,
            (by1 / scale).ceil() as i64 + 1,
        )
    } else {
        (0, 0, 0, 0)
    };

    let mut active_mask: Vec<u8> = vec![0u8; net_count];
    let mut any_active = false;
    if has_bbox && ver >= 4 {
        let mut ax = 0i64;
        let mut ay = 0i64;
        for ni in 0..net_count {
            ax += anchor_xd[ni];
            ay += anchor_yd[ni];
            if check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                || !check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                continue;
            }
            if let Some(ref mm) = name_match_mask {
                if mm[ni] == 0 {
                    continue;
                }
            }
            if ax <= q_bx1 && ay <= q_by1 && ax + net_bw[ni] >= q_bx0 && ay + net_bh[ni] >= q_by0 {
                active_mask[ni] = 1;
                any_active = true;
            }
        }
    } else {
        for ni in 0..net_count {
            if check_tombstoned(skip_bs, task.skip_bit_offset + ni)
                || !check_only_bit(only_bs, task.only_bit_offset + ni)
            {
                continue;
            }
            if let Some(ref mm) = name_match_mask {
                if mm[ni] == 0 {
                    continue;
                }
            }
            active_mask[ni] = 1;
            any_active = true;
        }
    }
    if !any_active {
        return Ok(Vec::new());
    }

    // Stream 2: NDR
    let mut ndr_by_net: FxHashMap<usize, u8> = FxHashMap::default();
    if ndr_exc_cnt > 0 {
        let mut ndr_d = Vec::with_capacity(ndr_exc_cnt);
        for _ in 0..ndr_exc_cnt {
            ndr_d.push(read_uvarint(mv, &mut pos)? as usize);
        }
        if pos + ndr_exc_cnt > mv.len() {
            return Err("Truncated NDR stream.".to_string());
        }
        let ndr_vals = &mv[pos..pos + ndr_exc_cnt];
        pos += ndr_exc_cnt;
        let mut cur_n = 0usize;
        for i in 0..ndr_exc_cnt {
            cur_n += ndr_d[i];
            if cur_n < net_count && active_mask[cur_n] != 0 {
                ndr_by_net.insert(cur_n, ndr_vals[i]);
            }
        }
    }

    // Stream 3: counts
    let mut h_counts = Vec::with_capacity(net_count.min(mv.len()));
    let mut h_sum = 0usize;
    for _ in 0..net_count {
        let c = read_uvarint(mv, &mut pos)? as usize;
        h_sum = h_sum
            .checked_add(c)
            .ok_or_else(|| "Corrupt H segment count sum in DAFPNET1 chunk.".to_string())?;
        h_counts.push(c);
    }
    if h_sum > h_cnt {
        return Err("H segment count sum exceeds chunk header h_cnt.".to_string());
    }
    let mut v_counts = Vec::with_capacity(net_count.min(mv.len()));
    let mut v_sum = 0usize;
    for _ in 0..net_count {
        let c = read_uvarint(mv, &mut pos)? as usize;
        v_sum = v_sum
            .checked_add(c)
            .ok_or_else(|| "Corrupt V segment count sum in DAFPNET1 chunk.".to_string())?;
        v_counts.push(c);
    }
    if v_sum > v_cnt {
        return Err("V segment count sum exceeds chunk header v_cnt.".to_string());
    }
    let d_counts = if d_cnt > 0 {
        let mut v = Vec::with_capacity(net_count.min(mv.len()));
        let mut d_sum = 0usize;
        for _ in 0..net_count {
            let c = read_uvarint(mv, &mut pos)? as usize;
            d_sum = d_sum
                .checked_add(c)
                .ok_or_else(|| "Corrupt D segment count sum in DAFPNET1 chunk.".to_string())?;
            v.push(c);
        }
        if d_sum > d_cnt {
            return Err("D segment count sum exceeds chunk header d_cnt.".to_string());
        }
        v
    } else {
        vec![0usize; net_count]
    };

    // Stream 4: H
    if pos + h_cnt > mv.len() {
        return Err("Truncated H layers.".to_string());
    }
    let h_layers = &mv[pos..pos + h_cnt];
    pos += h_cnt;
    let mut h_yd = Vec::with_capacity(h_cnt);
    for _ in 0..h_cnt {
        h_yd.push(read_svarint(mv, &mut pos)?);
    }
    let mut h_xd = Vec::with_capacity(h_cnt);
    for _ in 0..h_cnt {
        h_xd.push(read_svarint(mv, &mut pos)?);
    }
    let mut h_ln = Vec::with_capacity(h_cnt);
    for _ in 0..h_cnt {
        h_ln.push(read_uvarint(mv, &mut pos)? as i64);
    }

    // Stream 5: V
    if pos + v_cnt > mv.len() {
        return Err("Truncated V layers.".to_string());
    }
    let v_layers = &mv[pos..pos + v_cnt];
    pos += v_cnt;
    let mut v_xd = Vec::with_capacity(v_cnt);
    for _ in 0..v_cnt {
        v_xd.push(read_svarint(mv, &mut pos)?);
    }
    let mut v_yd = Vec::with_capacity(v_cnt);
    for _ in 0..v_cnt {
        v_yd.push(read_svarint(mv, &mut pos)?);
    }
    let mut v_ln = Vec::with_capacity(v_cnt);
    for _ in 0..v_cnt {
        v_ln.push(read_uvarint(mv, &mut pos)? as i64);
    }

    // Stream 6: D
    if pos + d_cnt > mv.len() {
        return Err("Truncated D layers.".to_string());
    }
    let d_layers = &mv[pos..pos + d_cnt];
    pos += d_cnt;
    let mut d_x0d = Vec::with_capacity(d_cnt);
    for _ in 0..d_cnt {
        d_x0d.push(read_svarint(mv, &mut pos)?);
    }
    let mut d_y0d = Vec::with_capacity(d_cnt);
    for _ in 0..d_cnt {
        d_y0d.push(read_svarint(mv, &mut pos)?);
    }
    let mut d_dxv = Vec::with_capacity(d_cnt);
    for _ in 0..d_cnt {
        d_dxv.push(read_svarint(mv, &mut pos)?);
    }
    let mut d_dyv = Vec::with_capacity(d_cnt);
    for _ in 0..d_cnt {
        d_dyv.push(read_svarint(mv, &mut pos)?);
    }

    // Stream 7: Via exceptions (including v1 via master IDs!)
    let mut v1_vias_by_net: FxHashMap<usize, Vec<(u8, u8, i64, i64, usize)>> = FxHashMap::default();
    let mut ep_vias_by_net: FxHashMap<usize, Vec<(usize, usize)>> = FxHashMap::default();
    let mut int_vias_by_net: FxHashMap<usize, Vec<(usize, usize, i64)>> = FxHashMap::default();
    let mut coord_vias_by_net: FxHashMap<usize, Vec<(usize, i64, i64)>> = FxHashMap::default();

    if via_exc_cnt > 0 && include_vias {
        if ver == 1 {
            let mut vn_d = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                vn_d.push(read_uvarint(mv, &mut pos)? as usize);
            }
            let mut v_vm = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                v_vm.push(read_uvarint(mv, &mut pos)? as usize);
            }
            if pos + via_exc_cnt * 2 > mv.len() {
                return Err("Truncated v1 via layers.".to_string());
            }
            let v_fl = &mv[pos..pos + via_exc_cnt];
            pos += via_exc_cnt;
            let v_tl = &mv[pos..pos + via_exc_cnt];
            pos += via_exc_cnt;
            let mut v_xr = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                v_xr.push(read_uvarint(mv, &mut pos)? as i64);
            }
            let mut v_yr = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                v_yr.push(read_uvarint(mv, &mut pos)? as i64);
            }
            let mut cur_vn = 0usize;
            for i in 0..via_exc_cnt {
                cur_vn += vn_d[i];
                if cur_vn < net_count && active_mask[cur_vn] != 0 {
                    v1_vias_by_net
                        .entry(cur_vn)
                        .or_default()
                        .push((v_fl[i], v_tl[i], v_xr[i], v_yr[i], v_vm[i]));
                }
            }
        } else {
            let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
            let int_cnt = read_uvarint(mv, &mut pos)? as usize;
            let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
            if ep_cnt
                .checked_add(int_cnt)
                .and_then(|s| s.checked_add(coord_cnt))
                != Some(via_exc_cnt)
            {
                return Err("Corrupt v2 via exception tier counts.".to_string());
            }
            if ep_cnt > 0 {
                let mut en_d = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    en_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut es_ids = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    es_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut e_refs = Vec::with_capacity(ep_cnt);
                for _ in 0..ep_cnt {
                    e_refs.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut cur_vn = 0usize;
                let mut prev_vn: isize = -1;
                let mut cur_ep = 0usize;
                for i in 0..ep_cnt {
                    cur_vn += en_d[i];
                    let ref_val = if ver >= 3 {
                        if (cur_vn as isize) != prev_vn {
                            cur_ep = 0;
                            prev_vn = cur_vn as isize;
                        }
                        cur_ep += e_refs[i];
                        cur_ep
                    } else {
                        e_refs[i]
                    };
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        ep_vias_by_net.entry(cur_vn).or_default().push((es_ids[i], ref_val));
                    }
                }
            }
            if int_cnt > 0 {
                let mut in_d = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    in_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut is_ids = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    is_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut i_segs = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    i_segs.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut i_offs = Vec::with_capacity(int_cnt);
                for _ in 0..int_cnt {
                    i_offs.push(read_uvarint(mv, &mut pos)? as i64);
                }
                let mut cur_vn = 0usize;
                let mut prev_vn: isize = -1;
                let mut cur_si = 0usize;
                for i in 0..int_cnt {
                    cur_vn += in_d[i];
                    let si_val = if ver >= 3 {
                        if (cur_vn as isize) != prev_vn {
                            cur_si = 0;
                            prev_vn = cur_vn as isize;
                        }
                        cur_si += i_segs[i];
                        cur_si
                    } else {
                        i_segs[i]
                    };
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        int_vias_by_net
                            .entry(cur_vn)
                            .or_default()
                            .push((is_ids[i], si_val, i_offs[i]));
                    }
                }
            }
            if coord_cnt > 0 {
                let mut cn_d = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    cn_d.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut cs_ids = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    cs_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
                let mut c_dx = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    c_dx.push(read_svarint(mv, &mut pos)?);
                }
                let mut c_dy = Vec::with_capacity(coord_cnt);
                for _ in 0..coord_cnt {
                    c_dy.push(read_svarint(mv, &mut pos)?);
                }
                let mut cur_vn = 0usize;
                for i in 0..coord_cnt {
                    cur_vn += cn_d[i];
                    if cur_vn < net_count && active_mask[cur_vn] != 0 {
                        coord_vias_by_net
                            .entry(cur_vn)
                            .or_default()
                            .push((cs_ids[i], c_dx[i], c_dy[i]));
                    }
                }
            }
        }
    } else if via_exc_cnt > 0 && taper_exc_cnt > 0 {
        if ver == 1 {
            skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
            pos += via_exc_cnt * 2;
            skip_uvarints(mv, &mut pos, via_exc_cnt * 2)?;
        } else {
            let ep_cnt = read_uvarint(mv, &mut pos)? as usize;
            let int_cnt = read_uvarint(mv, &mut pos)? as usize;
            let coord_cnt = read_uvarint(mv, &mut pos)? as usize;
            if ep_cnt > 0 {
                skip_uvarints(mv, &mut pos, ep_cnt * 3)?;
            }
            if int_cnt > 0 {
                skip_uvarints(mv, &mut pos, int_cnt * 4)?;
            }
            if coord_cnt > 0 {
                skip_uvarints(mv, &mut pos, coord_cnt * 4)?;
            }
        }
    }

    // Stream 8: Taper exceptions
    let mut taper_map: FxHashMap<(u8, usize), f64> = FxHashMap::default();
    if taper_exc_cnt > 0 {
        if pos + taper_exc_cnt > mv.len() {
            return Err("Truncated taper kinds.".to_string());
        }
        let t_kinds = &mv[pos..pos + taper_exc_cnt];
        pos += taper_exc_cnt;
        let mut t_idx_d = Vec::with_capacity(taper_exc_cnt);
        for _ in 0..taper_exc_cnt {
            t_idx_d.push(read_uvarint(mv, &mut pos)? as usize);
        }
        let mut t_w_ids = Vec::with_capacity(taper_exc_cnt);
        for _ in 0..taper_exc_cnt {
            t_w_ids.push(read_uvarint(mv, &mut pos)? as usize);
        }
        let mut prev_k: i32 = -1;
        let mut prev_si: usize = 0;
        for i in 0..taper_exc_cnt {
            let k = t_kinds[i];
            if (k as i32) != prev_k {
                prev_k = k as i32;
                prev_si = 0;
            }
            prev_si += t_idx_d[i];
            let tw_i = t_w_ids[i];
            if tw_i < local_taper_vals.len() {
                taper_map.insert((k, prev_si), local_taper_vals[tw_i]);
            }
        }
    }

    let mut dlw = [0.05f64; 256];
    for (i, &w) in meta.layer_default_widths_um.iter().enumerate().take(256) {
        dlw[i] = w;
    }
    let mut ndr_width_cache: FxHashMap<(u8, u8), f64> = FxHashMap::default();
    let resolve_ndr_width = |lndr_id: u8, ll: u8, gidx: u32, cache: &mut FxHashMap<(u8, u8), f64>| -> f64 {
        if let Some(&w) = cache.get(&(lndr_id, ll)) {
            return w;
        }
        let mut w = dlw[(gidx as usize).min(255)];
        if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
            let rname = &local_ndr_names[(lndr_id - 1) as usize];
            if let Some((def_w, lmap)) = meta.ndr_layer_widths.get(rname) {
                let lname_up = if (ll as usize) < local_layer_names.len() {
                    local_layer_names[ll as usize].to_ascii_uppercase()
                } else {
                    format!("M{}", ll + 1)
                };
                if let Some(&lw) = lmap.get(&lname_up) {
                    if lw > 0.0 {
                        w = lw;
                    }
                } else if let Some(dw) = def_w {
                    if *dw > 0.0 {
                        w = *dw;
                    }
                }
            }
        }
        cache.insert((lndr_id, ll), w);
        w
    };

    let layer_filter_set: Option<FxHashSet<u32>> = task
        .layer_indices
        .as_ref()
        .map(|v| v.iter().copied().collect());
    let track_implicit = include_vias && !meta.default_via_pairs.is_empty();
    let has_taper = !taper_map.is_empty();

    let mut out_nets: Vec<DecNet> = Vec::new();
    let mut h_off = 0usize;
    let mut v_off = 0usize;
    let mut d_off = 0usize;
    let mut cur_ax = 0i64;
    let mut cur_ay = 0i64;

    for ni in 0..net_count {
        cur_ax += anchor_xd[ni];
        cur_ay += anchor_yd[ni];
        let hc = h_counts[ni];
        let vc = v_counts[ni];
        let dc = d_counts[ni];

        if active_mask[ni] == 0 {
            h_off += hc;
            v_off += vc;
            d_off += dc;
            continue;
        }
        if has_bbox && ver < 4 && (cur_ax > q_bx1 || cur_ay > q_by1) {
            h_off += hc;
            v_off += vc;
            d_off += dc;
            continue;
        }

        let lndr_id = ndr_by_net.get(&ni).copied().unwrap_or(0);
        let ndr_name_opt: Option<String> = if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
            Some(local_ndr_names[(lndr_id - 1) as usize].clone())
        } else {
            None
        };

        let mut cur_hx = cur_ax;
        let mut cur_hy = cur_ay;
        let mut cur_vx = cur_ax;
        let mut cur_vy = cur_ay;
        let mut cur_dx = cur_ax;
        let mut cur_dy = cur_ay;

        let net_ep_vias = if include_vias && ver >= 2 { ep_vias_by_net.get(&ni) } else { None };
        let net_int_vias = if include_vias && ver >= 2 { int_vias_by_net.get(&ni) } else { None };
        let need_seg_refs = net_ep_vias.is_some() || net_int_vias.is_some();
        let mut seg_refs: Vec<(i64, i64, i64, i64)> = if need_seg_refs {
            Vec::with_capacity(hc + vc + dc)
        } else {
            Vec::new()
        };

        let mut ep_by_glayer: FxHashMap<u32, FxHashSet<(i64, i64)>> = FxHashMap::default();
        let mut h_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
        let mut v_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
        let track_taper_width = track_implicit && !meta.width_set.is_empty() && has_taper;
        let mut h_tw_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64, Option<f64>)>> = FxHashMap::default();
        let mut v_tw_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64, Option<f64>)>> = FxHashMap::default();
        let mut d_tw_by_lpt: FxHashMap<(u32, i64, i64), u8> = FxHashMap::default();

        let mut segs: Vec<DecSeg> = Vec::with_capacity(hc + vc + dc);

        for j in h_off..h_off + hc {
            cur_hy += h_yd[j];
            cur_hx += h_xd[j];
            let x0_q = cur_hx;
            let x1_q = x0_q + h_ln[j];
            let y_q = cur_hy;
            if need_seg_refs {
                seg_refs.push((x0_q, y_q, x1_q, y_q));
            }
            let ll = h_layers[j];
            let gidx = local_to_global_layer[ll as usize];
            if track_implicit {
                let pts = ep_by_glayer.entry(gidx).or_default();
                pts.insert((x0_q, y_q));
                pts.insert((x1_q, y_q));
                h_by_ly.entry((gidx, y_q)).or_default().push((x0_q, x1_q));
                if track_taper_width {
                    let tw_opt = taper_map.get(&(0u8, j)).copied();
                    h_tw_by_ly.entry((gidx, y_q)).or_default().push((x0_q, x1_q, tw_opt));
                }
            }
            if let Some(ref lf) = layer_filter_set {
                if !lf.contains(&gidx) {
                    continue;
                }
            }
            let x0_u = round4(x0_q as f64 * scale);
            let x1_u = round4(x1_q as f64 * scale);
            let y_u = round4(y_q as f64 * scale);
            if has_bbox && (x1_u < bx0 || x0_u > bx1 || y_u < by0 || y_u > by1) {
                continue;
            }
            let w_u = if has_taper {
                taper_map.get(&(0u8, j)).copied().unwrap_or_else(|| {
                    if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    }
                })
            } else if lndr_id == 0 {
                dlw[(gidx as usize).min(255)]
            } else {
                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
            };
            let lname = local_layer_names
                .get(ll as usize)
                .cloned()
                .unwrap_or_else(|| format!("M{}", ll + 1));
            segs.push(DecSeg {
                layer_name: lname,
                gidx,
                uni_li: meta.remap_layer(gidx),
                x0: x0_u,
                y0: y_u,
                x1: x1_u,
                y1: y_u,
                width: w_u,
                orient: 0,
            });
        }

        for j in v_off..v_off + vc {
            cur_vx += v_xd[j];
            cur_vy += v_yd[j];
            let x_q = cur_vx;
            let y0_q = cur_vy;
            let y1_q = y0_q + v_ln[j];
            if need_seg_refs {
                seg_refs.push((x_q, y0_q, x_q, y1_q));
            }
            let ll = v_layers[j];
            let gidx = local_to_global_layer[ll as usize];
            if track_implicit {
                let pts = ep_by_glayer.entry(gidx).or_default();
                pts.insert((x_q, y0_q));
                pts.insert((x_q, y1_q));
                v_by_lx.entry((gidx, x_q)).or_default().push((y0_q, y1_q));
                if track_taper_width {
                    let tw_opt = taper_map.get(&(1u8, j)).copied();
                    v_tw_by_lx.entry((gidx, x_q)).or_default().push((y0_q, y1_q, tw_opt));
                }
            }
            if let Some(ref lf) = layer_filter_set {
                if !lf.contains(&gidx) {
                    continue;
                }
            }
            let x_u = round4(x_q as f64 * scale);
            let y0_u = round4(y0_q as f64 * scale);
            let y1_u = round4(y1_q as f64 * scale);
            if has_bbox && (x_u < bx0 || x_u > bx1 || y1_u < by0 || y0_u > by1) {
                continue;
            }
            let w_u = if has_taper {
                taper_map.get(&(1u8, j)).copied().unwrap_or_else(|| {
                    if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    }
                })
            } else if lndr_id == 0 {
                dlw[(gidx as usize).min(255)]
            } else {
                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
            };
            let lname = local_layer_names
                .get(ll as usize)
                .cloned()
                .unwrap_or_else(|| format!("M{}", ll + 1));
            segs.push(DecSeg {
                layer_name: lname,
                gidx,
                uni_li: meta.remap_layer(gidx),
                x0: x_u,
                y0: y0_u,
                x1: x_u,
                y1: y1_u,
                width: w_u,
                orient: 1,
            });
        }

        for j in d_off..d_off + dc {
            cur_dx += d_x0d[j];
            cur_dy += d_y0d[j];
            let x0_q = cur_dx;
            let y0_q = cur_dy;
            let x1_q = x0_q + d_dxv[j];
            let y1_q = y0_q + d_dyv[j];
            if need_seg_refs {
                seg_refs.push((x0_q, y0_q, x1_q, y1_q));
            }
            let ll = d_layers[j];
            let gidx = local_to_global_layer[ll as usize];
            if track_implicit {
                let pts = ep_by_glayer.entry(gidx).or_default();
                pts.insert((x0_q, y0_q));
                pts.insert((x1_q, y1_q));
                if track_taper_width {
                    let dr = if let Some(&tw_v) = taper_map.get(&(2u8, j)) {
                        LayerMeta::width_ratio_to_class_rank(tw_v, dlw[(gidx as usize).min(255)])
                    } else {
                        ndr_name_opt
                            .as_deref()
                            .and_then(|nm| meta.ndr_rank_by_name.get(nm))
                            .and_then(|r| r.get(gidx as usize).copied())
                            .unwrap_or(0)
                    };
                    for &(px, py) in &[(x0_q, y0_q), (x1_q, y1_q)] {
                        let e = d_tw_by_lpt.entry((gidx, px, py)).or_insert(0);
                        if dr > *e {
                            *e = dr;
                        }
                    }
                }
            }
            if let Some(ref lf) = layer_filter_set {
                if !lf.contains(&gidx) {
                    continue;
                }
            }
            let x0_u = round4(x0_q as f64 * scale);
            let y0_u = round4(y0_q as f64 * scale);
            let x1_u = round4(x1_q as f64 * scale);
            let y1_u = round4(y1_q as f64 * scale);
            if has_bbox
                && (x0_u.max(x1_u) < bx0
                    || x0_u.min(x1_u) > bx1
                    || y0_u.max(y1_u) < by0
                    || y0_u.min(y1_u) > by1)
            {
                continue;
            }
            let w_u = if has_taper {
                taper_map.get(&(2u8, j)).copied().unwrap_or_else(|| {
                    if lndr_id == 0 {
                        dlw[(gidx as usize).min(255)]
                    } else {
                        resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
                    }
                })
            } else if lndr_id == 0 {
                dlw[(gidx as usize).min(255)]
            } else {
                resolve_ndr_width(lndr_id, ll, gidx, &mut ndr_width_cache)
            };
            let lname = local_layer_names
                .get(ll as usize)
                .cloned()
                .unwrap_or_else(|| format!("M{}", ll + 1));
            segs.push(DecSeg {
                layer_name: lname,
                gidx,
                uni_li: meta.remap_layer(gidx),
                x0: x0_u,
                y0: y0_u,
                x1: x1_u,
                y1: y1_u,
                width: w_u,
                orient: 2,
            });
        }

        h_off += hc;
        v_off += vc;
        d_off += dc;

        let mut vias: Vec<DecVia> = Vec::new();
        if include_vias {
            let mut explicit_coords: FxHashSet<(u32, u32, i64, i64)> = FxHashSet::default();
            let mut emit_explicit = |lfl: u8, ltl: u8, vx: i64, vy: i64, lvm_idx: usize| {
                let mut fl = local_to_global_layer[lfl as usize];
                let mut tl = local_to_global_layer[ltl as usize];
                let (fl_name, tl_name) = if fl > tl {
                    std::mem::swap(&mut fl, &mut tl);
                    (
                        local_layer_names
                            .get(ltl as usize)
                            .cloned()
                            .unwrap_or_else(|| format!("M{}", fl + 1)),
                        local_layer_names
                            .get(lfl as usize)
                            .cloned()
                            .unwrap_or_else(|| format!("M{}", tl + 1)),
                    )
                } else {
                    (
                        local_layer_names
                            .get(lfl as usize)
                            .cloned()
                            .unwrap_or_else(|| format!("M{}", fl + 1)),
                        local_layer_names
                            .get(ltl as usize)
                            .cloned()
                            .unwrap_or_else(|| format!("M{}", tl + 1)),
                    )
                };
                explicit_coords.insert((fl, tl, vx, vy));
                if let Some(ref lf) = layer_filter_set {
                    if !lf.contains(&fl) && !lf.contains(&tl) {
                        return;
                    }
                }
                let x_u = round4(vx as f64 * scale);
                let y_u = round4(vy as f64 * scale);
                if has_bbox && (x_u < bx0 || x_u > bx1 || y_u < by0 || y_u > by1) {
                    return;
                }
                let vm_name = local_via_names
                    .get(lvm_idx)
                    .cloned()
                    .unwrap_or_else(|| format!("VIA_{fl}_{tl}"));
                vias.push(DecVia {
                    master: vm_name,
                    from_layer: fl_name,
                    to_layer: tl_name,
                    from_gidx: fl,
                    to_gidx: tl,
                    x: x_u,
                    y: y_u,
                    implicit: false,
                });
            };

            if ver == 1 {
                if let Some(nv) = v1_vias_by_net.get(&ni) {
                    for &(lfl, ltl, vxr, vyr, lvm) in nv {
                        emit_explicit(lfl, ltl, cur_ax + vxr, cur_ay + vyr, lvm);
                    }
                }
            } else {
                if let Some(ev) = net_ep_vias {
                    for &(sp_id, ep_ref) in ev {
                        let seg_idx = ep_ref >> 1;
                        if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                            let (sx0, sy0, sx1, sy1) = seg_refs[seg_idx];
                            let (vx, vy) = if (ep_ref & 1) != 0 { (sx1, sy1) } else { (sx0, sy0) };
                            emit_explicit(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id]);
                        }
                    }
                }
                if let Some(iv) = net_int_vias {
                    for &(sp_id, seg_idx, off_g) in iv {
                        if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                            let (sx0, sy0, _, _) = seg_refs[seg_idx];
                            let (vx, vy) = if seg_idx < hc {
                                (sx0 + off_g, sy0)
                            } else {
                                (sx0, sy0 + off_g)
                            };
                            emit_explicit(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id]);
                        }
                    }
                }
                if let Some(cv) = coord_vias_by_net.get(&ni) {
                    let mut cx = cur_ax;
                    let mut cy = cur_ay;
                    for &(sp_id, dx_g, dy_g) in cv {
                        cx += dx_g;
                        cy += dy_g;
                        if sp_id < spec_cnt {
                            emit_explicit(spec_fl[sp_id], spec_tl[sp_id], cx, cy, spec_vm_ids[sp_id]);
                        }
                    }
                }
            }

            if !ep_by_glayer.is_empty() {
                let pt_on_layer = |layer: u32, vx: i64, vy: i64| -> bool {
                    if let Some(hs) = h_by_ly.get(&(layer, vy)) {
                        for &(x0, x1) in hs {
                            if x0 <= vx && vx <= x1 {
                                return true;
                            }
                        }
                    }
                    if let Some(vs) = v_by_lx.get(&(layer, vx)) {
                        for &(y0, y1) in vs {
                            if y0 <= vy && vy <= y1 {
                                return true;
                            }
                        }
                    }
                    false
                };
                for &(fl, tl) in &meta.default_via_pairs {
                    let (Some(pts_a), Some(pts_b)) = (ep_by_glayer.get(&fl), ep_by_glayer.get(&tl)) else {
                        continue;
                    };
                    if let Some(ref lf) = layer_filter_set {
                        if !lf.contains(&fl) && !lf.contains(&tl) {
                            continue;
                        }
                    }
                    let mut common: BTreeSet<(i64, i64)> = BTreeSet::new();
                    for &(vx, vy) in pts_a {
                        if pts_b.contains(&(vx, vy)) || pt_on_layer(tl, vx, vy) {
                            common.insert((vx, vy));
                        }
                    }
                    for &(vx, vy) in pts_b {
                        if !common.contains(&(vx, vy)) && pt_on_layer(fl, vx, vy) {
                            common.insert((vx, vy));
                        }
                    }
                    if common.is_empty() {
                        continue;
                    }
                    let fl_name = meta.layer_name(fl);
                    let tl_name = meta.layer_name(tl);
                    let has_orient_or_width = !meta.orient_set.is_empty() || !meta.width_set.is_empty();
                    for (vx, vy) in common {
                        if explicit_coords.contains(&(fl, tl, vx, vy)) {
                            continue;
                        }
                        let oc = if has_orient_or_width {
                            orient_code_pair(fl, tl, vx, vy, &h_by_ly, &v_by_lx)
                        } else {
                            0
                        };
                        let taper_ranks = if track_taper_width {
                            let ndr_r = ndr_name_opt
                                .as_deref()
                                .and_then(|nm| meta.ndr_rank_by_name.get(nm));
                            let layer_rank_at = |gl: u32| -> u8 {
                                let base_r = ndr_r.and_then(|r| r.get(gl as usize).copied()).unwrap_or(0);
                                let dw = dlw[(gl as usize).min(255)];
                                let mut best: i16 = -1;
                                if let Some(hs) = h_tw_by_ly.get(&(gl, vy)) {
                                    for &(s0, s1, tw_opt) in hs {
                                        if s0 <= vx && vx <= s1 {
                                            let rr = match tw_opt {
                                                Some(w) => LayerMeta::width_ratio_to_class_rank(w, dw),
                                                None => base_r,
                                            } as i16;
                                            if rr > best {
                                                best = rr;
                                            }
                                        }
                                    }
                                }
                                if let Some(vs) = v_tw_by_lx.get(&(gl, vx)) {
                                    for &(s0, s1, tw_opt) in vs {
                                        if s0 <= vy && vy <= s1 {
                                            let rr = match tw_opt {
                                                Some(w) => LayerMeta::width_ratio_to_class_rank(w, dw),
                                                None => base_r,
                                            } as i16;
                                            if rr > best {
                                                best = rr;
                                            }
                                        }
                                    }
                                }
                                if let Some(&dr) = d_tw_by_lpt.get(&(gl, vx, vy)) {
                                    if (dr as i16) > best {
                                        best = dr as i16;
                                    }
                                }
                                if best < 0 { base_r } else { best as u8 }
                            };
                            Some((layer_rank_at(fl), layer_rank_at(tl)))
                        } else {
                            None
                        };
                        let Some(vm_name) = meta.resolve_implicit_via_master(fl, tl, oc, ndr_name_opt.as_deref(), taper_ranks) else {
                            continue;
                        };
                        let x_u = round4(vx as f64 * scale);
                        let y_u = round4(vy as f64 * scale);
                        if has_bbox && (x_u < bx0 || x_u > bx1 || y_u < by0 || y_u > by1) {
                            continue;
                        }
                        vias.push(DecVia {
                            master: vm_name,
                            from_layer: fl_name.clone(),
                            to_layer: tl_name.clone(),
                            from_gidx: fl,
                            to_gidx: tl,
                            x: x_u,
                            y: y_u,
                            implicit: true,
                        });
                    }
                }
            }
        }

        if (has_bbox || layer_filter_set.is_some()) && segs.is_empty() && vias.is_empty() {
            continue;
        }
        out_nets.push(DecNet {
            name: names[ni].clone(),
            ndr_name: ndr_name_opt,
            segs,
            vias,
        });
    }

    Ok(out_nets)
}

// ── 1. Rayon-Parallel Multi-Chunk WebGL2 SoA Batch Decoder ───────────────────

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    layer_metas,
    chunks,
    target_nets,
    net_prefix,
    bbox_um,
    include_vias,
    max_nets,
    max_segments,
    max_net_names,
    tag_override,
    compute_data_bbox,
    num_threads,
    max_vias = 0
))]
pub fn decode_net_route_chunks_batch_rs<'py>(
    py: Python<'py>,
    layer_metas: &Bound<'py, PyList>,
    chunks: &Bound<'py, PyList>,
    target_nets: Option<HashSet<String>>,
    net_prefix: Option<String>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    include_vias: bool,
    max_nets: usize,
    max_segments: usize,
    max_net_names: usize,
    tag_override: Option<u32>,
    compute_data_bbox: bool,
    num_threads: usize,
    max_vias: usize,
) -> PyResult<Py<PyDict>> {
    let metas = extract_layer_metas(layer_metas)?;
    let tasks_guard = extract_chunk_tasks(py, chunks)?;
    let tasks = &tasks_guard.tasks;

    let res = py.allow_threads(|| -> Result<(Vec<u8>, Vec<u8>, Vec<String>, usize, usize, usize, bool, Option<[f64; 4]>), String> {
        if tasks.is_empty() {
            return Ok((Vec::new(), Vec::new(), Vec::new(), 0, 0, 0, false, None));
        }
        let eff = if num_threads == 0 {
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8)
        } else {
            num_threads.clamp(1, 32)
        };
        let pool_opt = if eff > 1 && tasks.len() > 1 {
            Some(build_pool(eff)?)
        } else {
            None
        };

        let mut seg_bytes = Vec::with_capacity(max_segments.min(65_536).saturating_mul(24));
        let mut via_bytes = Vec::new();
        let mut sample_names: Vec<String> = Vec::new();
        let mut matched_nets = 0usize;
        let mut added_segs = 0usize;
        let mut added_vias = 0usize;
        let mut truncated = false;
        let mut min_x = 1e30f64;
        let mut min_y = 1e30f64;
        let mut max_x = -1e30f64;
        let mut max_y = -1e30f64;

        // Deterministic wave-based parallel decoding: once a wave fills max_segments/max_nets,
        // remaining waves are never decompressed or decoded (5-8x less work on dense 2.5M-cell dies).
        let wave_size = if eff <= 1 { 1 } else { eff.max(4) };
        for wave in tasks.chunks(wave_size) {
            let rem_nets_wave = max_nets.saturating_sub(matched_nets);
            let rem_segs_wave = max_segments.saturating_sub(added_segs);
            let probing_overflow = rem_nets_wave == 0 || rem_segs_wave == 0;
            let wave_max_nets = if probing_overflow { 1 } else { rem_nets_wave };
            let wave_max_segs = if probing_overflow { 1 } else { rem_segs_wave };
            let rem_vias_wave = if max_vias > 0 {
                max_vias.saturating_sub(added_vias)
            } else {
                0
            };
            let include_vias_wave = !probing_overflow && include_vias && (max_vias == 0 || rem_vias_wave > 0);
            let rem_names_wave = if probing_overflow {
                0
            } else {
                max_net_names.saturating_sub(sample_names.len())
            };

            let run_one = |t: &ChunkTask| -> Result<SoaChunkOut, String> {
                let meta = metas
                    .get(t.layer_k)
                    .ok_or_else(|| format!("Invalid layer_k {}", t.layer_k))?;
                decode_chunk_soa(
                    t,
                    meta,
                    target_nets.as_ref(),
                    net_prefix.as_deref(),
                    bbox_um,
                    include_vias_wave,
                    wave_max_nets,
                    wave_max_segs,
                    rem_vias_wave,
                    rem_names_wave,
                    tag_override,
                    compute_data_bbox && !probing_overflow,
                )
            };

            let per_chunk: Vec<SoaChunkOut> = if let Some(ref pool) = pool_opt {
                if wave.len() > 1 {
                    pool.install(|| wave.par_iter().map(run_one).collect::<Result<Vec<_>, _>>())?
                } else {
                    wave.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
                }
            } else {
                wave.iter().map(run_one).collect::<Result<Vec<_>, _>>()?
            };

            for (ci, c) in per_chunk.into_iter().enumerate() {
                if matched_nets >= max_nets || added_segs >= max_segments {
                    if c.matched_nets > 0 || c.added_segs > 0 || c.truncated {
                        truncated = true;
                        break;
                    }
                    continue;
                }
                let rem_segs = max_segments - added_segs;
                let rem_nets = max_nets - matched_nets;
                if c.added_segs <= rem_segs && c.matched_nets <= rem_nets {
                    seg_bytes.extend_from_slice(&c.seg_bytes);
                    if max_vias > 0 {
                        let rem_v = max_vias.saturating_sub(added_vias);
                        let take_v = c.added_vias.min(rem_v);
                        if take_v > 0 {
                            via_bytes.extend_from_slice(&c.via_bytes[..take_v * 16]);
                            added_vias += take_v;
                        }
                    } else {
                        via_bytes.extend_from_slice(&c.via_bytes);
                        added_vias += c.added_vias;
                    }
                    added_segs += c.added_segs;
                    matched_nets += c.matched_nets;
                    if compute_data_bbox && c.added_segs > 0 {
                        min_x = min_x.min(c.min_x);
                        min_y = min_y.min(c.min_y);
                        max_x = max_x.max(c.max_x);
                        max_y = max_y.max(c.max_y);
                    }
                    for nm in c.sample_names {
                        if sample_names.len() >= max_net_names {
                            break;
                        }
                        sample_names.push(nm);
                    }
                    if c.truncated {
                        truncated = true;
                        break;
                    }
                } else {
                    // Boundary chunk exceeded remaining wave budget: re-decode this single chunk
                    // with exact remaining caps so segments, vias, matched_nets, sample_names, and
                    // data_bbox_um remain 100% consistent (never drops vias or over-emits past max_nets).
                    let t = &wave[ci];
                    let meta = metas
                        .get(t.layer_k)
                        .ok_or_else(|| format!("Invalid layer_k {}", t.layer_k))?;
                    let rem_v = if max_vias > 0 {
                        max_vias.saturating_sub(added_vias)
                    } else {
                        0
                    };
                    let inc_v = include_vias && (max_vias == 0 || rem_v > 0);
                    let rem_n_names = max_net_names.saturating_sub(sample_names.len());
                    let exact = decode_chunk_soa(
                        t,
                        meta,
                        target_nets.as_ref(),
                        net_prefix.as_deref(),
                        bbox_um,
                        inc_v,
                        rem_nets,
                        rem_segs,
                        rem_v,
                        rem_n_names,
                        tag_override,
                        compute_data_bbox,
                    )?;
                    seg_bytes.extend_from_slice(&exact.seg_bytes);
                    via_bytes.extend_from_slice(&exact.via_bytes);
                    added_segs += exact.added_segs;
                    added_vias += exact.added_vias;
                    matched_nets += exact.matched_nets;
                    if compute_data_bbox && exact.added_segs > 0 {
                        min_x = min_x.min(exact.min_x);
                        min_y = min_y.min(exact.min_y);
                        max_x = max_x.max(exact.max_x);
                        max_y = max_y.max(exact.max_y);
                    }
                    for nm in exact.sample_names {
                        if sample_names.len() >= max_net_names {
                            break;
                        }
                        sample_names.push(nm);
                    }
                    truncated = true;
                    break;
                }
            }
            if truncated {
                break;
            }
        }

        let bbox_out = if compute_data_bbox && min_x <= max_x {
            Some([round3(min_x), round3(min_y), round3(max_x), round3(max_y)])
        } else {
            None
        };
        Ok((
            seg_bytes,
            via_bytes,
            sample_names,
            matched_nets,
            added_segs,
            added_vias,
            truncated,
            bbox_out,
        ))
    });
    drop(tasks_guard);

    let (seg_bytes, via_bytes, sample_names, matched_nets, added_segs, added_vias, truncated, bbox_out) =
        res.map_err(PyValueError::new_err)?;
    let out = PyDict::new(py);
    out.set_item("seg_f32_bytes", PyBytes::new(py, &seg_bytes))?;
    out.set_item("via_f32_bytes", PyBytes::new(py, &via_bytes))?;
    out.set_item("sample_names", PyList::new(py, &sample_names)?)?;
    out.set_item("matched_nets", matched_nets)?;
    out.set_item("added_segs", added_segs)?;
    out.set_item("added_vias", added_vias)?;
    out.set_item("truncated", truncated)?;
    if let Some(bb) = bbox_out {
        out.set_item("data_bbox_um", PyList::new(py, &bb)?)?;
    } else {
        out.set_item("data_bbox_um", py.None())?;
    }
    Ok(out.unbind())
}

// ── 1B. Native Rust Pre-Bucketing + Zero-Copy DAFPNRB1 Binary Packer ─────────

const NRB_MAGIC: &[u8; 8] = b"DAFPNRB1";
const NRB_HEADER_BYTES: usize = 40;
const NRB_FLAG_TRUNCATED: u32 = 1;
const NRB_FLAG_PREBUCKETED: u32 = 2;
const NRB_MAX_METAL_SLOTS: usize = 24;
const NRB_TILE_GRID: usize = 8;
const NRB_LOCAL_TILES: usize = NRB_TILE_GRID * NRB_TILE_GRID; // 64
const NRB_SPAN_TILE: usize = NRB_LOCAL_TILES; // 64 (dedicated long-wire bucket)
const NRB_WIRE_TILE_STRIDE: usize = NRB_LOCAL_TILES + 1; // 65

#[inline]
fn fmt_min_coord(s: &mut String, v: f32) {
    let val = if v.is_finite() {
        ((v as f64) * 1000.0).floor() / 1000.0
    } else {
        0.0
    };
    let _ = write!(s, "{val}");
}

#[inline]
fn fmt_max_coord(s: &mut String, v: f32) {
    let val = if v.is_finite() {
        ((v as f64) * 1000.0).ceil() / 1000.0
    } else {
        0.0
    };
    let _ = write!(s, "{val}");
}

#[inline]
fn read_f32_le(buf: &[u8], off: usize) -> f32 {
    f32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

/// Counting-sort SoA segment & via byte chunks into spatially coherent `(diffGroup, layer, 8x8 tile + span)`
/// buckets and emit a complete `DAFPNRB1` binary payload in ONE GIL-free contiguous allocation.
/// Clients seeing `NET_ROUTE_RENDER_FLAG_PREBUCKETED` (bit 1) upload directly to WebGL2 with zero JS sorting.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    seg_chunks,
    via_chunks,
    net_count,
    chunks_read,
    chunks_total,
    truncated,
    is_diff_mode,
    meta_json_bytes,
    prebucket = true
))]
pub fn pack_net_route_render_binary_rs<'py>(
    py: Python<'py>,
    seg_chunks: Vec<Py<PyBytes>>,
    via_chunks: Vec<Py<PyBytes>>,
    net_count: usize,
    chunks_read: usize,
    chunks_total: usize,
    truncated: bool,
    is_diff_mode: bool,
    meta_json_bytes: &[u8],
    prebucket: bool,
) -> PyResult<Py<PyBytes>> {
    let seg_slices: Vec<PySlice> = seg_chunks
        .iter()
        .map(|b| PySlice::from_bytes(b.as_bytes(py)))
        .collect();
    let via_slices: Vec<PySlice> = via_chunks
        .iter()
        .map(|b| PySlice::from_bytes(b.as_bytes(py)))
        .collect();
    let meta_in = PySlice::from_bytes(meta_json_bytes);

    let payload = py
        .allow_threads(|| -> Result<Vec<u8>, String> {
            let mut total_seg_bytes = 0usize;
            for s in &seg_slices {
                let len = s.as_slice().len();
                if len % 24 != 0 {
                    return Err("Segment byte chunk length must be a multiple of 24.".to_string());
                }
                total_seg_bytes += len;
            }
            let mut total_via_bytes = 0usize;
            for s in &via_slices {
                let len = s.as_slice().len();
                if len % 16 != 0 {
                    return Err("Via byte chunk length must be a multiple of 16.".to_string());
                }
                total_via_bytes += len;
            }
            let seg_count = total_seg_bytes / 24;
            let via_count = total_via_bytes / 16;

            let meta_raw = meta_in.as_slice();
            let mut extra_json = String::new();
            let did_prebucket = prebucket;

            let mut out = Vec::with_capacity(
                NRB_HEADER_BYTES + total_seg_bytes + total_via_bytes + meta_raw.len() + 16_384,
            );
            out.resize(NRB_HEADER_BYTES + total_seg_bytes + total_via_bytes, 0u8);

            if !prebucket {
                let mut dst = NRB_HEADER_BYTES;
                for s in &seg_slices {
                    let b = s.as_slice();
                    out[dst..dst + b.len()].copy_from_slice(b);
                    dst += b.len();
                }
                for s in &via_slices {
                    let b = s.as_slice();
                    out[dst..dst + b.len()].copy_from_slice(b);
                    dst += b.len();
                }
            } else {
                let diff_groups: usize = if is_diff_mode { 2 } else { 1 };
                let mut max_wire_w: f32 = 0.0;

                // ── Segments: (diffGroup, layerSlot, 8x8 local tile + 1 long-wire span bucket) ──
                let mut wire_buckets_json = String::new();
                if seg_count > 0 {
                    let mut g_min_x = f32::INFINITY;
                    let mut g_min_y = f32::INFINITY;
                    let mut g_max_x = f32::NEG_INFINITY;
                    let mut g_max_y = f32::NEG_INFINITY;

                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let o = i * 24;
                            let x0 = read_f32_le(b, o);
                            let y0 = read_f32_le(b, o + 4);
                            let x1 = read_f32_le(b, o + 8);
                            let y1 = read_f32_le(b, o + 12);
                            let w = read_f32_le(b, o + 16);
                            if w > max_wire_w {
                                max_wire_w = w;
                            }
                            let (lx0, lx1) = if x0 < x1 { (x0, x1) } else { (x1, x0) };
                            let (ly0, ly1) = if y0 < y1 { (y0, y1) } else { (y1, y0) };
                            if lx0 < g_min_x {
                                g_min_x = lx0;
                            }
                            if ly0 < g_min_y {
                                g_min_y = ly0;
                            }
                            if lx1 > g_max_x {
                                g_max_x = lx1;
                            }
                            if ly1 > g_max_y {
                                g_max_y = ly1;
                            }
                        }
                    }

                    let span_x = (g_max_x - g_min_x).max(1e-4);
                    let span_y = (g_max_y - g_min_y).max(1e-4);
                    let inv_span_x = (NRB_TILE_GRID as f32) / span_x;
                    let inv_span_y = (NRB_TILE_GRID as f32) / span_y;
                    let span_lim_x = (span_x / (NRB_TILE_GRID as f32)) * 1.5;
                    let span_lim_y = (span_y / (NRB_TILE_GRID as f32)) * 1.5;
                    let total_buckets = diff_groups * NRB_MAX_METAL_SLOTS * NRB_WIRE_TILE_STRIDE;

                    let mut counts = vec![0u32; total_buckets];
                    let mut b_min_x = vec![f32::INFINITY; total_buckets];
                    let mut b_min_y = vec![f32::INFINITY; total_buckets];
                    let mut b_max_x = vec![f32::NEG_INFINITY; total_buckets];
                    let mut b_max_y = vec![f32::NEG_INFINITY; total_buckets];
                    let mut assign = vec![0u16; seg_count];

                    let mut idx = 0usize;
                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let o = i * 24;
                            let x0 = read_f32_le(b, o);
                            let y0 = read_f32_le(b, o + 4);
                            let x1 = read_f32_le(b, o + 8);
                            let y1 = read_f32_le(b, o + 12);
                            let packed = read_f32_le(b, o + 20).round() as i32;
                            let slot = (packed & 0xFF).clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32) as usize;
                            let tag = (packed >> 8) & 0xFF;
                            let dg = if is_diff_mode {
                                if tag == 0 { 0 } else { 1 }
                            } else {
                                0
                            };
                            let (lx0, lx1) = if x0 < x1 { (x0, x1) } else { (x1, x0) };
                            let (ly0, ly1) = if y0 < y1 { (y0, y1) } else { (y1, y0) };
                            let tile = if (lx1 - lx0) > span_lim_x || (ly1 - ly0) > span_lim_y {
                                NRB_SPAN_TILE
                            } else {
                                let mx = (x0 + x1) * 0.5;
                                let my = (y0 + y1) * 0.5;
                                let tx = (((mx - g_min_x) * inv_span_x).floor() as i32)
                                    .clamp(0, (NRB_TILE_GRID - 1) as i32) as usize;
                                let ty = (((my - g_min_y) * inv_span_y).floor() as i32)
                                    .clamp(0, (NRB_TILE_GRID - 1) as i32) as usize;
                                ty * NRB_TILE_GRID + tx
                            };
                            let bid = (dg * NRB_MAX_METAL_SLOTS + slot) * NRB_WIRE_TILE_STRIDE + tile;
                            assign[idx] = bid as u16;
                            idx += 1;
                            counts[bid] += 1;
                            if lx0 < b_min_x[bid] {
                                b_min_x[bid] = lx0;
                            }
                            if ly0 < b_min_y[bid] {
                                b_min_y[bid] = ly0;
                            }
                            if lx1 > b_max_x[bid] {
                                b_max_x[bid] = lx1;
                            }
                            if ly1 > b_max_y[bid] {
                                b_max_y[bid] = ly1;
                            }
                        }
                    }

                    let mut write_cursor = vec![0usize; total_buckets];
                    let mut cur = 0usize;
                    let mut first_b = true;
                    for bid in 0..total_buckets {
                        let c = counts[bid] as usize;
                        write_cursor[bid] = cur;
                        if c > 0 {
                            let layer_group = bid / NRB_WIRE_TILE_STRIDE;
                            let dg = layer_group / NRB_MAX_METAL_SLOTS;
                            let slot = layer_group % NRB_MAX_METAL_SLOTS;
                            let lmask = 1u32 << slot;
                            let is_ctx = if is_diff_mode && dg == 0 { 1u32 } else { 0u32 };
                            if !first_b {
                                wire_buckets_json.push(',');
                            }
                            first_b = false;
                            let _ = write!(wire_buckets_json, "{cur},{c},{lmask},{is_ctx},");
                            fmt_min_coord(&mut wire_buckets_json, b_min_x[bid]);
                            wire_buckets_json.push(',');
                            fmt_min_coord(&mut wire_buckets_json, b_min_y[bid]);
                            wire_buckets_json.push(',');
                            fmt_max_coord(&mut wire_buckets_json, b_max_x[bid]);
                            wire_buckets_json.push(',');
                            fmt_max_coord(&mut wire_buckets_json, b_max_y[bid]);
                            cur += c;
                        }
                    }

                    let seg_dst_buf = &mut out[NRB_HEADER_BYTES..NRB_HEADER_BYTES + total_seg_bytes];
                    let mut s_idx = 0usize;
                    for s in &seg_slices {
                        let b = s.as_slice();
                        let n = b.len() / 24;
                        for i in 0..n {
                            let bid = assign[s_idx] as usize;
                            s_idx += 1;
                            let dst_off = write_cursor[bid] * 24;
                            write_cursor[bid] += 1;
                            let src_off = i * 24;
                            seg_dst_buf[dst_off..dst_off + 24].copy_from_slice(&b[src_off..src_off + 24]);
                        }
                    }
                }

                // ── Vias: (diffGroup, primaryLayerSlot, 8x8 tile) ──
                let mut via_buckets_json = String::new();
                if via_count > 0 {
                    let mut g_min_x = f32::INFINITY;
                    let mut g_min_y = f32::INFINITY;
                    let mut g_max_x = f32::NEG_INFINITY;
                    let mut g_max_y = f32::NEG_INFINITY;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let o = i * 16;
                            let x = read_f32_le(b, o);
                            let y = read_f32_le(b, o + 4);
                            if x < g_min_x {
                                g_min_x = x;
                            }
                            if y < g_min_y {
                                g_min_y = y;
                            }
                            if x > g_max_x {
                                g_max_x = x;
                            }
                            if y > g_max_y {
                                g_max_y = y;
                            }
                        }
                    }

                    let span_x = (g_max_x - g_min_x).max(1e-4);
                    let span_y = (g_max_y - g_min_y).max(1e-4);
                    let inv_span_x = (NRB_TILE_GRID as f32) / span_x;
                    let inv_span_y = (NRB_TILE_GRID as f32) / span_y;
                    let total_buckets = diff_groups * NRB_MAX_METAL_SLOTS * NRB_LOCAL_TILES;

                    let mut counts = vec![0u32; total_buckets];
                    let mut b_lmask = vec![0u32; total_buckets];
                    let mut b_min_x = vec![f32::INFINITY; total_buckets];
                    let mut b_min_y = vec![f32::INFINITY; total_buckets];
                    let mut b_max_x = vec![f32::NEG_INFINITY; total_buckets];
                    let mut b_max_y = vec![f32::NEG_INFINITY; total_buckets];
                    let mut assign = vec![0u16; via_count];

                    let mut idx = 0usize;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let o = i * 16;
                            let x = read_f32_le(b, o);
                            let y = read_f32_le(b, o + 4);
                            let fl = (read_f32_le(b, o + 8).round() as i32 & 0xFF)
                                .clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32) as usize;
                            let packed = read_f32_le(b, o + 12).round() as i32;
                            let tl = (packed & 0xFF)
                                .clamp(0, (NRB_MAX_METAL_SLOTS - 1) as i32) as usize;
                            let tag = (packed >> 8) & 0xFF;
                            let dg = if is_diff_mode {
                                if tag == 0 { 0 } else { 1 }
                            } else {
                                0
                            };
                            let primary_slot = fl.max(tl);
                            let tx = (((x - g_min_x) * inv_span_x).floor() as i32)
                                .clamp(0, (NRB_TILE_GRID - 1) as i32) as usize;
                            let ty = (((y - g_min_y) * inv_span_y).floor() as i32)
                                .clamp(0, (NRB_TILE_GRID - 1) as i32) as usize;
                            let bid =
                                (dg * NRB_MAX_METAL_SLOTS + primary_slot) * NRB_LOCAL_TILES
                                    + ty * NRB_TILE_GRID
                                    + tx;
                            assign[idx] = bid as u16;
                            idx += 1;
                            counts[bid] += 1;
                            b_lmask[bid] |= (1u32 << fl) | (1u32 << tl);
                            if x < b_min_x[bid] {
                                b_min_x[bid] = x;
                            }
                            if y < b_min_y[bid] {
                                b_min_y[bid] = y;
                            }
                            if x > b_max_x[bid] {
                                b_max_x[bid] = x;
                            }
                            if y > b_max_y[bid] {
                                b_max_y[bid] = y;
                            }
                        }
                    }

                    let mut write_cursor = vec![0usize; total_buckets];
                    let mut cur = 0usize;
                    let mut first_b = true;
                    for bid in 0..total_buckets {
                        let c = counts[bid] as usize;
                        write_cursor[bid] = cur;
                        if c > 0 {
                            let layer_group = bid / NRB_LOCAL_TILES;
                            let dg = layer_group / NRB_MAX_METAL_SLOTS;
                            let lmask = b_lmask[bid];
                            let is_ctx = if is_diff_mode && dg == 0 { 1u32 } else { 0u32 };
                            if !first_b {
                                via_buckets_json.push(',');
                            }
                            first_b = false;
                            let _ = write!(via_buckets_json, "{cur},{c},{lmask},{is_ctx},");
                            fmt_min_coord(&mut via_buckets_json, b_min_x[bid]);
                            via_buckets_json.push(',');
                            fmt_min_coord(&mut via_buckets_json, b_min_y[bid]);
                            via_buckets_json.push(',');
                            fmt_max_coord(&mut via_buckets_json, b_max_x[bid]);
                            via_buckets_json.push(',');
                            fmt_max_coord(&mut via_buckets_json, b_max_y[bid]);
                            cur += c;
                        }
                    }

                    let via_base = NRB_HEADER_BYTES + total_seg_bytes;
                    let via_dst_buf = &mut out[via_base..via_base + total_via_bytes];
                    let mut v_idx = 0usize;
                    for s in &via_slices {
                        let b = s.as_slice();
                        let n = b.len() / 16;
                        for i in 0..n {
                            let bid = assign[v_idx] as usize;
                            v_idx += 1;
                            let dst_off = write_cursor[bid] * 16;
                            write_cursor[bid] += 1;
                            let src_off = i * 16;
                            via_dst_buf[dst_off..dst_off + 16].copy_from_slice(&b[src_off..src_off + 16]);
                        }
                    }
                }

                let max_w_clean = if max_wire_w.is_finite() && max_wire_w > 0.0 {
                    round4(max_wire_w as f64)
                } else {
                    0.1
                };
                let _ = write!(
                    extra_json,
                    "\"bucket_grid\":{NRB_TILE_GRID},\"max_wire_width_um\":{max_w_clean},\"wire_buckets_flat\":[{wire_buckets_json}],\"via_buckets_flat\":[{via_buckets_json}]"
                );
            }

            // Append meta JSON (injecting bucket metadata when prebucketed)
            let meta_start = out.len();
            if did_prebucket {
                let mut trim_end = meta_raw.len();
                while trim_end > 0 && meta_raw[trim_end - 1].is_ascii_whitespace() {
                    trim_end -= 1;
                }
                if trim_end >= 2 && meta_raw[trim_end - 1] == b'}' {
                    let prefix = &meta_raw[..trim_end - 1];
                    out.extend_from_slice(prefix);
                    let mut has_fields = false;
                    for &ch in prefix.iter().rev() {
                        if !ch.is_ascii_whitespace() {
                            has_fields = ch != b'{';
                            break;
                        }
                    }
                    if has_fields {
                        out.push(b',');
                    }
                    out.extend_from_slice(extra_json.as_bytes());
                    out.push(b'}');
                } else {
                    out.extend_from_slice(meta_raw);
                }
            } else {
                out.extend_from_slice(meta_raw);
            }
            let meta_len = (out.len() - meta_start) as u32;

            let flags = (if truncated { NRB_FLAG_TRUNCATED } else { 0u32 })
                | (if did_prebucket { NRB_FLAG_PREBUCKETED } else { 0u32 });
            out[0..8].copy_from_slice(NRB_MAGIC);
            out[8..12].copy_from_slice(&1u32.to_le_bytes());
            out[12..16].copy_from_slice(&flags.to_le_bytes());
            out[16..20].copy_from_slice(&(seg_count as u32).to_le_bytes());
            out[20..24].copy_from_slice(&(via_count as u32).to_le_bytes());
            out[24..28].copy_from_slice(&(net_count as u32).to_le_bytes());
            out[28..32].copy_from_slice(&(chunks_read as u32).to_le_bytes());
            out[32..36].copy_from_slice(&(chunks_total as u32).to_le_bytes());
            out[36..40].copy_from_slice(&meta_len.to_le_bytes());
            Ok(out)
        })
        .map_err(PyValueError::new_err)?;

    drop(seg_chunks);
    drop(via_chunks);
    Ok(PyBytes::new(py, &payload).unbind())
}

// ── 2. Rayon-Parallel Wire Hit-Test & Whole-Net Summary ──────────────────────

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
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8)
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
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8)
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

            let mut by_layer: FxHashMap<String, (u32, f64, usize, BTreeSet<u64>)> = FxHashMap::default();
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

// ── 3. Rayon-Parallel `DAFPNET1` ECO Route Diff (Binary SoA + JSON) ─────────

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

fn compute_net_bbox(segs_a: &[DecSeg], segs_b: &[DecSeg], vias_a: &[DecVia], vias_b: &[DecVia]) -> Option<[f64; 4]> {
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
                std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8)
            } else {
                num_threads.clamp(1, 32)
            };

            let decode_side = |metas: &[LayerMeta], tasks: &[ChunkTask]| -> Result<BTreeMap<String, DecNet>, String> {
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
                            let bs = 0;
                            let as_ = nb.segs.len();
                            let bv = 0;
                            let av = nb.vias.len();
                            added_json.push(JsonDiffEntry {
                                name,
                                before_segments: bs,
                                after_segments: as_,
                                before_vias: bv,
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
                            // Exact ordered signature equality matches diff_version_net_routes
                            na.ndr_name == nb.ndr_name
                                && na.segs.len() == nb.segs.len()
                                && na.vias.len() == nb.vias.len()
                                && na.segs.iter().zip(nb.segs.iter()).all(|(a, b)| seg_key(a) == seg_key(b))
                                && na.vias.iter().zip(nb.vias.iter()).all(|(a, b)| via_key(a) == via_key(b))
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
                                    bbox_um: compute_net_bbox(&na.segs, &nb.segs, &na.vias, &nb.vias),
                                });
                            }
                            if !truncated {
                                for s in &nb.segs {
                                    if keys_a.contains(&seg_key(s)) {
                                        if !emit_seg(
                                            s,
                                            NET_ROUTE_TAG_NORMAL,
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
                                }
                                if !truncated {
                                    for s in &na.segs {
                                        if !keys_b.contains(&seg_key(s)) {
                                            if !emit_seg(
                                                s,
                                                NET_ROUTE_TAG_MODIFIED_OLD,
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
                                    }
                                }
                                if !truncated {
                                    for s in &nb.segs {
                                        if !keys_a.contains(&seg_key(s)) {
                                            if !emit_seg(
                                                s,
                                                NET_ROUTE_TAG_MODIFIED_NEW,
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
                Some([round3(g_min_x), round3(g_min_y), round3(g_max_x), round3(g_max_y)])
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
    out.set_item("unchanged_nets_in_dirty_chunks", diff_out.unchanged_in_dirty)?;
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
