//! Unified monomorphized `DAFPNET1` (`NETC` v1..=v4) chunk decoder over `trait NetcGeometrySink`.
//!
//! Serves all three consumers with zero dynamic dispatch and 100% bit-exact parity:
//! - `SoaByteSink`: single-chunk (`decode_net_route_chunk_into_arrays_rs`) and parallel wave batch
//!   (`decode_net_route_chunks_batch_rs`) WebGL2 float32 SoA emission.
//! - `DecNetVecSink`: structured `DecNet` reconstruction for hit-test, whole-net summary, and ECO diff.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeSet, HashSet};

use crate::net_overlay::{
    check_tombstoned, orient_code_pair, push_f32_le, unpack_net_route_frame_raw,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK, NET_ROUTE_CHUNK_BODY_MAGIC, NET_ROUTE_TAG_NDR,
    NET_ROUTE_TAG_NORMAL,
};
use crate::util::{
    build_pool, decode_str_table, read_svarint, read_uvarint, round3, round4, round5,
    skip_uvarints,
};

use super::types::{
    check_only_bit, extract_chunk_tasks, extract_layer_metas, ChunkTask, DecNet, DecSeg, DecVia,
    LayerMeta, SoaChunkOut,
};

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
                skip_uvarints(buf, pos, skip_run)?;
                skip_run = 0;
            }
            for _ in 0..cnt {
                out.push(read_svarint(buf, pos)?);
            }
        }
    }
    if skip_run > 0 {
        skip_uvarints(buf, pos, skip_run)?;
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
                skip_uvarints(buf, pos, skip_run)?;
                skip_run = 0;
            }
            for _ in 0..cnt {
                out.push(read_uvarint(buf, pos)? as i64);
            }
        }
    }
    if skip_run > 0 {
        skip_uvarints(buf, pos, skip_run)?;
    }
    Ok(out)
}

#[inline]
fn orient_code_pair_small(
    fl: u32,
    tl: u32,
    vx: i64,
    vy: i64,
    net_h_segs: &[(u32, i64, i64, i64, Option<f64>)],
    net_v_segs: &[(u32, i64, i64, i64, Option<f64>)],
) -> u8 {
    let mut fl_h = false;
    let mut fl_v = false;
    let mut tl_h = false;
    let mut tl_v = false;
    for &(g, y, x0, x1, _) in net_h_segs {
        if y == vy && x0 <= vx && vx <= x1 {
            if g == fl {
                fl_h = true;
            } else if g == tl {
                tl_h = true;
            }
        }
    }
    for &(g, x, y0, y1, _) in net_v_segs {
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

pub(crate) struct NetcDecodeParams<'a> {
    pub chunk_bytes: &'a [u8],
    pub is_framed: bool,
    pub layer_indices: Option<&'a [u32]>,
    pub skip_bitset: Option<&'a [u8]>,
    pub skip_bit_offset: usize,
    pub only_bitset: Option<&'a [u8]>,
    pub only_bit_offset: usize,
    pub target_nets: Option<&'a HashSet<String>>,
    pub net_prefix: Option<&'a str>,
    pub bbox_um: Option<(f64, f64, f64, f64)>,
    pub include_vias: bool,
}

pub(crate) trait NetcGeometrySink {
    const ROUND_TAPER_5: bool;
    const NEED_VIA_MASTERS: bool;
    const PAD_QUANT_BBOX_BY_1: bool;
    const PRE_FILTER_QUANT_BBOX: bool;
    const RESOLVE_VIA_MASTER: bool;

    fn need_net_names(&self, has_name_filter: bool) -> bool;
    fn init_active_capacity(&mut self, active_seg_hint: usize, include_vias: bool);
    fn can_accept_more_nets(&mut self) -> bool;
    fn want_implicit_vias_for_net(&self, track_implicit: bool) -> bool;
    fn begin_net(&mut self, ndr_name_opt: Option<&str>, hc: usize, vc: usize, dc: usize);

    #[allow(clippy::too_many_arguments)]
    fn on_segment(
        &mut self,
        orient: u8,
        ll: u8,
        gidx: u32,
        x0_q: i64,
        y0_q: i64,
        x1_q: i64,
        y1_q: i64,
        width_um: f64,
        scale: f64,
        local_layer_names: &[String],
        meta: &LayerMeta,
    ) -> bool;

    fn can_accept_vias(&self) -> bool;

    #[allow(clippy::too_many_arguments)]
    fn on_explicit_via(
        &mut self,
        fl_lidx: usize,
        tl_lidx: usize,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        lvm_idx: usize,
        scale: f64,
        q_bbox: Option<(i64, i64, i64, i64)>,
        layer_filter_set: Option<&FxHashSet<u32>>,
        local_layer_names: &[String],
        local_via_names: &[String],
        meta: &LayerMeta,
    );

    #[allow(clippy::too_many_arguments)]
    fn on_implicit_via(
        &mut self,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        vm_name: Option<String>,
        fl_name: &str,
        tl_name: &str,
        scale: f64,
        q_bbox: Option<(i64, i64, i64, i64)>,
        layer_filter_set: Option<&FxHashSet<u32>>,
        meta: &LayerMeta,
    );

    fn finish_net(&mut self, ni: usize, names: &[String], has_bbox_or_layer_filter: bool) -> bool;
}

pub(crate) struct SoaByteSink {
    pub out: SoaChunkOut,
    pub max_nets: usize,
    pub max_segments: usize,
    pub max_vias: usize,
    pub max_net_names: usize,
    pub tag_override: Option<u32>,
    pub compute_bbox: bool,
    seg_start_len: usize,
    via_start_len: usize,
    tag_shift: u32,
}

impl SoaByteSink {
    #[inline]
    pub fn new(
        max_nets: usize,
        max_segments: usize,
        max_vias: usize,
        max_net_names: usize,
        tag_override: Option<u32>,
        compute_bbox: bool,
    ) -> Self {
        Self {
            out: SoaChunkOut::empty(),
            max_nets,
            max_segments,
            max_vias,
            max_net_names,
            tag_override,
            compute_bbox,
            seg_start_len: 0,
            via_start_len: 0,
            tag_shift: 0,
        }
    }
}

impl NetcGeometrySink for SoaByteSink {
    const ROUND_TAPER_5: bool = false;
    const NEED_VIA_MASTERS: bool = false;
    const PAD_QUANT_BBOX_BY_1: bool = false;
    const PRE_FILTER_QUANT_BBOX: bool = true;
    const RESOLVE_VIA_MASTER: bool = false;

    #[inline(always)]
    fn need_net_names(&self, has_name_filter: bool) -> bool {
        has_name_filter || self.max_net_names > 0
    }

    #[inline(always)]
    fn init_active_capacity(&mut self, active_seg_hint: usize, include_vias: bool) {
        self.out
            .seg_bytes
            .reserve((active_seg_hint.min(self.max_segments)) * 24);
        if include_vias {
            self.out.via_bytes.reserve(4096);
        }
    }

    #[inline(always)]
    fn can_accept_more_nets(&mut self) -> bool {
        if self.out.matched_nets >= self.max_nets || self.out.added_segs >= self.max_segments {
            self.out.truncated = true;
            return false;
        }
        true
    }

    #[inline(always)]
    fn want_implicit_vias_for_net(&self, track_implicit: bool) -> bool {
        track_implicit && (self.max_vias == 0 || self.out.added_vias < self.max_vias)
    }

    #[inline(always)]
    fn begin_net(&mut self, ndr_name_opt: Option<&str>, _hc: usize, _vc: usize, _dc: usize) {
        let tag = self.tag_override.unwrap_or(if ndr_name_opt.is_some() {
            NET_ROUTE_TAG_NDR
        } else {
            NET_ROUTE_TAG_NORMAL
        });
        self.tag_shift = tag << 8;
        self.seg_start_len = self.out.seg_bytes.len();
        self.via_start_len = self.out.via_bytes.len();
    }

    #[inline(always)]
    fn on_segment(
        &mut self,
        orient: u8,
        _ll: u8,
        gidx: u32,
        x0_q: i64,
        y0_q: i64,
        x1_q: i64,
        y1_q: i64,
        width_um: f64,
        scale: f64,
        _local_layer_names: &[String],
        meta: &LayerMeta,
    ) -> bool {
        if self.out.added_segs >= self.max_segments {
            self.out.truncated = true;
            return false;
        }
        let (x0_f, y0_f, x1_f, y1_f) = match orient {
            0 => {
                let yf = (y0_q as f64 * scale) as f32;
                ((x0_q as f64 * scale) as f32, yf, (x1_q as f64 * scale) as f32, yf)
            }
            1 => {
                let xf = (x0_q as f64 * scale) as f32;
                (xf, (y0_q as f64 * scale) as f32, xf, (y1_q as f64 * scale) as f32)
            }
            _ => (
                (x0_q as f64 * scale) as f32,
                (y0_q as f64 * scale) as f32,
                (x1_q as f64 * scale) as f32,
                (y1_q as f64 * scale) as f32,
            ),
        };
        if self.compute_bbox {
            self.out.min_x = self.out.min_x.min(x0_f as f64).min(x1_f as f64);
            self.out.max_x = self.out.max_x.max(x0_f as f64).max(x1_f as f64);
            self.out.min_y = self.out.min_y.min(y0_f as f64).min(y1_f as f64);
            self.out.max_y = self.out.max_y.max(y0_f as f64).max(y1_f as f64);
        }
        let uni_li = meta.remap_layer(gidx);
        push_f32_le(&mut self.out.seg_bytes, x0_f);
        push_f32_le(&mut self.out.seg_bytes, y0_f);
        push_f32_le(&mut self.out.seg_bytes, x1_f);
        push_f32_le(&mut self.out.seg_bytes, y1_f);
        push_f32_le(&mut self.out.seg_bytes, width_um as f32);
        push_f32_le(&mut self.out.seg_bytes, ((uni_li & 0xFF) | self.tag_shift) as f32);
        self.out.added_segs += 1;
        true
    }

    #[inline(always)]
    fn can_accept_vias(&self) -> bool {
        !self.out.truncated && (self.max_vias == 0 || self.out.added_vias < self.max_vias)
    }

    #[inline(always)]
    fn on_explicit_via(
        &mut self,
        _fl_lidx: usize,
        _tl_lidx: usize,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        _lvm_idx: usize,
        scale: f64,
        q_bbox: Option<(i64, i64, i64, i64)>,
        layer_filter_set: Option<&FxHashSet<u32>>,
        _local_layer_names: &[String],
        _local_via_names: &[String],
        meta: &LayerMeta,
    ) {
        self.on_implicit_via(fl, tl, vx, vy, None, "", "", scale, q_bbox, layer_filter_set, meta);
    }

    #[inline(always)]
    fn on_implicit_via(
        &mut self,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        _vm_name: Option<String>,
        _fl_name: &str,
        _tl_name: &str,
        scale: f64,
        q_bbox: Option<(i64, i64, i64, i64)>,
        layer_filter_set: Option<&FxHashSet<u32>>,
        meta: &LayerMeta,
    ) {
        if self.max_vias > 0 && self.out.added_vias >= self.max_vias {
            return;
        }
        if let Some((q_bx0, q_by0, q_bx1, q_by1)) = q_bbox {
            if vx < q_bx0 || vx > q_bx1 || vy < q_by0 || vy > q_by1 {
                return;
            }
        }
        if let Some(lf) = layer_filter_set {
            if !lf.contains(&fl) && !lf.contains(&tl) {
                return;
            }
        }
        let ufl = meta.remap_layer(fl);
        let utl = meta.remap_layer(tl);
        push_f32_le(&mut self.out.via_bytes, (vx as f64 * scale) as f32);
        push_f32_le(&mut self.out.via_bytes, (vy as f64 * scale) as f32);
        push_f32_le(&mut self.out.via_bytes, (ufl & 0xFF) as f32);
        push_f32_le(&mut self.out.via_bytes, ((utl & 0xFF) | self.tag_shift) as f32);
        self.out.added_vias += 1;
    }

    #[inline(always)]
    fn finish_net(&mut self, ni: usize, names: &[String], has_bbox_or_layer_filter: bool) -> bool {
        let wrote_anything =
            self.out.seg_bytes.len() > self.seg_start_len || self.out.via_bytes.len() > self.via_start_len;
        if has_bbox_or_layer_filter && !wrote_anything {
            return !self.out.truncated;
        }
        self.out.matched_nets += 1;
        if !names.is_empty() && self.out.sample_names.len() < self.max_net_names {
            self.out.sample_names.push(names[ni].clone());
        }
        !self.out.truncated
    }
}

pub(crate) struct DecNetVecSink {
    pub out_nets: Vec<DecNet>,
    pub bbox_um: Option<(f64, f64, f64, f64)>,
    cur_ndr_name: Option<String>,
    cur_segs: Vec<DecSeg>,
    cur_vias: Vec<DecVia>,
}

impl DecNetVecSink {
    #[inline]
    pub fn new(bbox_um: Option<(f64, f64, f64, f64)>) -> Self {
        Self {
            out_nets: Vec::new(),
            bbox_um,
            cur_ndr_name: None,
            cur_segs: Vec::new(),
            cur_vias: Vec::new(),
        }
    }
}

impl NetcGeometrySink for DecNetVecSink {
    const ROUND_TAPER_5: bool = true;
    const NEED_VIA_MASTERS: bool = true;
    const PAD_QUANT_BBOX_BY_1: bool = true;
    const PRE_FILTER_QUANT_BBOX: bool = false;
    const RESOLVE_VIA_MASTER: bool = true;

    #[inline(always)]
    fn need_net_names(&self, _has_name_filter: bool) -> bool {
        true
    }

    #[inline(always)]
    fn init_active_capacity(&mut self, _active_seg_hint: usize, _include_vias: bool) {}

    #[inline(always)]
    fn can_accept_more_nets(&mut self) -> bool {
        true
    }

    #[inline(always)]
    fn want_implicit_vias_for_net(&self, track_implicit: bool) -> bool {
        track_implicit
    }

    #[inline(always)]
    fn begin_net(&mut self, ndr_name_opt: Option<&str>, hc: usize, vc: usize, dc: usize) {
        self.cur_ndr_name = ndr_name_opt.map(|s| s.to_owned());
        self.cur_segs = Vec::with_capacity(hc + vc + dc);
        self.cur_vias = Vec::new();
    }

    #[inline(always)]
    fn on_segment(
        &mut self,
        orient: u8,
        ll: u8,
        gidx: u32,
        x0_q: i64,
        y0_q: i64,
        x1_q: i64,
        y1_q: i64,
        width_um: f64,
        scale: f64,
        local_layer_names: &[String],
        meta: &LayerMeta,
    ) -> bool {
        let x0_u = round4(x0_q as f64 * scale);
        let y0_u = round4(y0_q as f64 * scale);
        let x1_u = round4(x1_q as f64 * scale);
        let y1_u = round4(y1_q as f64 * scale);
        if let Some((bx0, by0, bx1, by1)) = self.bbox_um {
            if x0_u.max(x1_u) < bx0
                || x0_u.min(x1_u) > bx1
                || y0_u.max(y1_u) < by0
                || y0_u.min(y1_u) > by1
            {
                return true;
            }
        }
        let lname = local_layer_names
            .get(ll as usize)
            .cloned()
            .unwrap_or_else(|| format!("M{}", ll + 1));
        self.cur_segs.push(DecSeg {
            layer_name: lname,
            gidx,
            uni_li: meta.remap_layer(gidx),
            x0: x0_u,
            y0: y0_u,
            x1: x1_u,
            y1: y1_u,
            width: width_um,
            orient,
        });
        true
    }

    #[inline(always)]
    fn can_accept_vias(&self) -> bool {
        true
    }

    #[inline(always)]
    fn on_explicit_via(
        &mut self,
        fl_lidx: usize,
        tl_lidx: usize,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        lvm_idx: usize,
        scale: f64,
        _q_bbox: Option<(i64, i64, i64, i64)>,
        layer_filter_set: Option<&FxHashSet<u32>>,
        local_layer_names: &[String],
        local_via_names: &[String],
        _meta: &LayerMeta,
    ) {
        if let Some(lf) = layer_filter_set {
            if !lf.contains(&fl) && !lf.contains(&tl) {
                return;
            }
        }
        let x_u = round4(vx as f64 * scale);
        let y_u = round4(vy as f64 * scale);
        if let Some((bx0, by0, bx1, by1)) = self.bbox_um {
            if x_u < bx0 || x_u > bx1 || y_u < by0 || y_u > by1 {
                return;
            }
        }
        let fl_name = local_layer_names
            .get(fl_lidx)
            .cloned()
            .unwrap_or_else(|| format!("M{}", fl + 1));
        let tl_name = local_layer_names
            .get(tl_lidx)
            .cloned()
            .unwrap_or_else(|| format!("M{}", tl + 1));
        let vm_name = local_via_names
            .get(lvm_idx)
            .cloned()
            .unwrap_or_else(|| format!("VIA_{fl}_{tl}"));
        self.cur_vias.push(DecVia {
            master: vm_name,
            from_layer: fl_name,
            to_layer: tl_name,
            from_gidx: fl,
            to_gidx: tl,
            x: x_u,
            y: y_u,
            implicit: false,
        });
    }

    #[inline(always)]
    fn on_implicit_via(
        &mut self,
        fl: u32,
        tl: u32,
        vx: i64,
        vy: i64,
        vm_name: Option<String>,
        fl_name: &str,
        tl_name: &str,
        scale: f64,
        _q_bbox: Option<(i64, i64, i64, i64)>,
        _layer_filter_set: Option<&FxHashSet<u32>>,
        _meta: &LayerMeta,
    ) {
        let Some(master) = vm_name else {
            return;
        };
        let x_u = round4(vx as f64 * scale);
        let y_u = round4(vy as f64 * scale);
        if let Some((bx0, by0, bx1, by1)) = self.bbox_um {
            if x_u < bx0 || x_u > bx1 || y_u < by0 || y_u > by1 {
                return;
            }
        }
        self.cur_vias.push(DecVia {
            master,
            from_layer: fl_name.to_owned(),
            to_layer: tl_name.to_owned(),
            from_gidx: fl,
            to_gidx: tl,
            x: x_u,
            y: y_u,
            implicit: true,
        });
    }

    #[inline(always)]
    fn finish_net(&mut self, ni: usize, names: &[String], has_bbox_or_layer_filter: bool) -> bool {
        if has_bbox_or_layer_filter && self.cur_segs.is_empty() && self.cur_vias.is_empty() {
            self.cur_ndr_name = None;
            return true;
        }
        self.out_nets.push(DecNet {
            name: names[ni].clone(),
            ndr_name: self.cur_ndr_name.take(),
            segs: std::mem::take(&mut self.cur_segs),
            vias: std::mem::take(&mut self.cur_vias),
        });
        true
    }
}

pub(crate) fn decode_netc_chunk<S: NetcGeometrySink>(
    p: &NetcDecodeParams<'_>,
    meta: &LayerMeta,
    sink: &mut S,
) -> Result<(), String> {
    let owned_raw: Vec<u8>;
    let mv: &[u8] = if p.is_framed {
        owned_raw = unpack_net_route_frame_raw(p.chunk_bytes, NET_ROUTE_ARTIFACT_TYPE_CHUNK)?;
        &owned_raw
    } else {
        p.chunk_bytes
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
        return Ok(());
    }

    if p.skip_bitset.is_some() || p.only_bitset.is_some() {
        let mut any_alive = false;
        for ni in 0..net_count {
            if !check_tombstoned(p.skip_bitset, p.skip_bit_offset + ni)
                && check_only_bit(p.only_bitset, p.only_bit_offset + ni)
            {
                any_alive = true;
                break;
            }
        }
        if !any_alive {
            return Ok(());
        }
    }

    // Stream 0: local tables
    let chunk_coord_gcd = read_uvarint(mv, &mut pos)?.max(1);
    let local_layer_names = decode_str_table(mv, &mut pos)?;
    let local_ndr_names = decode_str_table(mv, &mut pos)?;
    let local_via_names = decode_str_table(mv, &mut pos)?;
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
            let raw_v = f32::from_le_bytes([mv[o], mv[o + 1], mv[o + 2], mv[o + 3]]) as f64;
            local_taper_vals.push(if S::ROUND_TAPER_5 { round5(raw_v) } else { raw_v });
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
            if S::NEED_VIA_MASTERS {
                spec_vm_ids.reserve(spec_cnt.min(mv.len()));
                for _ in 0..spec_cnt {
                    spec_vm_ids.push(read_uvarint(mv, &mut pos)? as usize);
                }
            } else {
                skip_uvarints(mv, &mut pos, spec_cnt)?;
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

    // Stream 1: front-coded net names + anchors + v4 bboxes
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

    let has_name_filter = p.target_nets.is_some() || p.net_prefix.is_some();
    let need_names = sink.need_net_names(has_name_filter);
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
                && !check_tombstoned(p.skip_bitset, p.skip_bit_offset + i)
                && check_only_bit(p.only_bitset, p.only_bit_offset + i)
            {
                let ok_t = p.target_nets.map_or(true, |s| s.contains(&nm));
                let ok_p = p.net_prefix.map_or(true, |pfx| nm.starts_with(pfx));
                if ok_t && ok_p {
                    m_mask[i] = 1;
                    any_nm_match = true;
                }
            }
            names.push(nm);
        }
        if has_name_filter {
            if !any_nm_match {
                return Ok(());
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
    let pad = if S::PAD_QUANT_BBOX_BY_1 { 1i64 } else { 0i64 };
    let q_bbox = p.bbox_um.map(|(bx0, by0, bx1, by1)| {
        (
            (bx0 / scale).floor() as i64 - pad,
            (by0 / scale).floor() as i64 - pad,
            (bx1 / scale).ceil() as i64 + pad,
            (by1 / scale).ceil() as i64 + pad,
        )
    });
    let (q_bx0, q_by0, q_bx1, q_by1) = q_bbox.unwrap_or((0, 0, 0, 0));
    let has_bbox = q_bbox.is_some();

    let mut active_mask: Vec<u8> = vec![0u8; net_count];
    let mut active_net_count = 0usize;
    if has_bbox && ver >= 4 {
        let mut ax = 0i64;
        let mut ay = 0i64;
        for ni in 0..net_count {
            ax += anchor_xd[ni];
            ay += anchor_yd[ni];
            if check_tombstoned(p.skip_bitset, p.skip_bit_offset + ni)
                || !check_only_bit(p.only_bitset, p.only_bit_offset + ni)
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
            if check_tombstoned(p.skip_bitset, p.skip_bit_offset + ni)
                || !check_only_bit(p.only_bitset, p.only_bit_offset + ni)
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
        return Ok(());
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
    let mut v1_vias_by_net: FxHashMap<usize, Vec<(u8, u8, i64, i64, usize)>> = FxHashMap::default();
    let mut ep_vias_by_net: FxHashMap<usize, Vec<(usize, usize)>> = FxHashMap::default();
    let mut int_vias_by_net: FxHashMap<usize, Vec<(usize, usize, i64)>> = FxHashMap::default();
    let mut coord_vias_by_net: FxHashMap<usize, Vec<(usize, i64, i64)>> = FxHashMap::default();

    if via_exc_cnt > 0 && p.include_vias {
        if ver == 1 {
            let mut vn_d = Vec::with_capacity(via_exc_cnt);
            for _ in 0..via_exc_cnt {
                vn_d.push(read_uvarint(mv, &mut pos)? as usize);
            }
            let mut v_vm = Vec::new();
            if S::NEED_VIA_MASTERS {
                v_vm.reserve(via_exc_cnt);
                for _ in 0..via_exc_cnt {
                    v_vm.push(read_uvarint(mv, &mut pos)? as usize);
                }
            } else {
                skip_uvarints(mv, &mut pos, via_exc_cnt)?;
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
                    let vm = if S::NEED_VIA_MASTERS { v_vm[i] } else { 0 };
                    v1_vias_by_net
                        .entry(cur_vn)
                        .or_default()
                        .push((v_fl[i], v_tl[i], v_xr[i], v_yr[i], vm));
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
    let resolve_ndr_width =
        |lndr_id: u8, ll: u8, gidx: u32, cache: &mut FxHashMap<(u8, u8), f64>| -> f64 {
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

    let layer_filter_set: Option<FxHashSet<u32>> =
        p.layer_indices.map(|v| v.iter().copied().collect());
    let via_relevant_layers: Option<FxHashSet<u32>> = if let Some(ref lf) = layer_filter_set {
        if p.include_vias && !meta.default_via_pairs.is_empty() {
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
    let mut spec_fl_lidx = Vec::with_capacity(spec_cnt);
    let mut spec_tl_lidx = Vec::with_capacity(spec_cnt);
    if ver >= 2 && spec_cnt > 0 {
        for s_i in 0..spec_cnt {
            let la = spec_fl[s_i] as usize;
            let lb = spec_tl[s_i] as usize;
            let ga = local_to_global_layer[la];
            let gb = local_to_global_layer[lb];
            if ga > gb {
                spec_gfl.push(gb);
                spec_gtl.push(ga);
                spec_fl_lidx.push(lb);
                spec_tl_lidx.push(la);
            } else {
                spec_gfl.push(ga);
                spec_gtl.push(gb);
                spec_fl_lidx.push(la);
                spec_tl_lidx.push(lb);
            }
        }
    }

    let track_implicit = p.include_vias && !meta.default_via_pairs.is_empty();
    let has_taper = !taper_map.is_empty();
    let track_taper_width =
        S::RESOLVE_VIA_MASTER && track_implicit && !meta.width_set.is_empty() && has_taper;
    let has_bbox_or_layer_filter = has_bbox || layer_filter_set.is_some();

    sink.init_active_capacity(active_h_total + active_v_total + active_d_total, p.include_vias);

    // Hoisted reusable per-net scratch buffers
    let mut seg_refs: Vec<(i64, i64, i64, i64)> = Vec::new();
    let mut explicit_coords: FxHashSet<(u32, u32, i64, i64)> = FxHashSet::default();
    let mut net_h_segs: Vec<(u32, i64, i64, i64, Option<f64>)> = Vec::new();
    let mut net_v_segs: Vec<(u32, i64, i64, i64, Option<f64>)> = Vec::new();
    let mut net_d_eps: Vec<(u32, i64, i64, u8)> = Vec::new();
    let mut small_pts_a: Vec<(i64, i64)> = Vec::new();
    let mut small_pts_b: Vec<(i64, i64)> = Vec::new();
    let mut small_common: Vec<(i64, i64)> = Vec::new();
    let mut ep_by_glayer: FxHashMap<u32, FxHashSet<(i64, i64)>> = FxHashMap::default();
    let mut h_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
    let mut v_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64)>> = FxHashMap::default();
    let mut h_tw_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64, Option<f64>)>> = FxHashMap::default();
    let mut v_tw_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64, Option<f64>)>> = FxHashMap::default();
    let mut d_tw_by_lpt: FxHashMap<(u32, i64, i64), u8> = FxHashMap::default();
    let mut common_set: FxHashSet<(i64, i64)> = FxHashSet::default();
    let mut common_btree: BTreeSet<(i64, i64)> = BTreeSet::new();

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
        if !sink.can_accept_more_nets() {
            break;
        }

        let lndr_id = ndr_by_net.get(&ni).copied().unwrap_or(0);
        let ndr_name_opt: Option<&str> =
            if lndr_id >= 1 && (lndr_id as usize) <= local_ndr_names.len() {
                Some(local_ndr_names[(lndr_id - 1) as usize].as_str())
            } else {
                None
            };

        sink.begin_net(ndr_name_opt, hc, vc, dc);

        let mut cur_hx = cur_ax;
        let mut cur_hy = cur_ay;
        let mut cur_vx = cur_ax;
        let mut cur_vy = cur_ay;
        let mut cur_dx = cur_ax;
        let mut cur_dy = cur_ay;

        let net_ep_vias = if p.include_vias && ver >= 2 {
            ep_vias_by_net.get(&ni)
        } else {
            None
        };
        let net_int_vias = if p.include_vias && ver >= 2 {
            int_vias_by_net.get(&ni)
        } else {
            None
        };
        let need_seg_refs = net_ep_vias.is_some() || net_int_vias.is_some();
        seg_refs.clear();
        if need_seg_refs {
            seg_refs.reserve(hc + vc + dc);
        }

        let want_implicit_this_net = sink.want_implicit_vias_for_net(track_implicit);
        net_h_segs.clear();
        net_v_segs.clear();
        net_d_eps.clear();
        let mut touched_layers_mask: u64 = 0;
        let mut touched_high_layer = false;
        let mut seg_loop_ok = true;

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
            if S::PRE_FILTER_QUANT_BBOX
                && has_bbox
                && (x1_q < q_bx0 || x0_q > q_bx1 || y_q < q_by0 || y_q > q_by1)
            {
                continue;
            }
            let ll = h_layers[jg];
            let gidx = local_to_global_layer[ll as usize];
            if want_implicit_this_net
                && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx))
            {
                let tw_opt = if track_taper_width {
                    taper_map.get(&(0u8, jg)).copied()
                } else {
                    None
                };
                net_h_segs.push((gidx, y_q, x0_q, x1_q, tw_opt));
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
            if !sink.on_segment(0, ll, gidx, x0_q, y_q, x1_q, y_q, w_u, scale, &local_layer_names, meta) {
                seg_loop_ok = false;
                break;
            }
        }

        if seg_loop_ok {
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
                if S::PRE_FILTER_QUANT_BBOX
                    && has_bbox
                    && (x_q < q_bx0 || x_q > q_bx1 || y1_q < q_by0 || y0_q > q_by1)
                {
                    continue;
                }
                let ll = v_layers[jg];
                let gidx = local_to_global_layer[ll as usize];
                if want_implicit_this_net
                    && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx))
                {
                    let tw_opt = if track_taper_width {
                        taper_map.get(&(1u8, jg)).copied()
                    } else {
                        None
                    };
                    net_v_segs.push((gidx, x_q, y0_q, y1_q, tw_opt));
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
                if !sink.on_segment(1, ll, gidx, x_q, y0_q, x_q, y1_q, w_u, scale, &local_layer_names, meta) {
                    seg_loop_ok = false;
                    break;
                }
            }
        }

        if seg_loop_ok && dc > 0 {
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
                if S::PRE_FILTER_QUANT_BBOX
                    && has_bbox
                    && (x0_q.max(x1_q) < q_bx0
                        || x0_q.min(x1_q) > q_bx1
                        || y0_q.max(y1_q) < q_by0
                        || y0_q.min(y1_q) > q_by1)
                {
                    continue;
                }
                let ll = d_layers[jg];
                let gidx = local_to_global_layer[ll as usize];
                if want_implicit_this_net
                    && via_relevant_layers.as_ref().map_or(true, |s| s.contains(&gidx))
                {
                    let dr = if track_taper_width {
                        if let Some(&tw_v) = taper_map.get(&(2u8, jg)) {
                            LayerMeta::width_ratio_to_class_rank(tw_v, dlw[(gidx as usize).min(255)])
                        } else {
                            ndr_name_opt
                                .and_then(|nm| meta.ndr_rank_by_name.get(nm))
                                .and_then(|r| r.get(gidx as usize).copied())
                                .unwrap_or(0)
                        }
                    } else {
                        0
                    };
                    net_d_eps.push((gidx, x0_q, y0_q, dr));
                    net_d_eps.push((gidx, x1_q, y1_q, dr));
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
                if !sink.on_segment(2, ll, gidx, x0_q, y0_q, x1_q, y1_q, w_u, scale, &local_layer_names, meta) {
                    break;
                }
            }
        }

        h_glob_off += hc;
        v_glob_off += vc;
        d_glob_off += dc;
        h_act_off += hc;
        v_act_off += vc;
        d_act_off += dc;

        if p.include_vias && sink.can_accept_vias() {
            explicit_coords.clear();
            let lf_ref = layer_filter_set.as_ref();

            if ver == 1 {
                if let Some(nv) = v1_vias_by_net.get(&ni) {
                    for &(lfl, ltl, vxr, vyr, lvm) in nv {
                        let vx = cur_ax + vxr;
                        let vy = cur_ay + vyr;
                        let ga = local_to_global_layer[lfl as usize];
                        let gb = local_to_global_layer[ltl as usize];
                        let (fl, tl, fl_lidx, tl_lidx) = if ga > gb {
                            (gb, ga, ltl as usize, lfl as usize)
                        } else {
                            (ga, gb, lfl as usize, ltl as usize)
                        };
                        explicit_coords.insert((fl, tl, vx, vy));
                        sink.on_explicit_via(
                            fl_lidx,
                            tl_lidx,
                            fl,
                            tl,
                            vx,
                            vy,
                            lvm,
                            scale,
                            q_bbox,
                            lf_ref,
                            &local_layer_names,
                            &local_via_names,
                            meta,
                        );
                    }
                }
            } else {
                if let Some(ev) = net_ep_vias {
                    for &(sp_id, ep_ref) in ev {
                        let seg_idx = ep_ref >> 1;
                        if sp_id < spec_cnt && seg_idx < seg_refs.len() {
                            let (sx0, sy0, sx1, sy1) = seg_refs[seg_idx];
                            let (vx, vy) = if (ep_ref & 1) != 0 {
                                (sx1, sy1)
                            } else {
                                (sx0, sy0)
                            };
                            let fl = spec_gfl[sp_id];
                            let tl = spec_gtl[sp_id];
                            let lvm = if S::NEED_VIA_MASTERS { spec_vm_ids[sp_id] } else { 0 };
                            explicit_coords.insert((fl, tl, vx, vy));
                            sink.on_explicit_via(
                                spec_fl_lidx[sp_id],
                                spec_tl_lidx[sp_id],
                                fl,
                                tl,
                                vx,
                                vy,
                                lvm,
                                scale,
                                q_bbox,
                                lf_ref,
                                &local_layer_names,
                                &local_via_names,
                                meta,
                            );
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
                            let lvm = if S::NEED_VIA_MASTERS { spec_vm_ids[sp_id] } else { 0 };
                            explicit_coords.insert((fl, tl, vx, vy));
                            sink.on_explicit_via(
                                spec_fl_lidx[sp_id],
                                spec_tl_lidx[sp_id],
                                fl,
                                tl,
                                vx,
                                vy,
                                lvm,
                                scale,
                                q_bbox,
                                lf_ref,
                                &local_layer_names,
                                &local_via_names,
                                meta,
                            );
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
                            let lvm = if S::NEED_VIA_MASTERS { spec_vm_ids[sp_id] } else { 0 };
                            explicit_coords.insert((fl, tl, cx, cy));
                            sink.on_explicit_via(
                                spec_fl_lidx[sp_id],
                                spec_tl_lidx[sp_id],
                                fl,
                                tl,
                                cx,
                                cy,
                                lvm,
                                scale,
                                q_bbox,
                                lf_ref,
                                &local_layer_names,
                                &local_via_names,
                                meta,
                            );
                        }
                    }
                }
            }

            let has_multi_layer = touched_high_layer || touched_layers_mask.count_ones() >= 2;
            if want_implicit_this_net && has_multi_layer {
                let total_via_segs = net_h_segs.len() + net_v_segs.len() + (net_d_eps.len() >> 1);
                let has_orient_or_width = !meta.orient_set.is_empty() || !meta.width_set.is_empty();

                if total_via_segs <= 24 {
                    let pt_on_layer_small = |layer: u32, vx: i64, vy: i64| -> bool {
                        for &(g, y, x0, x1, _) in &net_h_segs {
                            if g == layer && y == vy && x0 <= vx && vx <= x1 {
                                return true;
                            }
                        }
                        for &(g, x, y0, y1, _) in &net_v_segs {
                            if g == layer && x == vx && y0 <= vy && vy <= y1 {
                                return true;
                            }
                        }
                        false
                    };
                    for &(fl, tl) in &meta.default_via_pairs {
                        if !touched_high_layer
                            && (fl >= 64
                                || tl >= 64
                                || (touched_layers_mask & (1u64 << fl)) == 0
                                || (touched_layers_mask & (1u64 << tl)) == 0)
                        {
                            continue;
                        }
                        if let Some(lf) = lf_ref {
                            if !lf.contains(&fl) && !lf.contains(&tl) {
                                continue;
                            }
                        }
                        small_pts_a.clear();
                        small_pts_b.clear();
                        for &(g, y, x0, x1, _) in &net_h_segs {
                            if g == fl {
                                small_pts_a.push((x0, y));
                                small_pts_a.push((x1, y));
                            } else if g == tl {
                                small_pts_b.push((x0, y));
                                small_pts_b.push((x1, y));
                            }
                        }
                        for &(g, x, y0, y1, _) in &net_v_segs {
                            if g == fl {
                                small_pts_a.push((x, y0));
                                small_pts_a.push((x, y1));
                            } else if g == tl {
                                small_pts_b.push((x, y0));
                                small_pts_b.push((x, y1));
                            }
                        }
                        for &(g, x, y, _) in &net_d_eps {
                            if g == fl {
                                small_pts_a.push((x, y));
                            } else if g == tl {
                                small_pts_b.push((x, y));
                            }
                        }
                        if small_pts_a.is_empty() || small_pts_b.is_empty() {
                            continue;
                        }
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
                        if small_common.is_empty() {
                            continue;
                        }
                        if S::RESOLVE_VIA_MASTER {
                            small_common.sort_unstable();
                            let fl_name = meta.layer_name(fl);
                            let tl_name = meta.layer_name(tl);
                            for &(vx, vy) in &small_common {
                                if !explicit_coords.is_empty()
                                    && explicit_coords.contains(&(fl, tl, vx, vy))
                                {
                                    continue;
                                }
                                let oc = if has_orient_or_width {
                                    orient_code_pair_small(fl, tl, vx, vy, &net_h_segs, &net_v_segs)
                                } else {
                                    0
                                };
                                let taper_ranks = if track_taper_width {
                                    let ndr_r = ndr_name_opt
                                        .and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                    let layer_rank_at = |gl: u32| -> u8 {
                                        let base_r = ndr_r
                                            .and_then(|r| r.get(gl as usize).copied())
                                            .unwrap_or(0);
                                        let dw = dlw[(gl as usize).min(255)];
                                        let mut best: i16 = -1;
                                        for &(g, y, s0, s1, tw_opt) in &net_h_segs {
                                            if g == gl && y == vy && s0 <= vx && vx <= s1 {
                                                let rr = match tw_opt {
                                                    Some(w) => LayerMeta::width_ratio_to_class_rank(w, dw),
                                                    None => base_r,
                                                } as i16;
                                                if rr > best {
                                                    best = rr;
                                                }
                                            }
                                        }
                                        for &(g, x, s0, s1, tw_opt) in &net_v_segs {
                                            if g == gl && x == vx && s0 <= vy && vy <= s1 {
                                                let rr = match tw_opt {
                                                    Some(w) => LayerMeta::width_ratio_to_class_rank(w, dw),
                                                    None => base_r,
                                                } as i16;
                                                if rr > best {
                                                    best = rr;
                                                }
                                            }
                                        }
                                        for &(g, px, py, dr) in &net_d_eps {
                                            if g == gl && px == vx && py == vy && (dr as i16) > best {
                                                best = dr as i16;
                                            }
                                        }
                                        if best < 0 { base_r } else { best as u8 }
                                    };
                                    Some((layer_rank_at(fl), layer_rank_at(tl)))
                                } else {
                                    None
                                };
                                let vm_name = meta.resolve_implicit_via_master(
                                    fl,
                                    tl,
                                    oc,
                                    ndr_name_opt,
                                    taper_ranks,
                                );
                                sink.on_implicit_via(
                                    fl, tl, vx, vy, vm_name, &fl_name, &tl_name, scale, q_bbox,
                                    lf_ref, meta,
                                );
                            }
                        } else {
                            let has_bare = meta.bare_set.contains(&(fl, tl));
                            for &(vx, vy) in &small_common {
                                if !explicit_coords.is_empty()
                                    && explicit_coords.contains(&(fl, tl, vx, vy))
                                {
                                    continue;
                                }
                                if !has_bare {
                                    let oc = orient_code_pair_small(
                                        fl,
                                        tl,
                                        vx,
                                        vy,
                                        &net_h_segs,
                                        &net_v_segs,
                                    );
                                    let mut matched =
                                        oc != 0 && meta.orient_set.contains(&(fl, tl, oc));
                                    if !matched && !meta.width_set.is_empty() {
                                        let ndr_r = ndr_name_opt
                                            .and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                        let r_fl = ndr_r
                                            .and_then(|r| r.get(fl as usize).copied())
                                            .unwrap_or(0);
                                        let r_tl = ndr_r
                                            .and_then(|r| r.get(tl as usize).copied())
                                            .unwrap_or(0);
                                        let wc = r_fl * 5 + r_tl;
                                        matched = (oc != 0
                                            && meta.width_set.contains(&(fl, tl, oc, wc)))
                                            || meta.width_set.contains(&(fl, tl, 0, wc));
                                    }
                                    if !matched {
                                        continue;
                                    }
                                }
                                sink.on_implicit_via(
                                    fl, tl, vx, vy, None, "", "", scale, q_bbox, lf_ref, meta,
                                );
                            }
                        }
                    }
                } else {
                    ep_by_glayer.clear();
                    h_by_ly.clear();
                    v_by_lx.clear();
                    if track_taper_width {
                        h_tw_by_ly.clear();
                        v_tw_by_lx.clear();
                        d_tw_by_lpt.clear();
                    }
                    for &(g, y, x0, x1, tw_opt) in &net_h_segs {
                        let pts = ep_by_glayer.entry(g).or_default();
                        pts.insert((x0, y));
                        pts.insert((x1, y));
                        h_by_ly.entry((g, y)).or_default().push((x0, x1));
                        if track_taper_width {
                            h_tw_by_ly.entry((g, y)).or_default().push((x0, x1, tw_opt));
                        }
                    }
                    for &(g, x, y0, y1, tw_opt) in &net_v_segs {
                        let pts = ep_by_glayer.entry(g).or_default();
                        pts.insert((x, y0));
                        pts.insert((x, y1));
                        v_by_lx.entry((g, x)).or_default().push((y0, y1));
                        if track_taper_width {
                            v_tw_by_lx.entry((g, x)).or_default().push((y0, y1, tw_opt));
                        }
                    }
                    for &(g, x, y, dr) in &net_d_eps {
                        ep_by_glayer.entry(g).or_default().insert((x, y));
                        if track_taper_width {
                            let e = d_tw_by_lpt.entry((g, x, y)).or_insert(0);
                            if dr > *e {
                                *e = dr;
                            }
                        }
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
                        if !touched_high_layer
                            && (fl >= 64
                                || tl >= 64
                                || (touched_layers_mask & (1u64 << fl)) == 0
                                || (touched_layers_mask & (1u64 << tl)) == 0)
                        {
                            continue;
                        }
                        let (Some(pts_a), Some(pts_b)) =
                            (ep_by_glayer.get(&fl), ep_by_glayer.get(&tl))
                        else {
                            continue;
                        };
                        if let Some(lf) = lf_ref {
                            if !lf.contains(&fl) && !lf.contains(&tl) {
                                continue;
                            }
                        }
                        if S::RESOLVE_VIA_MASTER {
                            common_btree.clear();
                            for &(vx, vy) in pts_a {
                                if pts_b.contains(&(vx, vy)) || pt_on_layer(tl, vx, vy) {
                                    common_btree.insert((vx, vy));
                                }
                            }
                            for &(vx, vy) in pts_b {
                                if !common_btree.contains(&(vx, vy)) && pt_on_layer(fl, vx, vy) {
                                    common_btree.insert((vx, vy));
                                }
                            }
                            if common_btree.is_empty() {
                                continue;
                            }
                            let fl_name = meta.layer_name(fl);
                            let tl_name = meta.layer_name(tl);
                            for &(vx, vy) in &common_btree {
                                if !explicit_coords.is_empty()
                                    && explicit_coords.contains(&(fl, tl, vx, vy))
                                {
                                    continue;
                                }
                                let oc = if has_orient_or_width {
                                    orient_code_pair(fl, tl, vx, vy, &h_by_ly, &v_by_lx)
                                } else {
                                    0
                                };
                                let taper_ranks = if track_taper_width {
                                    let ndr_r = ndr_name_opt
                                        .and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                    let layer_rank_at = |gl: u32| -> u8 {
                                        let base_r = ndr_r
                                            .and_then(|r| r.get(gl as usize).copied())
                                            .unwrap_or(0);
                                        let dw = dlw[(gl as usize).min(255)];
                                        let mut best: i16 = -1;
                                        if let Some(hs) = h_tw_by_ly.get(&(gl, vy)) {
                                            for &(s0, s1, tw_opt) in hs {
                                                if s0 <= vx && vx <= s1 {
                                                    let rr = match tw_opt {
                                                        Some(w) => {
                                                            LayerMeta::width_ratio_to_class_rank(
                                                                w, dw,
                                                            )
                                                        }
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
                                                        Some(w) => {
                                                            LayerMeta::width_ratio_to_class_rank(
                                                                w, dw,
                                                            )
                                                        }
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
                                let vm_name = meta.resolve_implicit_via_master(
                                    fl,
                                    tl,
                                    oc,
                                    ndr_name_opt,
                                    taper_ranks,
                                );
                                sink.on_implicit_via(
                                    fl, tl, vx, vy, vm_name, &fl_name, &tl_name, scale, q_bbox,
                                    lf_ref, meta,
                                );
                            }
                        } else {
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
                                if !explicit_coords.is_empty()
                                    && explicit_coords.contains(&(fl, tl, vx, vy))
                                {
                                    continue;
                                }
                                if !has_bare {
                                    let oc = orient_code_pair(fl, tl, vx, vy, &h_by_ly, &v_by_lx);
                                    let mut matched =
                                        oc != 0 && meta.orient_set.contains(&(fl, tl, oc));
                                    if !matched && !meta.width_set.is_empty() {
                                        let ndr_r = ndr_name_opt
                                            .and_then(|nm| meta.ndr_rank_by_name.get(nm));
                                        let r_fl = ndr_r
                                            .and_then(|r| r.get(fl as usize).copied())
                                            .unwrap_or(0);
                                        let r_tl = ndr_r
                                            .and_then(|r| r.get(tl as usize).copied())
                                            .unwrap_or(0);
                                        let wc = r_fl * 5 + r_tl;
                                        matched = (oc != 0
                                            && meta.width_set.contains(&(fl, tl, oc, wc)))
                                            || meta.width_set.contains(&(fl, tl, 0, wc));
                                    }
                                    if !matched {
                                        continue;
                                    }
                                }
                                sink.on_implicit_via(
                                    fl, tl, vx, vy, None, "", "", scale, q_bbox, lf_ref, meta,
                                );
                            }
                        }
                    }
                }
            }
        }

        if !sink.finish_net(ni, &names, has_bbox_or_layer_filter) {
            break;
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[inline]
pub(crate) fn decode_chunk_soa(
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
    let params = NetcDecodeParams {
        chunk_bytes: task.chunk_bytes.as_slice(),
        is_framed: task.is_framed,
        layer_indices: task.layer_indices.as_deref(),
        skip_bitset: task.skip_bitset.as_ref().map(|s| s.as_slice()),
        skip_bit_offset: task.skip_bit_offset,
        only_bitset: task.only_bitset.as_ref().map(|s| s.as_slice()),
        only_bit_offset: task.only_bit_offset,
        target_nets,
        net_prefix,
        bbox_um,
        include_vias,
    };
    let mut sink = SoaByteSink::new(
        max_nets,
        max_segments,
        max_vias,
        max_net_names,
        tag_override,
        compute_bbox,
    );
    decode_netc_chunk(&params, meta, &mut sink)?;
    Ok(sink.out)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn decode_single_chunk_soa(
    chunk_bytes: &[u8],
    is_framed: bool,
    meta: &LayerMeta,
    target_nets: Option<&HashSet<String>>,
    net_prefix: Option<&str>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    layer_indices: Option<&[u32]>,
    include_vias: bool,
    max_nets: usize,
    max_segments: usize,
    max_net_names: usize,
    tag_override: Option<u32>,
    skip_bitset: Option<&[u8]>,
    skip_bit_offset: usize,
) -> Result<SoaChunkOut, String> {
    let params = NetcDecodeParams {
        chunk_bytes,
        is_framed,
        layer_indices,
        skip_bitset,
        skip_bit_offset,
        only_bitset: None,
        only_bit_offset: 0,
        target_nets,
        net_prefix,
        bbox_um,
        include_vias,
    };
    let mut sink = SoaByteSink::new(max_nets, max_segments, 0, max_net_names, tag_override, false);
    decode_netc_chunk(&params, meta, &mut sink)?;
    Ok(sink.out)
}

pub(crate) fn decode_chunk_nets(
    task: &ChunkTask,
    meta: &LayerMeta,
    target_nets: Option<&HashSet<String>>,
    bbox_um: Option<(f64, f64, f64, f64)>,
    include_vias: bool,
) -> Result<Vec<DecNet>, String> {
    let params = NetcDecodeParams {
        chunk_bytes: task.chunk_bytes.as_slice(),
        is_framed: task.is_framed,
        layer_indices: task.layer_indices.as_deref(),
        skip_bitset: task.skip_bitset.as_ref().map(|s| s.as_slice()),
        skip_bit_offset: task.skip_bit_offset,
        only_bitset: task.only_bitset.as_ref().map(|s| s.as_slice()),
        only_bit_offset: task.only_bit_offset,
        target_nets,
        net_prefix: None,
        bbox_um,
        include_vias,
    };
    let mut sink = DecNetVecSink::new(bbox_um);
    decode_netc_chunk(&params, meta, &mut sink)?;
    Ok(sink.out_nets)
}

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
