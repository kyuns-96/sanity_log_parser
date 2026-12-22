use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use crate::nets_parse::{DSeg, HSeg, ParsedShard, RsNetRouteStore, VSeg, SPATIAL_GLOBAL_BUCKET};
use crate::util::{
    blake2b_var, build_pool, encode_str_table, f32_round5, gcd_u64, push_svarint, push_uvarint,
    round5, xz_compress, zlib_compress,
};

const WIDTH_LABELS: [&str; 5] = ["1x", "1.5x", "2x", "3x", "4x+"];
const BLOOM_NET_BYTES: usize = 256;
const BLOOM_NET_BITS: usize = BLOOM_NET_BYTES * 8;
const BLOOM_PFX_BYTES: usize = 64;
const BLOOM_PFX_BITS: usize = BLOOM_PFX_BYTES * 8;

const NET_ROUTE_PACK_MAGIC: &[u8; 8] = b"DAFPNET1";
const NET_ROUTE_PACK_FORMAT_VERSION: u8 = 1;
const NET_ROUTE_ARTIFACT_TYPE_CHUNK: u8 = 2;
const NET_ROUTE_CHUNK_BODY_MAGIC: &[u8; 4] = b"NETC";
const NET_ROUTE_CHUNK_BODY_VERSION: u32 = 4;

#[inline]
fn width_ratio_to_rank(width_um: f64, default_width_um: f64) -> usize {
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

#[inline]
fn width_pair_str(r_fl: usize, r_tl: usize) -> String {
    format!("{}-{}", WIDTH_LABELS[r_fl], WIDTH_LABELS[r_tl])
}

#[inline]
fn orient_code(fl_h: bool, fl_v: bool, tl_h: bool, tl_v: bool) -> u8 {
    // 0 = None, 1 = "H", 2 = "HV", 3 = "V", 4 = "VH"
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

#[inline]
fn orient_str(code: u8) -> &'static str {
    match code {
        1 => "H",
        2 => "HV",
        3 => "V",
        4 => "VH",
        _ => "",
    }
}

#[inline]
fn parse_orient_code(s: &str) -> u8 {
    match s {
        "H" => 1,
        "HV" => 2,
        "V" => 3,
        "VH" => 4,
        _ => 0,
    }
}

pub(crate) struct ShardRemap {
    pub layer_remap: Vec<u32>,
    pub layer_is_identity: bool,
    pub ndr_remap: Vec<u32>,
    pub taper_remap: Vec<i32>,
    pub taper_is_identity: bool,
    pub need_resort: bool,
    pub via_ctx_map: FxHashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
}

pub(crate) struct UnpackedNet<'a> {
    pub name: &'a [u8],
    pub ndr_id: u32,
    pub h_segs: Vec<HSeg>,
    pub v_segs: Vec<VSeg>,
    pub d_segs: Vec<DSeg>,
    pub vias: Vec<(u32, u32, i64, i64, u32)>, // (fl, tl, vx, vy, vm_idx) sorted & deduped
}

pub(crate) fn unpack_net<'a>(shard: &'a ParsedShard, idx: usize, remap: &ShardRemap) -> UnpackedNet<'a> {
    let n0 = if idx == 0 { 0 } else { shard.name_ends[idx - 1] as usize };
    let n1 = shard.name_ends[idx] as usize;
    let name = &shard.names_blob[n0..n1];
    let ndr_id = remap.ndr_remap[shard.ndr_ids[idx] as usize];

    let h0 = if idx == 0 { 0 } else { shard.h_ends[idx - 1] as usize };
    let h1 = shard.h_ends[idx] as usize;
    let mut h_segs = if h0 == h1 {
        Vec::new()
    } else if remap.layer_is_identity && remap.taper_is_identity {
        shard.h_segs[h0..h1].to_vec()
    } else {
        shard.h_segs[h0..h1]
            .iter()
            .map(|s| HSeg {
                lidx: remap.layer_remap[s.lidx as usize],
                y: s.y,
                x0: s.x0,
                len: s.len,
                taper: if s.taper >= 0 { remap.taper_remap[s.taper as usize] } else { -1 },
            })
            .collect()
    };
    if remap.need_resort && h_segs.len() > 1 {
        h_segs.sort_unstable();
    }

    let v0 = if idx == 0 { 0 } else { shard.v_ends[idx - 1] as usize };
    let v1 = shard.v_ends[idx] as usize;
    let mut v_segs = if v0 == v1 {
        Vec::new()
    } else if remap.layer_is_identity && remap.taper_is_identity {
        shard.v_segs[v0..v1].to_vec()
    } else {
        shard.v_segs[v0..v1]
            .iter()
            .map(|s| VSeg {
                lidx: remap.layer_remap[s.lidx as usize],
                x: s.x,
                y0: s.y0,
                len: s.len,
                taper: if s.taper >= 0 { remap.taper_remap[s.taper as usize] } else { -1 },
            })
            .collect()
    };
    if remap.need_resort && v_segs.len() > 1 {
        v_segs.sort_unstable();
    }

    let d0 = if idx == 0 { 0 } else { shard.d_ends[idx - 1] as usize };
    let d1 = shard.d_ends[idx] as usize;
    let mut d_segs = if d0 == d1 {
        Vec::new()
    } else if remap.layer_is_identity && remap.taper_is_identity {
        shard.d_segs[d0..d1].to_vec()
    } else {
        shard.d_segs[d0..d1]
            .iter()
            .map(|s| DSeg {
                lidx: remap.layer_remap[s.lidx as usize],
                x0: s.x0,
                y0: s.y0,
                x1: s.x1,
                y1: s.y1,
                taper: if s.taper >= 0 { remap.taper_remap[s.taper as usize] } else { -1 },
            })
            .collect()
    };
    if remap.need_resort && d_segs.len() > 1 {
        d_segs.sort_unstable();
    }

    let va0 = if idx == 0 { 0 } else { shard.via_ends[idx - 1] as usize };
    let va1 = shard.via_ends[idx] as usize;
    let mut vias: Vec<(u32, u32, i64, i64, u32)> = if va0 == va1 {
        Vec::new()
    } else {
        let mut out = Vec::with_capacity(va1 - va0);
        for rv in &shard.raw_vias[va0..va1] {
            if let Some(entries) = remap.via_ctx_map.get(&(rv.local_vid, rv.cl, rv.nl_p1)) {
                for &(fl, tl, vid) in entries {
                    out.push((fl, tl, rv.vx, rv.vy, vid));
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    };
    let _ = &mut vias;

    UnpackedNet {
        name,
        ndr_id,
        h_segs,
        v_segs,
        d_segs,
        vias,
    }
}

pub(crate) fn parse_remaps(
    py_remaps: Vec<(
        Vec<u32>,
        bool,
        Vec<u32>,
        Vec<i32>,
        bool,
        bool,
        HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
    )>,
) -> Vec<ShardRemap> {
    py_remaps
        .into_iter()
        .map(|(lr, li, nr, tr, ti, ns, vm)| {
            let mut fx = FxHashMap::default();
            fx.reserve(vm.len());
            for (k, v) in vm {
                fx.insert(k, v);
            }
            ShardRemap {
                layer_remap: lr,
                layer_is_identity: li,
                ndr_remap: nr,
                taper_remap: tr,
                taper_is_identity: ti,
                need_resort: ns,
                via_ctx_map: fx,
            }
        })
        .collect()
}

struct DefaultViaLookup {
    // key: (fl, tl, orient_code, width_rank_pair_code)
    // width_rank_pair_code: 255 = None, else r_fl * 5 + r_tl (0..24)
    bare: FxHashMap<(u32, u32), u32>,
    by_orient: FxHashMap<(u32, u32, u8), u32>,
    by_wc: FxHashMap<(u32, u32, u8), u32>,
    by_orient_wc: FxHashMap<(u32, u32, u8, u8), u32>,
    has_oriented: bool,
    has_width: bool,
    cand_by_pair: FxHashMap<(u32, u32), FxHashSet<u32>>,
}

fn parse_wclass_code(wc: &str) -> Option<u8> {
    let (a, b) = wc.split_once('-')?;
    let ra = WIDTH_LABELS.iter().position(|&x| x == a)?;
    let rb = WIDTH_LABELS.iter().position(|&x| x == b)?;
    Some((ra * 5 + rb) as u8)
}

impl DefaultViaLookup {
    fn from_flat(entries: Vec<(u32, u32, String, String, u32)>) -> Self {
        let mut bare = FxHashMap::default();
        let mut by_orient = FxHashMap::default();
        let mut by_wc = FxHashMap::default();
        let mut by_orient_wc = FxHashMap::default();
        let mut has_oriented = false;
        let mut has_width = false;
        let mut cand_by_pair: FxHashMap<(u32, u32), FxHashSet<u32>> = FxHashMap::default();

        for (fl, tl, orient, wc, vm) in entries {
            cand_by_pair.entry((fl, tl)).or_default().insert(vm);
            let oc = parse_orient_code(&orient);
            if !wc.is_empty() {
                has_width = true;
                if let Some(wcc) = parse_wclass_code(&wc) {
                    if oc != 0 {
                        has_oriented = true;
                        by_orient_wc.insert((fl, tl, oc, wcc), vm);
                    } else {
                        by_wc.insert((fl, tl, wcc), vm);
                    }
                }
            } else if oc != 0 {
                has_oriented = true;
                by_orient.insert((fl, tl, oc), vm);
            } else {
                bare.insert((fl, tl), vm);
            }
        }
        Self {
            bare,
            by_orient,
            by_wc,
            by_orient_wc,
            has_oriented,
            has_width,
            cand_by_pair,
        }
    }

    #[inline]
    fn lookup(&self, fl: u32, tl: u32, oc: u8, wcc: Option<u8>) -> Option<u32> {
        if let Some(w) = wcc {
            if oc != 0 {
                if let Some(&vm) = self.by_orient_wc.get(&(fl, tl, oc, w)) {
                    return Some(vm);
                }
            }
            if let Some(&vm) = self.by_wc.get(&(fl, tl, w)) {
                return Some(vm);
            }
        }
        if oc != 0 {
            if let Some(&vm) = self.by_orient.get(&(fl, tl, oc)) {
                return Some(vm);
            }
        }
        self.bare.get(&(fl, tl)).copied()
    }
}

#[inline]
fn scan_layer_hv_idx(
    layer: u32,
    vx: i64,
    vy: i64,
    h_idx_by_ly: &FxHashMap<(u32, i64), Vec<(i64, i64, usize)>>,
    v_idx_by_lx: &FxHashMap<(u32, i64), Vec<(i64, i64, usize)>>,
) -> (bool, bool, Option<(usize, i64)>) {
    let mut on_h = false;
    let mut on_v = false;
    let mut int_hit: Option<(usize, i64)> = None;
    if let Some(hsegs) = h_idx_by_ly.get(&(layer, vy)) {
        for &(x0, x1, seg_idx) in hsegs {
            if x0 <= vx && vx <= x1 {
                on_h = true;
                if x0 < vx && vx < x1 {
                    int_hit = Some((seg_idx, vx - x0));
                    break;
                }
            }
        }
    }
    if let Some(vsegs) = v_idx_by_lx.get(&(layer, vx)) {
        for &(y0, y1, seg_idx) in vsegs {
            if y0 <= vy && vy <= y1 {
                on_v = true;
                if int_hit.is_none() && y0 < vy && vy < y1 {
                    int_hit = Some((seg_idx, vy - y0));
                    break;
                }
                if int_hit.is_some() {
                    break;
                }
            }
        }
    }
    (on_h, on_v, int_hit)
}

#[allow(clippy::too_many_arguments)]
fn junction_wclass_taper(
    fl: u32,
    tl: u32,
    vx: i64,
    vy: i64,
    h_segs: &[HSeg],
    v_segs: &[VSeg],
    hc: usize,
    h_idx_by_ly: &FxHashMap<(u32, i64), Vec<(i64, i64, usize)>>,
    v_idx_by_lx: &FxHashMap<(u32, i64), Vec<(i64, i64, usize)>>,
    d_tw_by_lpt: Option<&FxHashMap<(u32, i64, i64), usize>>,
    ndr_ranks: Option<&[u8]>,
    default_widths: &[f64],
    taper_widths_f32: &[f64],
) -> u8 {
    let base_fl = ndr_ranks
        .and_then(|r| r.get(fl as usize).copied())
        .unwrap_or(0) as usize;
    let base_tl = ndr_ranks
        .and_then(|r| r.get(tl as usize).copied())
        .unwrap_or(0) as usize;
    let n_tw = taper_widths_f32.len();
    let get_tr = |layer: u32, tw: i32| -> usize {
        let dw = default_widths.get(layer as usize).copied().unwrap_or(0.0);
        width_ratio_to_rank(taper_widths_f32[tw as usize], dw)
    };

    let mut r_fl: i32 = -1;
    if let Some(hs) = h_idx_by_ly.get(&(fl, vy)) {
        for &(x0, x1, seg_idx) in hs {
            if x0 <= vx && vx <= x1 {
                let tw = h_segs[seg_idx].taper;
                let rr = if tw >= 0 && (tw as usize) < n_tw {
                    get_tr(fl, tw)
                } else {
                    base_fl
                } as i32;
                if rr > r_fl {
                    r_fl = rr;
                }
            }
        }
    }
    if let Some(vs) = v_idx_by_lx.get(&(fl, vx)) {
        for &(y0, y1, seg_idx) in vs {
            if y0 <= vy && vy <= y1 {
                let tw = v_segs[seg_idx - hc].taper;
                let rr = if tw >= 0 && (tw as usize) < n_tw {
                    get_tr(fl, tw)
                } else {
                    base_fl
                } as i32;
                if rr > r_fl {
                    r_fl = rr;
                }
            }
        }
    }
    if let Some(dm) = d_tw_by_lpt {
        if let Some(&dr) = dm.get(&(fl, vx, vy)) {
            if (dr as i32) > r_fl {
                r_fl = dr as i32;
            }
        }
    }
    if r_fl < 0 {
        r_fl = base_fl as i32;
    }

    let mut r_tl: i32 = -1;
    if let Some(hs) = h_idx_by_ly.get(&(tl, vy)) {
        for &(x0, x1, seg_idx) in hs {
            if x0 <= vx && vx <= x1 {
                let tw = h_segs[seg_idx].taper;
                let rr = if tw >= 0 && (tw as usize) < n_tw {
                    get_tr(tl, tw)
                } else {
                    base_tl
                } as i32;
                if rr > r_tl {
                    r_tl = rr;
                }
            }
        }
    }
    if let Some(vs) = v_idx_by_lx.get(&(tl, vx)) {
        for &(y0, y1, seg_idx) in vs {
            if y0 <= vy && vy <= y1 {
                let tw = v_segs[seg_idx - hc].taper;
                let rr = if tw >= 0 && (tw as usize) < n_tw {
                    get_tr(tl, tw)
                } else {
                    base_tl
                } as i32;
                if rr > r_tl {
                    r_tl = rr;
                }
            }
        }
    }
    if let Some(dm) = d_tw_by_lpt {
        if let Some(&dr) = dm.get(&(tl, vx, vy)) {
            if (dr as i32) > r_tl {
                r_tl = dr as i32;
            }
        }
    }
    if r_tl < 0 {
        r_tl = base_tl as i32;
    }
    ((r_fl as usize) * 5 + (r_tl as usize)) as u8
}

#[derive(Default, Clone)]
struct ViaFilterStats {
    total: u64,
    omitted: u64,
    omitted_corner: u64,
    omitted_t_junction: u64,
    exceptions: u64,
    not_adjacent: u64,
    default_mismatch: u64,
    endpoint_miss: u64,
    t_junction_miss: u64,
    one_side_endpoint: u64,
    one_side_interior: u64,
    floating: u64,
    encoded_endpoint_ref: u64,
    encoded_seg_interior: u64,
    encoded_coord: u64,
    coord_zero_seg_net: u64,
    coord_stacked_dup: u64,
    coord_with_segs: u64,
}

impl ViaFilterStats {
    fn merge(&mut self, o: &Self) {
        self.total += o.total;
        self.omitted += o.omitted;
        self.omitted_corner += o.omitted_corner;
        self.omitted_t_junction += o.omitted_t_junction;
        self.exceptions += o.exceptions;
        self.not_adjacent += o.not_adjacent;
        self.default_mismatch += o.default_mismatch;
        self.endpoint_miss += o.endpoint_miss;
        self.t_junction_miss += o.t_junction_miss;
        self.one_side_endpoint += o.one_side_endpoint;
        self.one_side_interior += o.one_side_interior;
        self.floating += o.floating;
        self.encoded_endpoint_ref += o.encoded_endpoint_ref;
        self.encoded_seg_interior += o.encoded_seg_interior;
        self.encoded_coord += o.encoded_coord;
        self.coord_zero_seg_net += o.coord_zero_seg_net;
        self.coord_stacked_dup += o.coord_stacked_dup;
        self.coord_with_segs += o.coord_with_segs;
    }

    fn to_py_dict<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let d = PyDict::new(py);
        d.set_item("total", self.total)?;
        d.set_item("omitted", self.omitted)?;
        d.set_item("omitted_corner", self.omitted_corner)?;
        d.set_item("omitted_t_junction", self.omitted_t_junction)?;
        d.set_item("exceptions", self.exceptions)?;
        d.set_item("not_adjacent", self.not_adjacent)?;
        d.set_item("default_mismatch", self.default_mismatch)?;
        d.set_item("endpoint_miss", self.endpoint_miss)?;
        d.set_item("t_junction_miss", self.t_junction_miss)?;
        d.set_item("one_side_endpoint", self.one_side_endpoint)?;
        d.set_item("one_side_interior", self.one_side_interior)?;
        d.set_item("floating", self.floating)?;
        d.set_item("encoded_endpoint_ref", self.encoded_endpoint_ref)?;
        d.set_item("encoded_seg_interior", self.encoded_seg_interior)?;
        d.set_item("encoded_coord", self.encoded_coord)?;
        d.set_item("coord_zero_seg_net", self.coord_zero_seg_net)?;
        d.set_item("coord_stacked_dup", self.coord_stacked_dup)?;
        d.set_item("coord_with_segs", self.coord_with_segs)?;
        Ok(d)
    }
}

struct ClassifiedVias {
    ep_excs: Vec<(usize, u32, u32, i64, i64, u32)>,
    int_excs: Vec<(usize, i64, u32, u32, i64, i64, u32)>,
    coord_excs: Vec<(i64, i64, u32, u32, u32)>,
    n_vias: usize,
}

#[allow(clippy::too_many_arguments)]
fn classify_net_vias(
    net: &UnpackedNet<'_>,
    dvia: &DefaultViaLookup,
    default_widths: &[f64],
    ndr_rank_by_id: &FxHashMap<u32, Vec<u8>>,
    taper_widths_f32: &[f64],
    stats: &mut ViaFilterStats,
) -> ClassifiedVias {
    let vias = &net.vias;
    if vias.is_empty() {
        return ClassifiedVias {
            ep_excs: Vec::new(),
            int_excs: Vec::new(),
            coord_excs: Vec::new(),
            n_vias: 0,
        };
    }
    let hc = net.h_segs.len();
    let vc = net.v_segs.len();
    let dc = net.d_segs.len();
    let n_vias = vias.len();

    if hc == 0 && vc == 0 && dc == 0 {
        let mut coord_excs = Vec::with_capacity(n_vias);
        let mut st_not_adj = 0u64;
        let mut seen_pts: FxHashSet<(i64, i64)> = FxHashSet::default();
        let mut st_c_zero = 0u64;
        let mut st_c_dup = 0u64;
        for &(fl, tl, vx, vy, vm) in vias {
            if tl != fl + 1 {
                st_not_adj += 1;
            }
            coord_excs.push((vx, vy, fl, tl, vm));
            if seen_pts.insert((vx, vy)) {
                st_c_zero += 1;
            } else {
                st_c_dup += 1;
            }
        }
        let st_float = (n_vias as u64) - st_not_adj;
        stats.total += n_vias as u64;
        stats.exceptions += n_vias as u64;
        stats.not_adjacent += st_not_adj;
        stats.endpoint_miss += st_float;
        stats.floating += st_float;
        stats.encoded_coord += n_vias as u64;
        stats.coord_zero_seg_net += st_c_zero;
        stats.coord_stacked_dup += st_c_dup;
        return ClassifiedVias {
            ep_excs: Vec::new(),
            int_excs: Vec::new(),
            coord_excs,
            n_vias,
        };
    }

    #[derive(Default, Clone, Copy)]
    struct LayerBitFilter {
        lo: u128,
        hi: bool,
    }
    impl LayerBitFilter {
        #[inline]
        fn insert(&mut self, lidx: u32) {
            if lidx < 128 {
                self.lo |= 1u128 << lidx;
            } else {
                self.hi = true;
            }
        }
        #[inline]
        fn contains(&self, lidx: u32) -> bool {
            if lidx < 128 {
                (self.lo & (1u128 << lidx)) != 0
            } else {
                self.hi
            }
        }
    }

    let mut via_mask = LayerBitFilter::default();
    for &(fl, tl, _, _, _) in vias {
        via_mask.insert(fl);
        via_mask.insert(tl);
    }

    let mut h_idx_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64, usize)>> = FxHashMap::default();
    let mut v_idx_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64, usize)>> = FxHashMap::default();
    let mut ep_ref_by_lpt: FxHashMap<(u32, i64, i64), usize> = FxHashMap::default();
    let mut seg_mask = LayerBitFilter::default();
    let mut hv_mask = LayerBitFilter::default();
    let n_tw = taper_widths_f32.len();
    let has_taper_tbl = dvia.has_width && n_tw > 0;
    let mut net_has_taper = false;
    let mut d_tw_by_lpt: Option<FxHashMap<(u32, i64, i64), usize>> = None;

    for (k, s) in net.h_segs.iter().enumerate() {
        if !via_mask.contains(s.lidx) {
            continue;
        }
        seg_mask.insert(s.lidx);
        hv_mask.insert(s.lidx);
        if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
            net_has_taper = true;
        }
        let x1 = s.x0 + s.len;
        h_idx_by_ly.entry((s.lidx, s.y)).or_default().push((s.x0, x1, k));
        let ep0 = k << 1;
        ep_ref_by_lpt.entry((s.lidx, s.x0, s.y)).or_insert(ep0);
        ep_ref_by_lpt.entry((s.lidx, x1, s.y)).or_insert(ep0 | 1);
    }

    for (k, s) in net.v_segs.iter().enumerate() {
        if !via_mask.contains(s.lidx) {
            continue;
        }
        seg_mask.insert(s.lidx);
        hv_mask.insert(s.lidx);
        if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
            net_has_taper = true;
        }
        let y1 = s.y0 + s.len;
        let seg_idx = hc + k;
        v_idx_by_lx.entry((s.lidx, s.x)).or_default().push((s.y0, y1, seg_idx));
        let ep0 = seg_idx << 1;
        ep_ref_by_lpt.entry((s.lidx, s.x, s.y0)).or_insert(ep0);
        ep_ref_by_lpt.entry((s.lidx, s.x, y1)).or_insert(ep0 | 1);
    }

    for (k, s) in net.d_segs.iter().enumerate() {
        if !via_mask.contains(s.lidx) {
            continue;
        }
        seg_mask.insert(s.lidx);
        let seg_idx = hc + vc + k;
        let ep0 = seg_idx << 1;
        ep_ref_by_lpt.entry((s.lidx, s.x0, s.y0)).or_insert(ep0);
        ep_ref_by_lpt.entry((s.lidx, s.x1, s.y1)).or_insert(ep0 | 1);
        if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
            net_has_taper = true;
            let dw = default_widths.get(s.lidx as usize).copied().unwrap_or(0.0);
            let r = width_ratio_to_rank(taper_widths_f32[s.taper as usize], dw);
            let dm = d_tw_by_lpt.get_or_insert_with(FxHashMap::default);
            let e0 = dm.entry((s.lidx, s.x0, s.y0)).or_insert(0);
            if r > *e0 {
                *e0 = r;
            }
            let e1 = dm.entry((s.lidx, s.x1, s.y1)).or_insert(0);
            if r > *e1 {
                *e1 = r;
            }
        }
    }

    let ndr_ranks = if dvia.has_width && net.ndr_id > 0 {
        ndr_rank_by_id.get(&net.ndr_id).map(|v| v.as_slice())
    } else {
        None
    };

    let mut ep_ref_any: Option<FxHashMap<(i64, i64), usize>> = None;
    let mut h_idx_by_y: Option<FxHashMap<i64, Vec<(i64, i64, usize)>>> = None;
    let mut v_idx_by_x: Option<FxHashMap<i64, Vec<(i64, i64, usize)>>> = None;

    let build_ep_any = |net: &UnpackedNet<'_>| -> FxHashMap<(i64, i64), usize> {
        let mut m = FxHashMap::default();
        for (k, s) in net.h_segs.iter().enumerate() {
            let ep0 = k << 1;
            m.entry((s.x0, s.y)).or_insert(ep0);
            m.entry((s.x0 + s.len, s.y)).or_insert(ep0 | 1);
        }
        for (k, s) in net.v_segs.iter().enumerate() {
            let ep0 = (hc + k) << 1;
            m.entry((s.x, s.y0)).or_insert(ep0);
            m.entry((s.x, s.y0 + s.len)).or_insert(ep0 | 1);
        }
        for (k, s) in net.d_segs.iter().enumerate() {
            let ep0 = (hc + vc + k) << 1;
            m.entry((s.x0, s.y0)).or_insert(ep0);
            m.entry((s.x1, s.y1)).or_insert(ep0 | 1);
        }
        m
    };

    let build_any_int = |net: &UnpackedNet<'_>| {
        let mut hy: FxHashMap<i64, Vec<(i64, i64, usize)>> = FxHashMap::default();
        for (k, s) in net.h_segs.iter().enumerate() {
            hy.entry(s.y).or_default().push((s.x0, s.x0 + s.len, k));
        }
        let mut vx_m: FxHashMap<i64, Vec<(i64, i64, usize)>> = FxHashMap::default();
        for (k, s) in net.v_segs.iter().enumerate() {
            vx_m.entry(s.x).or_default().push((s.y0, s.y0 + s.len, hc + k));
        }
        (hy, vx_m)
    };

    let lookup_any_int = |vx: i64,
                          vy: i64,
                          hy: &FxHashMap<i64, Vec<(i64, i64, usize)>>,
                          vx_m: &FxHashMap<i64, Vec<(i64, i64, usize)>>|
     -> Option<(usize, i64)> {
        if let Some(hs) = hy.get(&vy) {
            let mut best: Option<(usize, i64)> = None;
            for &(x0, x1, seg_idx) in hs {
                if x0 < vx && vx < x1 {
                    if best.map_or(true, |(bs, _)| seg_idx < bs) {
                        best = Some((seg_idx, vx - x0));
                    }
                }
            }
            if best.is_some() {
                return best;
            }
        }
        if let Some(vs) = vx_m.get(&vx) {
            let mut best: Option<(usize, i64)> = None;
            for &(y0, y1, seg_idx) in vs {
                if y0 < vy && vy < y1 {
                    if best.map_or(true, |(bs, _)| seg_idx < bs) {
                        best = Some((seg_idx, vy - y0));
                    }
                }
            }
            if best.is_some() {
                return best;
            }
        }
        None
    };

    let mut ep_excs = Vec::new();
    let mut int_excs = Vec::new();
    let mut coord_excs = Vec::new();

    let mut st_omitted = 0u64;
    let mut st_omitted_corner = 0u64;
    let mut st_omitted_t_junc = 0u64;
    let mut st_not_adj = 0u64;
    let mut st_def_mis = 0u64;
    let mut st_ep_miss = 0u64;
    let mut st_t_miss = 0u64;
    let mut st_one_ep = 0u64;
    let mut st_one_int = 0u64;
    let mut st_float = 0u64;

    let compute_wcc = |fl: u32, tl: u32, vx: i64, vy: i64| -> Option<u8> {
        if !dvia.has_width {
            None
        } else if !net_has_taper {
            match ndr_ranks {
                None => Some(0u8),
                Some(nr) => {
                    let r0 = nr.get(fl as usize).copied().unwrap_or(0) as usize;
                    let r1 = nr.get(tl as usize).copied().unwrap_or(0) as usize;
                    Some((r0 * 5 + r1) as u8)
                }
            }
        } else {
            Some(junction_wclass_taper(
                fl,
                tl,
                vx,
                vy,
                &net.h_segs,
                &net.v_segs,
                hc,
                &h_idx_by_ly,
                &v_idx_by_lx,
                d_tw_by_lpt.as_ref(),
                ndr_ranks,
                default_widths,
                taper_widths_f32,
            ))
        }
    };

    for &(fl, tl, vx, vy, vm_idx) in vias {
        let ep_a = if seg_mask.contains(fl) {
            ep_ref_by_lpt.get(&(fl, vx, vy)).copied()
        } else {
            None
        };
        let ep_b = if seg_mask.contains(tl) {
            ep_ref_by_lpt.get(&(tl, vx, vy)).copied()
        } else {
            None
        };

        if tl != fl + 1 {
            st_not_adj += 1;
            if let Some(ea) = ep_a {
                ep_excs.push((ea, fl, tl, vx, vy, vm_idx));
                continue;
            }
            if let Some(eb) = ep_b {
                ep_excs.push((eb, fl, tl, vx, vy, vm_idx));
                continue;
            }
            let ea_map = ep_ref_any.get_or_insert_with(|| build_ep_any(net));
            if let Some(&e_any) = ea_map.get(&(vx, vy)) {
                ep_excs.push((e_any, fl, tl, vx, vy, vm_idx));
                continue;
            }
            let mut int_hit = if hv_mask.contains(fl) {
                scan_layer_hv_idx(fl, vx, vy, &h_idx_by_ly, &v_idx_by_lx).2
            } else {
                None
            };
            if int_hit.is_none() && hv_mask.contains(tl) {
                int_hit = scan_layer_hv_idx(tl, vx, vy, &h_idx_by_ly, &v_idx_by_lx).2;
            }
            if int_hit.is_none() && (hc > 0 || vc > 0) {
                if h_idx_by_y.is_none() {
                    let (hy, vxm) = build_any_int(net);
                    h_idx_by_y = Some(hy);
                    v_idx_by_x = Some(vxm);
                }
                int_hit = lookup_any_int(vx, vy, h_idx_by_y.as_ref().unwrap(), v_idx_by_x.as_ref().unwrap());
            }
            if let Some((si, off)) = int_hit {
                int_excs.push((si, off, fl, tl, vx, vy, vm_idx));
            } else {
                coord_excs.push((vx, vy, fl, tl, vm_idx));
            }
            continue;
        }

        // Adjacent pair (tl == fl + 1)
        if let (Some(ea), Some(_eb)) = (ep_a, ep_b) {
            if dvia.cand_by_pair.get(&(fl, tl)).map_or(false, |s| s.contains(&vm_idx)) {
                let oc = if dvia.has_oriented {
                    let (ah, av, _) = scan_layer_hv_idx(fl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                    let (bh, bv, _) = scan_layer_hv_idx(tl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                    orient_code(ah, av, bh, bv)
                } else {
                    0
                };
                let wcc = compute_wcc(fl, tl, vx, vy);
                if dvia.lookup(fl, tl, oc, wcc) == Some(vm_idx) {
                    st_omitted += 1;
                    st_omitted_corner += 1;
                    continue;
                }
            }
            st_def_mis += 1;
            ep_excs.push((ea, fl, tl, vx, vy, vm_idx));
            continue;
        }

        if let Some(ea) = ep_a {
            if hv_mask.contains(tl) {
                let (bh, bv, _) = scan_layer_hv_idx(tl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                if bh || bv {
                    if dvia.cand_by_pair.get(&(fl, tl)).map_or(false, |s| s.contains(&vm_idx)) {
                        let oc = if dvia.has_oriented {
                            let (ah, av, _) = scan_layer_hv_idx(fl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                            orient_code(ah, av, bh, bv)
                        } else {
                            0
                        };
                        let wcc = compute_wcc(fl, tl, vx, vy);
                        if dvia.lookup(fl, tl, oc, wcc) == Some(vm_idx) {
                            st_omitted += 1;
                            st_omitted_t_junc += 1;
                            continue;
                        }
                    }
                    st_def_mis += 1;
                    ep_excs.push((ea, fl, tl, vx, vy, vm_idx));
                    continue;
                }
            }
            st_ep_miss += 1;
            st_one_ep += 1;
            ep_excs.push((ea, fl, tl, vx, vy, vm_idx));
            continue;
        }

        if let Some(eb) = ep_b {
            if hv_mask.contains(fl) {
                let (ah, av, _) = scan_layer_hv_idx(fl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                if ah || av {
                    if dvia.cand_by_pair.get(&(fl, tl)).map_or(false, |s| s.contains(&vm_idx)) {
                        let oc = if dvia.has_oriented {
                            let (bh, bv, _) = scan_layer_hv_idx(tl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
                            orient_code(ah, av, bh, bv)
                        } else {
                            0
                        };
                        let wcc = compute_wcc(fl, tl, vx, vy);
                        if dvia.lookup(fl, tl, oc, wcc) == Some(vm_idx) {
                            st_omitted += 1;
                            st_omitted_t_junc += 1;
                            continue;
                        }
                    }
                    st_def_mis += 1;
                    ep_excs.push((eb, fl, tl, vx, vy, vm_idx));
                    continue;
                }
            }
            st_ep_miss += 1;
            st_one_ep += 1;
            ep_excs.push((eb, fl, tl, vx, vy, vm_idx));
            continue;
        }

        // Neither fl nor tl has an endpoint at (vx, vy)
        let (a_on, a_int) = if hv_mask.contains(fl) {
            let (ah, av, ai) = scan_layer_hv_idx(fl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
            (ah || av, ai)
        } else {
            (false, None)
        };
        let (b_on, b_int) = if hv_mask.contains(tl) {
            let (bh, bv, bi) = scan_layer_hv_idx(tl, vx, vy, &h_idx_by_ly, &v_idx_by_lx);
            (bh || bv, bi)
        } else {
            (false, None)
        };
        if a_on && b_on {
            st_t_miss += 1;
        } else if a_on || b_on {
            st_ep_miss += 1;
            st_one_int += 1;
        } else {
            st_ep_miss += 1;
            st_float += 1;
        }

        let ea_map = ep_ref_any.get_or_insert_with(|| build_ep_any(net));
        if let Some(&e_any) = ea_map.get(&(vx, vy)) {
            ep_excs.push((e_any, fl, tl, vx, vy, vm_idx));
            continue;
        }
        let mut int_hit = a_int.or(b_int);
        if int_hit.is_none() && (hc > 0 || vc > 0) {
            if h_idx_by_y.is_none() {
                let (hy, vxm) = build_any_int(net);
                h_idx_by_y = Some(hy);
                v_idx_by_x = Some(vxm);
            }
            int_hit = lookup_any_int(vx, vy, h_idx_by_y.as_ref().unwrap(), v_idx_by_x.as_ref().unwrap());
        }
        if let Some((si, off)) = int_hit {
            int_excs.push((si, off, fl, tl, vx, vy, vm_idx));
        } else {
            coord_excs.push((vx, vy, fl, tl, vm_idx));
        }
    }

    stats.total += n_vias as u64;
    stats.omitted += st_omitted;
    stats.omitted_corner += st_omitted_corner;
    stats.omitted_t_junction += st_omitted_t_junc;
    stats.exceptions += (n_vias as u64) - st_omitted;
    stats.not_adjacent += st_not_adj;
    stats.default_mismatch += st_def_mis;
    stats.endpoint_miss += st_ep_miss;
    stats.t_junction_miss += st_t_miss;
    stats.one_side_endpoint += st_one_ep;
    stats.one_side_interior += st_one_int;
    stats.floating += st_float;
    stats.encoded_endpoint_ref += ep_excs.len() as u64;
    stats.encoded_seg_interior += int_excs.len() as u64;
    stats.encoded_coord += coord_excs.len() as u64;
    if !coord_excs.is_empty() {
        let mut seen_pts: FxHashSet<(i64, i64)> = FxHashSet::default();
        for &(vx, vy, _, _, _) in &coord_excs {
            if seen_pts.insert((vx, vy)) {
                stats.coord_with_segs += 1;
            } else {
                stats.coord_stacked_dup += 1;
            }
        }
    }

    ClassifiedVias {
        ep_excs,
        int_excs,
        coord_excs,
        n_vias,
    }
}

#[inline]
fn should_cut_cdc(
    name_b: &[u8],
    est_bytes: usize,
    cur_bytes: usize,
    min_raw: usize,
    avg_raw: usize,
    max_raw: usize,
) -> bool {
    if cur_bytes < min_raw {
        return false;
    }
    if cur_bytes >= max_raw {
        return true;
    }
    let bl = if est_bytes == 0 {
        0usize
    } else {
        (usize::BITS - est_bytes.leading_zeros()) as usize
    };
    let shift = bl.saturating_sub(1).clamp(6, 16);
    let bucket = 1u128 << shift;
    let span = avg_raw.saturating_sub(min_raw).max(1) as u128;
    let rate_denom = if cur_bytes < avg_raw { 4 * span } else { span };
    let threshold = ((bucket * (u64::MAX as u128)) / rate_denom).min(u64::MAX as u128) as u64;
    let h = u64::from_le_bytes(blake2b_var::<8>(name_b));
    h < threshold
}

fn split_meta_cdc(
    items: &[(Vec<u8>, usize, usize, usize)],
    min_raw: usize,
    avg_raw: usize,
    max_raw: usize,
) -> Vec<Vec<(usize, usize)>> {
    let mut chunks = Vec::new();
    let mut cur = Vec::new();
    let mut cur_bytes = 0usize;
    for (name_b, est, wid, lidx) in items {
        if !cur.is_empty() && cur_bytes + *est > max_raw {
            chunks.push(std::mem::take(&mut cur));
            cur_bytes = 0;
        }
        cur.push((*wid, *lidx));
        cur_bytes += *est;
        if should_cut_cdc(name_b, *est, cur_bytes, min_raw, avg_raw, max_raw) {
            chunks.push(std::mem::take(&mut cur));
            cur_bytes = 0;
        }
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    chunks
}

fn compute_chunk_tile_masks(
    nets: &[UnpackedNet<'_>],
    die_bbox_um: (f64, f64, f64, f64),
    scale_to_um: f64,
) -> (u64, [u64; 4]) {
    let (dx0, dy0, dx1, dy1) = die_bbox_um;
    let dw = dx1 - dx0;
    let dh = dy1 - dy0;
    if dw <= 0.0 || dh <= 0.0 {
        return (u64::MAX, [u64::MAX; 4]);
    }
    let sx16 = scale_to_um * (16.0 / dw);
    let sy16 = scale_to_um * (16.0 / dh);
    let ox16 = dx0 * (16.0 / dw);
    let oy16 = dy0 * (16.0 / dh);
    // 256-bit mask stored as 16 rows of u16 (row ty is bits [ty*16 .. ty*16+16])
    let mut rows16 = [0u16; 16];

    for net in nets {
        for s in &net.h_segs {
            let ty = (((s.y as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            let tx0 = (((s.x0 as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let tx1 = ((((s.x0 + s.len) as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let cnt = tx1 - tx0 + 1;
            let rbits = if cnt >= 16 { 0xFFFFu16 } else { (((1u32 << cnt) - 1) << tx0) as u16 };
            rows16[ty] |= rbits;
        }
        for s in &net.v_segs {
            let tx = (((s.x as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let ty0 = (((s.y0 as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            let ty1 = ((((s.y0 + s.len) as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            let col_bit = 1u16 << tx;
            for r in &mut rows16[ty0..=ty1] {
                *r |= col_bit;
            }
        }
        for s in &net.d_segs {
            let lx = s.x0.min(s.x1);
            let hx = s.x0.max(s.x1);
            let ly = s.y0.min(s.y1);
            let hy = s.y0.max(s.y1);
            let tx0 = (((lx as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let tx1 = (((hx as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let ty0 = (((ly as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            let ty1 = (((hy as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            let cnt = tx1 - tx0 + 1;
            let rbits = if cnt >= 16 { 0xFFFFu16 } else { (((1u32 << cnt) - 1) << tx0) as u16 };
            for r in &mut rows16[ty0..=ty1] {
                *r |= rbits;
            }
        }
        for &(_, _, vx, vy, _) in &net.vias {
            let tx = (((vx as f64) * sx16 - ox16) as i32).clamp(0, 15) as u32;
            let ty = (((vy as f64) * sy16 - oy16) as i32).clamp(0, 15) as usize;
            rows16[ty] |= 1u16 << tx;
        }
    }

    let mut mask16_limbs = [0u64; 4];
    for i in 0..4 {
        mask16_limbs[i] = (rows16[i * 4] as u64)
            | ((rows16[i * 4 + 1] as u64) << 16)
            | ((rows16[i * 4 + 2] as u64) << 32)
            | ((rows16[i * 4 + 3] as u64) << 48);
    }

    let mut mask8 = 0u64;
    for ty8 in 0..8 {
        let pair_row = rows16[ty8 * 2] | rows16[ty8 * 2 + 1];
        if pair_row != 0 {
            let mut row8 = 0u64;
            for tx8 in 0..8 {
                if (pair_row & (3u16 << (tx8 * 2))) != 0 {
                    row8 |= 1u64 << tx8;
                }
            }
            mask8 |= row8 << (ty8 * 8);
        }
    }

    (mask8, mask16_limbs)
}

fn format_u256_hex(limbs: [u64; 4]) -> Option<String> {
    if limbs == [0, 0, 0, 0] {
        return None;
    }
    Some(format!(
        "{:016x}{:016x}{:016x}{:016x}",
        limbs[3], limbs[2], limbs[1], limbs[0]
    ))
}

fn build_chunk_blooms(nets: &[UnpackedNet<'_>]) -> (String, String) {
    let mut nbits = [0u8; BLOOM_NET_BYTES];
    let mut pbits = [0u8; BLOOM_PFX_BYTES];
    let mut seen_pfx: FxHashSet<&[u8]> = FxHashSet::default();
    for nr in nets {
        let h = blake2b_var::<4>(nr.name);
        let i1 = ((h[0] as usize) | ((h[1] as usize) << 8)) & (BLOOM_NET_BITS - 1);
        let i2 = ((h[2] as usize) | ((h[3] as usize) << 8)) & (BLOOM_NET_BITS - 1);
        nbits[i1 >> 3] |= 1u8 << (i1 & 7);
        nbits[i2 >> 3] |= 1u8 << (i2 & 7);

        // Extract up to 3 leading '/'-terminated prefixes
        let nb = nr.name;
        if let Some(p1) = memchr::memchr(b'/', nb) {
            if p1 > 0 {
                let s1 = &nb[..=p1];
                if seen_pfx.insert(s1) {
                    let ph = blake2b_var::<6>(s1);
                    let j1 = ((ph[0] as usize) | ((ph[1] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                    let j2 = ((ph[2] as usize) | ((ph[3] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                    let j3 = ((ph[4] as usize) | ((ph[5] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                    pbits[j1 >> 3] |= 1u8 << (j1 & 7);
                    pbits[j2 >> 3] |= 1u8 << (j2 & 7);
                    pbits[j3 >> 3] |= 1u8 << (j3 & 7);
                }
                if let Some(rel2) = memchr::memchr(b'/', &nb[p1 + 1..]) {
                    let p2 = p1 + 1 + rel2;
                    let s2 = &nb[..=p2];
                    if seen_pfx.insert(s2) {
                        let ph = blake2b_var::<6>(s2);
                        let j1 = ((ph[0] as usize) | ((ph[1] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                        let j2 = ((ph[2] as usize) | ((ph[3] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                        let j3 = ((ph[4] as usize) | ((ph[5] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                        pbits[j1 >> 3] |= 1u8 << (j1 & 7);
                        pbits[j2 >> 3] |= 1u8 << (j2 & 7);
                        pbits[j3 >> 3] |= 1u8 << (j3 & 7);
                    }
                    if let Some(rel3) = memchr::memchr(b'/', &nb[p2 + 1..]) {
                        let p3 = p2 + 1 + rel3;
                        let s3 = &nb[..=p3];
                        if seen_pfx.insert(s3) {
                            let ph = blake2b_var::<6>(s3);
                            let j1 = ((ph[0] as usize) | ((ph[1] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                            let j2 = ((ph[2] as usize) | ((ph[3] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                            let j3 = ((ph[4] as usize) | ((ph[5] as usize) << 8)) & (BLOOM_PFX_BITS - 1);
                            pbits[j1 >> 3] |= 1u8 << (j1 & 7);
                            pbits[j2 >> 3] |= 1u8 << (j2 & 7);
                            pbits[j3 >> 3] |= 1u8 << (j3 & 7);
                        }
                    }
                }
            }
        }
    }
    (B64.encode(nbits), B64.encode(pbits))
}

struct EncodedChunkOut {
    chunk_no: usize,
    sha256: String,
    framed_bytes: Vec<u8>,
    raw_byte_length: usize,
    net_count: usize,
    seg_count: usize,
    via_exception_count: usize,
    via_total: usize,
    first_net: String,
    last_net: String,
    bbox_um: (f64, f64, f64, f64),
    layer_mask: u128,
    tile_mask: u64,
    tile_mask_16_hex: Option<String>,
    spatial_bucket: Option<u16>,
    net_bloom_b64: Option<String>,
    prefix_bloom_b64: Option<String>,
    stats: ViaFilterStats,
}

#[allow(clippy::too_many_arguments)]
fn encode_one_chunk(
    cno: usize,
    sbucket: Option<u16>,
    net_refs: &[(usize, usize)],
    shards: &[ParsedShard],
    remaps: &[ShardRemap],
    dvia: &DefaultViaLookup,
    metal_layers: &[String],
    ndr_name_by_id: &FxHashMap<u32, String>,
    via_masters: &[String],
    taper_widths_um: &[f64],
    default_widths: &[f64],
    ndr_rank_by_id: &FxHashMap<u32, Vec<u8>>,
    taper_widths_f32: &[f64],
    scale_to_um: f64,
    die_bbox_um: (f64, f64, f64, f64),
    codec: &str,
    is_spatial: bool,
) -> Result<EncodedChunkOut, String> {
    let net_count = net_refs.len();
    let mut nets: Vec<UnpackedNet<'_>> = Vec::with_capacity(net_count);
    for &(wid, lidx) in net_refs {
        nets.push(unpack_net(&shards[wid], lidx, &remaps[wid]));
    }

    let mut used_layers_g: FxHashSet<u32> = FxHashSet::default();
    let mut used_ndr_names: FxHashSet<&str> = FxHashSet::default();
    let mut used_global_via_specs: FxHashSet<(u32, u32, u32)> = FxHashSet::default();
    let mut used_taper_bits: FxHashSet<u64> = FxHashSet::default();

    let mut classified_per_net: Vec<ClassifiedVias> = Vec::with_capacity(net_count);
    let mut stats = ViaFilterStats::default();
    let mut total_vias: usize = 0;
    let mut chunk_gcd: u64 = 0;
    let n_taper_um = taper_widths_um.len();

    for net in &nets {
        if net.ndr_id > 0 {
            if let Some(nm) = ndr_name_by_id.get(&net.ndr_id) {
                used_ndr_names.insert(nm.as_str());
            }
        }
        for s in &net.h_segs {
            used_layers_g.insert(s.lidx);
            if chunk_gcd != 1 {
                chunk_gcd = gcd_u64(chunk_gcd, s.y.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.x0.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.len.unsigned_abs());
            }
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                used_taper_bits.insert(round5(taper_widths_um[s.taper as usize]).to_bits());
            }
        }
        for s in &net.v_segs {
            used_layers_g.insert(s.lidx);
            if chunk_gcd != 1 {
                chunk_gcd = gcd_u64(chunk_gcd, s.x.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.y0.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.len.unsigned_abs());
            }
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                used_taper_bits.insert(round5(taper_widths_um[s.taper as usize]).to_bits());
            }
        }
        for s in &net.d_segs {
            used_layers_g.insert(s.lidx);
            if chunk_gcd != 1 {
                chunk_gcd = gcd_u64(chunk_gcd, s.x0.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.y0.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.x1.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, s.y1.unsigned_abs());
            }
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                used_taper_bits.insert(round5(taper_widths_um[s.taper as usize]).to_bits());
            }
        }
        let cv = classify_net_vias(net, dvia, default_widths, ndr_rank_by_id, taper_widths_f32, &mut stats);
        total_vias += cv.n_vias;
        for &(_, fl, tl, _, _, vm) in &cv.ep_excs {
            used_global_via_specs.insert((fl, tl, vm));
        }
        for &(_, _, fl, tl, vx, vy, vm) in &cv.int_excs {
            used_global_via_specs.insert((fl, tl, vm));
            if chunk_gcd != 1 {
                chunk_gcd = gcd_u64(chunk_gcd, vx.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, vy.unsigned_abs());
            }
        }
        for &(vx, vy, fl, tl, vm) in &cv.coord_excs {
            used_global_via_specs.insert((fl, tl, vm));
            if chunk_gcd != 1 {
                chunk_gcd = gcd_u64(chunk_gcd, vx.unsigned_abs());
                chunk_gcd = gcd_u64(chunk_gcd, vy.unsigned_abs());
            }
        }
        classified_per_net.push(cv);
    }

    if chunk_gcd == 0 || chunk_gcd > u32::MAX as u64 {
        chunk_gcd = 1;
    }
    let cg = chunk_gcd as i64;

    let mut used_via_names: FxHashSet<String> = FxHashSet::default();
    let mut via_layer_mask: u128 = 0;
    for &(fl, tl, vm) in &used_global_via_specs {
        used_layers_g.insert(fl);
        used_layers_g.insert(tl);
        if fl < 128 {
            via_layer_mask |= 1u128 << fl;
        }
        if tl < 128 {
            via_layer_mask |= 1u128 << tl;
        }
        let vn = via_masters
            .get(vm as usize)
            .cloned()
            .unwrap_or_else(|| format!("VIA_{fl}_{tl}"));
        used_via_names.insert(vn);
    }

    let mut local_layer_names: Vec<String> = used_layers_g
        .iter()
        .map(|&g| {
            metal_layers
                .get(g as usize)
                .cloned()
                .unwrap_or_else(|| format!("M{}", g + 1))
        })
        .collect();
    local_layer_names.sort();
    if local_layer_names.len() > 256 {
        return Err(format!(
            "net_route_chunk exceeds 256 local metal layers ({})",
            local_layer_names.len()
        ));
    }
    let local_layer_id_by_name: FxHashMap<&str, u8> = local_layer_names
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i as u8))
        .collect();
    let g_to_local_layer: FxHashMap<u32, u8> = used_layers_g
        .iter()
        .map(|&g| {
            let nm = metal_layers
                .get(g as usize)
                .cloned()
                .unwrap_or_else(|| format!("M{}", g + 1));
            (g, local_layer_id_by_name[nm.as_str()])
        })
        .collect();

    let mut local_ndr_names: Vec<String> = used_ndr_names.into_iter().map(|s| s.to_string()).collect();
    local_ndr_names.sort();
    if local_ndr_names.len() > 255 {
        return Err(format!(
            "net_route_chunk exceeds 255 local NDR rules ({})",
            local_ndr_names.len()
        ));
    }
    let local_ndr_id_by_name: FxHashMap<&str, u8> = local_ndr_names
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), (i + 1) as u8))
        .collect();

    let mut local_via_names: Vec<String> = used_via_names.into_iter().collect();
    local_via_names.sort();
    let local_via_id_by_name: FxHashMap<&str, u32> = local_via_names
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i as u32))
        .collect();

    let mut local_taper_vals: Vec<f64> = used_taper_bits.into_iter().map(f64::from_bits).collect();
    local_taper_vals.sort_by(|a, b| a.total_cmp(b));
    let local_taper_id_by_bits: FxHashMap<u64, u32> = local_taper_vals
        .iter()
        .enumerate()
        .map(|(i, &v)| (v.to_bits(), i as u32))
        .collect();

    let mut g_spec_to_loc: Vec<((u32, u32, u32), (u8, u8, u32))> =
        Vec::with_capacity(used_global_via_specs.len());
    let mut local_via_specs: Vec<(u8, u8, u32)> = Vec::with_capacity(used_global_via_specs.len());
    for g_spec in used_global_via_specs {
        let (fl, tl, vm) = g_spec;
        let vn = via_masters
            .get(vm as usize)
            .cloned()
            .unwrap_or_else(|| format!("VIA_{fl}_{tl}"));
        let loc_t = (g_to_local_layer[&fl], g_to_local_layer[&tl], local_via_id_by_name[vn.as_str()]);
        local_via_specs.push(loc_t);
        g_spec_to_loc.push((g_spec, loc_t));
    }
    local_via_specs.sort_unstable();
    local_via_specs.dedup();
    let local_via_spec_id: FxHashMap<(u8, u8, u32), u32> = local_via_specs
        .iter()
        .enumerate()
        .map(|(i, &sp)| (sp, i as u32))
        .collect();
    let global_via_to_spec_id: FxHashMap<(u32, u32, u32), u32> = g_spec_to_loc
        .into_iter()
        .map(|(gs, lt)| (gs, local_via_spec_id[&lt]))
        .collect();

    // Stream buffers
    let mut prefix_lens: Vec<u64> = Vec::with_capacity(net_count);
    let mut suffix_lens: Vec<u64> = Vec::with_capacity(net_count);
    let mut suffix_blob: Vec<u8> = Vec::with_capacity(net_count * 8);
    let mut prev_name: &[u8] = &[];
    let mut net_anchor_x_deltas: Vec<i64> = Vec::with_capacity(net_count);
    let mut net_anchor_y_deltas: Vec<i64> = Vec::with_capacity(net_count);
    let mut net_bbox_w: Vec<u64> = Vec::with_capacity(net_count);
    let mut net_bbox_h: Vec<u64> = Vec::with_capacity(net_count);
    let mut prev_ax: i64 = 0;
    let mut prev_ay: i64 = 0;

    let mut ndr_net_deltas: Vec<u64> = Vec::new();
    let mut ndr_ids: Vec<u8> = Vec::new();
    let mut prev_ndr_idx: usize = 0;

    let mut h_counts: Vec<u64> = Vec::with_capacity(net_count);
    let mut v_counts: Vec<u64> = Vec::with_capacity(net_count);
    let mut d_counts: Vec<u64> = Vec::with_capacity(net_count);

    let mut h_layers: Vec<u8> = Vec::new();
    let mut h_y_deltas: Vec<i64> = Vec::new();
    let mut h_x0_deltas: Vec<i64> = Vec::new();
    let mut h_lens: Vec<u64> = Vec::new();

    let mut v_layers: Vec<u8> = Vec::new();
    let mut v_x_deltas: Vec<i64> = Vec::new();
    let mut v_y0_deltas: Vec<i64> = Vec::new();
    let mut v_lens: Vec<u64> = Vec::new();

    let mut d_layers: Vec<u8> = Vec::new();
    let mut d_x0_deltas: Vec<i64> = Vec::new();
    let mut d_y0_deltas: Vec<i64> = Vec::new();
    let mut d_dx_vals: Vec<i64> = Vec::new();
    let mut d_dy_vals: Vec<i64> = Vec::new();

    let mut ep_net_deltas: Vec<u64> = Vec::new();
    let mut ep_spec_ids: Vec<u64> = Vec::new();
    let mut ep_refs: Vec<u64> = Vec::new();
    let mut prev_ep_net: usize = 0;

    let mut int_net_deltas: Vec<u64> = Vec::new();
    let mut int_spec_ids: Vec<u64> = Vec::new();
    let mut int_seg_idxs: Vec<u64> = Vec::new();
    let mut int_offsets: Vec<u64> = Vec::new();
    let mut prev_int_net: usize = 0;

    let mut coord_net_deltas: Vec<u64> = Vec::new();
    let mut coord_spec_ids: Vec<u64> = Vec::new();
    let mut coord_dx: Vec<i64> = Vec::new();
    let mut coord_dy: Vec<i64> = Vec::new();
    let mut prev_coord_net: usize = 0;

    let mut taper_records: Vec<(u8, usize, u32)> = Vec::new();

    let mut min_x_q: i64 = i64::MAX;
    let mut min_y_q: i64 = i64::MAX;
    let mut max_x_q: i64 = i64::MIN;
    let mut max_y_q: i64 = i64::MIN;
    let mut layer_mask: u128 = via_layer_mask;

    for (idx, net) in nets.iter().enumerate() {
        let nb = net.name;
        let lim = prev_name.len().min(nb.len());
        let mut p = 0usize;
        while p < lim && prev_name[p] == nb[p] {
            p += 1;
        }
        prefix_lens.push(p as u64);
        let suf = &nb[p..];
        suffix_lens.push(suf.len() as u64);
        suffix_blob.extend_from_slice(suf);
        prev_name = nb;

        if net.ndr_id > 0 {
            if let Some(rname) = ndr_name_by_id.get(&net.ndr_id) {
                let lndr = local_ndr_id_by_name[rname.as_str()];
                ndr_net_deltas.push((idx - prev_ndr_idx) as u64);
                ndr_ids.push(lndr);
                prev_ndr_idx = idx;
            }
        }

        h_counts.push(net.h_segs.len() as u64);
        v_counts.push(net.v_segs.len() as u64);
        d_counts.push(net.d_segs.len() as u64);

        let cv = &classified_per_net[idx];
        let mut n_min_x = i64::MAX;
        let mut n_min_y = i64::MAX;
        let mut n_max_x = i64::MIN;
        let mut n_max_y = i64::MIN;
        for s in &net.h_segs {
            if s.x0 < n_min_x { n_min_x = s.x0; }
            let x1 = s.x0 + s.len;
            if x1 > n_max_x { n_max_x = x1; }
            if s.y < n_min_y { n_min_y = s.y; }
            if s.y > n_max_y { n_max_y = s.y; }
        }
        for s in &net.v_segs {
            if s.x < n_min_x { n_min_x = s.x; }
            if s.x > n_max_x { n_max_x = s.x; }
            if s.y0 < n_min_y { n_min_y = s.y0; }
            let y1 = s.y0 + s.len;
            if y1 > n_max_y { n_max_y = y1; }
        }
        for s in &net.d_segs {
            let lx = s.x0.min(s.x1);
            let hx = s.x0.max(s.x1);
            let ly = s.y0.min(s.y1);
            let hy = s.y0.max(s.y1);
            if lx < n_min_x { n_min_x = lx; }
            if hx > n_max_x { n_max_x = hx; }
            if ly < n_min_y { n_min_y = ly; }
            if hy > n_max_y { n_max_y = hy; }
        }
        for &(vx, vy, _, _, _) in &cv.coord_excs {
            if vx < n_min_x { n_min_x = vx; }
            if vx > n_max_x { n_max_x = vx; }
            if vy < n_min_y { n_min_y = vy; }
            if vy > n_max_y { n_max_y = vy; }
        }

        let (ax_g, ay_g, bw_g, bh_g) = if n_min_x == i64::MAX {
            (prev_ax, prev_ay, 0u64, 0u64)
        } else {
            let ax = n_min_x.div_euclid(cg);
            let ay = n_min_y.div_euclid(cg);
            let bw = (n_max_x.div_euclid(cg) - ax).max(0) as u64;
            let bh = (n_max_y.div_euclid(cg) - ay).max(0) as u64;
            (ax, ay, bw, bh)
        };
        net_anchor_x_deltas.push(ax_g - prev_ax);
        net_anchor_y_deltas.push(ay_g - prev_ay);
        net_bbox_w.push(bw_g);
        net_bbox_h.push(bh_g);
        prev_ax = ax_g;
        prev_ay = ay_g;

        let mut prev_hx = ax_g;
        let mut prev_hy = ay_g;
        for s in &net.h_segs {
            let seg_i = h_layers.len();
            let yg = s.y.div_euclid(cg);
            let x0g = s.x0.div_euclid(cg);
            let lg = s.len.div_euclid(cg) as u64;
            h_layers.push(g_to_local_layer[&s.lidx]);
            h_y_deltas.push(yg - prev_hy);
            h_x0_deltas.push(x0g - prev_hx);
            h_lens.push(lg);
            prev_hy = yg;
            prev_hx = x0g;
            if s.lidx < 128 {
                layer_mask |= 1u128 << s.lidx;
            }
            if s.x0 < min_x_q { min_x_q = s.x0; }
            let x1 = s.x0 + s.len;
            if x1 > max_x_q { max_x_q = x1; }
            if s.y < min_y_q { min_y_q = s.y; }
            if s.y > max_y_q { max_y_q = s.y; }
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                let tb = round5(taper_widths_um[s.taper as usize]).to_bits();
                taper_records.push((0, seg_i, local_taper_id_by_bits[&tb]));
            }
        }

        let mut prev_vx = ax_g;
        let mut prev_vy = ay_g;
        for s in &net.v_segs {
            let seg_i = v_layers.len();
            let xg = s.x.div_euclid(cg);
            let y0g = s.y0.div_euclid(cg);
            let lg = s.len.div_euclid(cg) as u64;
            v_layers.push(g_to_local_layer[&s.lidx]);
            v_x_deltas.push(xg - prev_vx);
            v_y0_deltas.push(y0g - prev_vy);
            v_lens.push(lg);
            prev_vx = xg;
            prev_vy = y0g;
            if s.lidx < 128 {
                layer_mask |= 1u128 << s.lidx;
            }
            if s.x < min_x_q { min_x_q = s.x; }
            if s.x > max_x_q { max_x_q = s.x; }
            if s.y0 < min_y_q { min_y_q = s.y0; }
            let y1 = s.y0 + s.len;
            if y1 > max_y_q { max_y_q = y1; }
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                let tb = round5(taper_widths_um[s.taper as usize]).to_bits();
                taper_records.push((1, seg_i, local_taper_id_by_bits[&tb]));
            }
        }

        let mut prev_dx = ax_g;
        let mut prev_dy = ay_g;
        for s in &net.d_segs {
            let seg_i = d_layers.len();
            let x0g = s.x0.div_euclid(cg);
            let y0g = s.y0.div_euclid(cg);
            let x1g = s.x1.div_euclid(cg);
            let y1g = s.y1.div_euclid(cg);
            d_layers.push(g_to_local_layer[&s.lidx]);
            d_x0_deltas.push(x0g - prev_dx);
            d_y0_deltas.push(y0g - prev_dy);
            d_dx_vals.push(x1g - x0g);
            d_dy_vals.push(y1g - y0g);
            prev_dx = x0g;
            prev_dy = y0g;
            if s.lidx < 128 {
                layer_mask |= 1u128 << s.lidx;
            }
            min_x_q = min_x_q.min(s.x0).min(s.x1);
            max_x_q = max_x_q.max(s.x0).max(s.x1);
            min_y_q = min_y_q.min(s.y0).min(s.y1);
            max_y_q = max_y_q.max(s.y0).max(s.y1);
            if s.taper >= 0 && (s.taper as usize) < n_taper_um {
                let tb = round5(taper_widths_um[s.taper as usize]).to_bits();
                taper_records.push((2, seg_i, local_taper_id_by_bits[&tb]));
            }
        }

        if !cv.ep_excs.is_empty() {
            let mut ep_items: Vec<(usize, u32)> = cv
                .ep_excs
                .iter()
                .map(|&(ep_ref, fl, tl, _, _, vm)| (ep_ref, global_via_to_spec_id[&(fl, tl, vm)]))
                .collect();
            ep_items.sort_unstable();
            let mut prev_ep_ref = 0usize;
            for (ep_ref, sp_id) in ep_items {
                ep_net_deltas.push((idx - prev_ep_net) as u64);
                prev_ep_net = idx;
                ep_spec_ids.push(sp_id as u64);
                ep_refs.push((ep_ref - prev_ep_ref) as u64);
                prev_ep_ref = ep_ref;
            }
        }

        if !cv.int_excs.is_empty() {
            let mut int_items: Vec<(usize, i64, u32)> = cv
                .int_excs
                .iter()
                .map(|&(seg_idx, off_q, fl, tl, _, _, vm)| {
                    (seg_idx, off_q.div_euclid(cg), global_via_to_spec_id[&(fl, tl, vm)])
                })
                .collect();
            int_items.sort_unstable();
            let mut prev_int_seg = 0usize;
            for (seg_idx, off_g, sp_id) in int_items {
                int_net_deltas.push((idx - prev_int_net) as u64);
                prev_int_net = idx;
                int_spec_ids.push(sp_id as u64);
                int_seg_idxs.push((seg_idx - prev_int_seg) as u64);
                prev_int_seg = seg_idx;
                int_offsets.push(off_g as u64);
            }
        }

        if !cv.coord_excs.is_empty() {
            let mut coord_items: Vec<(i64, i64, u32)> = Vec::with_capacity(cv.coord_excs.len());
            for &(vx, vy, fl, tl, vm) in &cv.coord_excs {
                coord_items.push((vx.div_euclid(cg), vy.div_euclid(cg), global_via_to_spec_id[&(fl, tl, vm)]));
                if vx < min_x_q { min_x_q = vx; }
                if vx > max_x_q { max_x_q = vx; }
                if vy < min_y_q { min_y_q = vy; }
                if vy > max_y_q { max_y_q = vy; }
            }
            coord_items.sort_unstable();
            let mut prev_cx = ax_g;
            let mut prev_cy = ay_g;
            for (vxg, vyg, sp_id) in coord_items {
                coord_net_deltas.push((idx - prev_coord_net) as u64);
                prev_coord_net = idx;
                coord_spec_ids.push(sp_id as u64);
                coord_dx.push(vxg - prev_cx);
                coord_dy.push(vyg - prev_cy);
                prev_cx = vxg;
                prev_cy = vyg;
            }
        }
    }

    let h_cnt = h_layers.len();
    let v_cnt = v_layers.len();
    let d_cnt = d_layers.len();
    let ep_via_cnt = ep_spec_ids.len();
    let int_via_cnt = int_spec_ids.len();
    let coord_via_cnt = coord_spec_ids.len();
    let via_exc_cnt = ep_via_cnt + int_via_cnt + coord_via_cnt;
    let ndr_exc_cnt = ndr_ids.len();
    let taper_exc_cnt = taper_records.len();

    let mut raw = Vec::with_capacity(net_count * 32 + (h_cnt + v_cnt) * 8 + 512);
    raw.extend_from_slice(NET_ROUTE_CHUNK_BODY_MAGIC);
    raw.extend_from_slice(&NET_ROUTE_CHUNK_BODY_VERSION.to_le_bytes());
    raw.extend_from_slice(&(net_count as u32).to_le_bytes());
    raw.extend_from_slice(&(h_cnt as u32).to_le_bytes());
    raw.extend_from_slice(&(v_cnt as u32).to_le_bytes());
    raw.extend_from_slice(&(d_cnt as u32).to_le_bytes());
    raw.extend_from_slice(&(via_exc_cnt as u32).to_le_bytes());
    raw.extend_from_slice(&(ndr_exc_cnt as u32).to_le_bytes());
    raw.extend_from_slice(&(taper_exc_cnt as u32).to_le_bytes());

    // Stream 0
    push_uvarint(&mut raw, chunk_gcd);
    encode_str_table(&mut raw, &local_layer_names);
    encode_str_table(&mut raw, &local_ndr_names);
    encode_str_table(&mut raw, &local_via_names);
    push_uvarint(&mut raw, local_taper_vals.len() as u64);
    for &tv in &local_taper_vals {
        raw.extend_from_slice(&(tv as f32).to_le_bytes());
    }
    if via_exc_cnt > 0 {
        push_uvarint(&mut raw, local_via_specs.len() as u64);
        if !local_via_specs.is_empty() {
            for sp in &local_via_specs { raw.push(sp.0); }
            for sp in &local_via_specs { raw.push(sp.1); }
            for sp in &local_via_specs { push_uvarint(&mut raw, sp.2 as u64); }
        }
    }

    // Stream 1
    for &v in &prefix_lens { push_uvarint(&mut raw, v); }
    for &v in &suffix_lens { push_uvarint(&mut raw, v); }
    raw.extend_from_slice(&suffix_blob);
    for &v in &net_anchor_x_deltas { push_svarint(&mut raw, v); }
    for &v in &net_anchor_y_deltas { push_svarint(&mut raw, v); }
    for &v in &net_bbox_w { push_uvarint(&mut raw, v); }
    for &v in &net_bbox_h { push_uvarint(&mut raw, v); }

    // Stream 2
    if ndr_exc_cnt > 0 {
        for &v in &ndr_net_deltas { push_uvarint(&mut raw, v); }
        raw.extend_from_slice(&ndr_ids);
    }

    // Stream 3
    for &v in &h_counts { push_uvarint(&mut raw, v); }
    for &v in &v_counts { push_uvarint(&mut raw, v); }
    if d_cnt > 0 {
        for &v in &d_counts { push_uvarint(&mut raw, v); }
    }

    // Stream 4
    if h_cnt > 0 {
        raw.extend_from_slice(&h_layers);
        for &v in &h_y_deltas { push_svarint(&mut raw, v); }
        for &v in &h_x0_deltas { push_svarint(&mut raw, v); }
        for &v in &h_lens { push_uvarint(&mut raw, v); }
    }

    // Stream 5
    if v_cnt > 0 {
        raw.extend_from_slice(&v_layers);
        for &v in &v_x_deltas { push_svarint(&mut raw, v); }
        for &v in &v_y0_deltas { push_svarint(&mut raw, v); }
        for &v in &v_lens { push_uvarint(&mut raw, v); }
    }

    // Stream 6
    if d_cnt > 0 {
        raw.extend_from_slice(&d_layers);
        for &v in &d_x0_deltas { push_svarint(&mut raw, v); }
        for &v in &d_y0_deltas { push_svarint(&mut raw, v); }
        for &v in &d_dx_vals { push_svarint(&mut raw, v); }
        for &v in &d_dy_vals { push_svarint(&mut raw, v); }
    }

    // Stream 7
    if via_exc_cnt > 0 {
        push_uvarint(&mut raw, ep_via_cnt as u64);
        push_uvarint(&mut raw, int_via_cnt as u64);
        push_uvarint(&mut raw, coord_via_cnt as u64);
        if ep_via_cnt > 0 {
            for &v in &ep_net_deltas { push_uvarint(&mut raw, v); }
            for &v in &ep_spec_ids { push_uvarint(&mut raw, v); }
            for &v in &ep_refs { push_uvarint(&mut raw, v); }
        }
        if int_via_cnt > 0 {
            for &v in &int_net_deltas { push_uvarint(&mut raw, v); }
            for &v in &int_spec_ids { push_uvarint(&mut raw, v); }
            for &v in &int_seg_idxs { push_uvarint(&mut raw, v); }
            for &v in &int_offsets { push_uvarint(&mut raw, v); }
        }
        if coord_via_cnt > 0 {
            for &v in &coord_net_deltas { push_uvarint(&mut raw, v); }
            for &v in &coord_spec_ids { push_uvarint(&mut raw, v); }
            for &v in &coord_dx { push_svarint(&mut raw, v); }
            for &v in &coord_dy { push_svarint(&mut raw, v); }
        }
    }

    // Stream 8
    if taper_exc_cnt > 0 {
        taper_records.sort_unstable();
        for &(k, _, _) in &taper_records { raw.push(k); }
        let mut prev_k: i32 = -1;
        let mut prev_si: usize = 0;
        for &(k, si, _) in &taper_records {
            if (k as i32) != prev_k {
                prev_k = k as i32;
                prev_si = 0;
            }
            push_uvarint(&mut raw, (si - prev_si) as u64);
            prev_si = si;
        }
        for &(_, _, wi) in &taper_records {
            push_uvarint(&mut raw, wi as u64);
        }
    }

    let raw_byte_length = raw.len();
    let (tile_mask, tile_mask_16) = compute_chunk_tile_masks(&nets, die_bbox_um, scale_to_um);
    let (net_bloom_b64, prefix_bloom_b64) = if is_spatial {
        let (nb, pb) = build_chunk_blooms(&nets);
        (Some(nb), Some(pb))
    } else {
        (None, None)
    };

    let bbox_um = if min_x_q > max_x_q {
        (0.0, 0.0, 0.0, 0.0)
    } else {
        let r4 = |v: f64| (v * 10_000.0).round() / 10_000.0;
        (
            r4((min_x_q as f64) * scale_to_um),
            r4((min_y_q as f64) * scale_to_um),
            r4((max_x_q as f64) * scale_to_um),
            r4((max_y_q as f64) * scale_to_um),
        )
    };

    let first_net = String::from_utf8_lossy(nets[0].name).into_owned();
    let last_net = String::from_utf8_lossy(nets[net_count - 1].name).into_owned();

    // Compress & frame (`raw`, `zlib`, or pure-Rust `lzma` / XZ)
    let (framed_bytes, sha256_hex) = if codec == "zlib" || codec == "raw" || codec == "lzma" {
        let (codec_code, body) = if codec == "zlib" {
            (1u8, zlib_compress(&raw, 6)?)
        } else if codec == "lzma" {
            let bl = if raw.len() <= 1 {
                16u32
            } else {
                (usize::BITS - (raw.len() - 1).leading_zeros()).max(16)
            };
            let dict_size = ((1u64 << bl.min(20)) as u32).clamp(65_536, 1 << 20);
            (2u8, xz_compress(&raw, 6, dict_size)?)
        } else {
            (0u8, raw)
        };
        let mut framed = Vec::with_capacity(16 + body.len());
        framed.extend_from_slice(NET_ROUTE_PACK_MAGIC);
        framed.push(NET_ROUTE_PACK_FORMAT_VERSION);
        framed.push(NET_ROUTE_ARTIFACT_TYPE_CHUNK);
        framed.push(codec_code);
        framed.push(0u8);
        framed.extend_from_slice(&(body.len() as u32).to_le_bytes());
        framed.extend_from_slice(&body);
        let dig = Sha256::digest(&framed);
        let hex: String = dig.iter().map(|b| format!("{b:02x}")).collect();
        (framed, hex)
    } else {
        (raw, String::new())
    };

    Ok(EncodedChunkOut {
        chunk_no: cno,
        sha256: sha256_hex,
        framed_bytes,
        raw_byte_length,
        net_count,
        seg_count: h_cnt + v_cnt + d_cnt,
        via_exception_count: via_exc_cnt,
        via_total: total_vias,
        first_net,
        last_net,
        bbox_um,
        layer_mask,
        tile_mask,
        tile_mask_16_hex: format_u256_hex(tile_mask_16),
        spatial_bucket: sbucket,
        net_bloom_b64,
        prefix_bloom_b64,
        stats,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn calibrate_vias_impl<'py>(
    store: &mut RsNetRouteStore,
    py: Python<'py>,
    remaps: Vec<(
        Vec<u32>,
        bool,
        Vec<u32>,
        Vec<i32>,
        bool,
        bool,
        HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
    )>,
    enable_width_classes: bool,
    default_widths: Vec<f64>,
    ndr_rank_by_id: HashMap<u32, Vec<u8>>,
    taper_widths_um: Vec<f64>,
    num_threads: usize,
    overlay_plan: Option<&crate::net_overlay::RsOverlayDiffPlan>,
) -> PyResult<(
    HashMap<(u32, u32), HashMap<u32, u64>>,
    HashMap<(u32, u32, String, String), HashMap<u32, u64>>,
)> {
    let parsed_remaps = parse_remaps(remaps);
    let taper_widths_f32: Vec<f64> = taper_widths_um.iter().map(|&w| f32_round5(w)).collect();
    let mut ndr_fx: FxHashMap<u32, Vec<u8>> = FxHashMap::default();
    for (k, v) in ndr_rank_by_id {
        ndr_fx.insert(k, v);
    }

    let shards = &store.shards;
    let selected_by_shard: Option<Vec<Vec<usize>>> = overlay_plan.map(|pl| {
        let mut by_s = vec![Vec::new(); shards.len()];
        for &(wid, lidx) in &pl.changed_refs {
            if wid < by_s.len() {
                by_s[wid].push(lidx);
            }
        }
        by_s
    });
        let res = py.allow_threads(|| -> Result<_, String> {
            let pool = build_pool(num_threads)?;
            let per_shard: Vec<(
                FxHashMap<(u32, u32), FxHashMap<u32, u64>>,
                FxHashMap<(u32, u32, u8, i16), FxHashMap<u32, u64>>,
                Vec<u32>,
            )> = pool.install(|| {
                shards
                    .par_iter()
                    .enumerate()
                    .map(|(wid, sh)| {
                        let remap = &parsed_remaps[wid];
                        let n_sh = sh.ndr_ids.len();
                        let mut any_pair: FxHashMap<(u32, u32), FxHashMap<u32, u64>> = FxHashMap::default();
                        // wclass_key: -1 = "", else r_fl * 5 + r_tl
                        let mut junc: FxHashMap<(u32, u32, u8, i16), FxHashMap<u32, u64>> = FxHashMap::default();
                        let sel_opt = selected_by_shard.as_ref().map(|v| v[wid].as_slice());
                        let mut vcounts: Vec<u32> = if sel_opt.is_none() {
                            Vec::with_capacity(n_sh)
                        } else {
                            Vec::new()
                        };
                        let n_tw = taper_widths_f32.len();
                        let has_taper_tbl = enable_width_classes && n_tw > 0;

                        let idx_count = sel_opt.map_or(n_sh, |s| s.len());
                        for pos_i in 0..idx_count {
                            let idx = sel_opt.map_or(pos_i, |s| s[pos_i]);
                            let net = unpack_net(sh, idx, remap);
                            if sel_opt.is_none() {
                                vcounts.push(net.vias.len() as u32);
                            }
                            if net.vias.is_empty() {
                                continue;
                            }
                            let mut adj_vias = Vec::new();
                            let mut via_mask_lo: u128 = 0;
                            let mut via_mask_hi = false;
                            for &v in &net.vias {
                                let (fl, tl, _, _, vm) = v;
                                if tl == fl + 1 {
                                    adj_vias.push(v);
                                    if fl < 128 { via_mask_lo |= 1u128 << fl; } else { via_mask_hi = true; }
                                    if tl < 128 { via_mask_lo |= 1u128 << tl; } else { via_mask_hi = true; }
                                    *any_pair.entry((fl, tl)).or_default().entry(vm).or_insert(0) += 1;
                                }
                            }
                            if adj_vias.is_empty()
                                || (net.h_segs.is_empty() && net.v_segs.is_empty() && net.d_segs.is_empty())
                            {
                                continue;
                            }
                            let has_via_layer = |lidx: u32| -> bool {
                                if lidx < 128 {
                                    (via_mask_lo & (1u128 << lidx)) != 0
                                } else {
                                    via_mask_hi
                                }
                            };

                            let mut ep_by_layer: FxHashMap<u32, FxHashSet<(i64, i64)>> = FxHashMap::default();
                            let mut h_by_ly: FxHashMap<(u32, i64), Vec<(i64, i64, i32)>> = FxHashMap::default();
                            let mut v_by_lx: FxHashMap<(u32, i64), Vec<(i64, i64, i32)>> = FxHashMap::default();
                            let mut d_tw_by_lpt: Option<FxHashMap<(u32, i64, i64), usize>> = None;
                            let mut net_has_taper = false;
                            let ndr_ranks = if enable_width_classes && net.ndr_id > 0 {
                                ndr_fx.get(&net.ndr_id).map(|v| v.as_slice())
                            } else {
                                None
                            };

                            for s in &net.h_segs {
                                if !has_via_layer(s.lidx) {
                                    continue;
                                }
                                if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
                                    net_has_taper = true;
                                }
                                let x1 = s.x0 + s.len;
                                let pts = ep_by_layer.entry(s.lidx).or_default();
                                pts.insert((s.x0, s.y));
                                pts.insert((x1, s.y));
                                h_by_ly.entry((s.lidx, s.y)).or_default().push((s.x0, x1, s.taper));
                            }
                            for s in &net.v_segs {
                                if !has_via_layer(s.lidx) {
                                    continue;
                                }
                                if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
                                    net_has_taper = true;
                                }
                                let y1 = s.y0 + s.len;
                                let pts = ep_by_layer.entry(s.lidx).or_default();
                                pts.insert((s.x, s.y0));
                                pts.insert((s.x, y1));
                                v_by_lx.entry((s.lidx, s.x)).or_default().push((s.y0, y1, s.taper));
                            }
                            for s in &net.d_segs {
                                if !has_via_layer(s.lidx) {
                                    continue;
                                }
                                let pts = ep_by_layer.entry(s.lidx).or_default();
                                pts.insert((s.x0, s.y0));
                                pts.insert((s.x1, s.y1));
                                if has_taper_tbl && s.taper >= 0 && (s.taper as usize) < n_tw {
                                    net_has_taper = true;
                                    let dw = default_widths.get(s.lidx as usize).copied().unwrap_or(0.0);
                                    let r = width_ratio_to_rank(taper_widths_f32[s.taper as usize], dw);
                                    let dm = d_tw_by_lpt.get_or_insert_with(FxHashMap::default);
                                    let e0 = dm.entry((s.lidx, s.x0, s.y0)).or_insert(0);
                                    if r > *e0 { *e0 = r; }
                                    let e1 = dm.entry((s.lidx, s.x1, s.y1)).or_insert(0);
                                    if r > *e1 { *e1 = r; }
                                }
                            }

                            for &(fl, tl, vx, vy, vm) in &adj_vias {
                                let (Some(pts_a), Some(pts_b)) = (ep_by_layer.get(&fl), ep_by_layer.get(&tl)) else {
                                    continue;
                                };
                                let a_ep = pts_a.contains(&(vx, vy));
                                let b_ep = pts_b.contains(&(vx, vy));
                                if !a_ep && !b_ep {
                                    continue;
                                }
                                let mut fl_h = false;
                                let mut fl_v = false;
                                if let Some(hs) = h_by_ly.get(&(fl, vy)) {
                                    for &(s0, s1, _) in hs {
                                        if s0 <= vx && vx <= s1 { fl_h = true; break; }
                                    }
                                }
                                if let Some(vs) = v_by_lx.get(&(fl, vx)) {
                                    for &(s0, s1, _) in vs {
                                        if s0 <= vy && vy <= s1 { fl_v = true; break; }
                                    }
                                }
                                if !a_ep && !fl_h && !fl_v {
                                    continue;
                                }
                                let mut tl_h = false;
                                let mut tl_v = false;
                                if let Some(hs) = h_by_ly.get(&(tl, vy)) {
                                    for &(s0, s1, _) in hs {
                                        if s0 <= vx && vx <= s1 { tl_h = true; break; }
                                    }
                                }
                                if let Some(vs) = v_by_lx.get(&(tl, vx)) {
                                    for &(s0, s1, _) in vs {
                                        if s0 <= vy && vy <= s1 { tl_v = true; break; }
                                    }
                                }
                                if !b_ep && !tl_h && !tl_v {
                                    continue;
                                }

                                let oc = orient_code(fl_h, fl_v, tl_h, tl_v);
                                let wc_key: i16 = if !enable_width_classes {
                                    -1
                                } else if !net_has_taper {
                                    match ndr_ranks {
                                        None => 0,
                                        Some(nr) => {
                                            let r0 = nr.get(fl as usize).copied().unwrap_or(0) as i16;
                                            let r1 = nr.get(tl as usize).copied().unwrap_or(0) as i16;
                                            r0 * 5 + r1
                                        }
                                    }
                                } else {
                                    let base_fl = ndr_ranks.and_then(|r| r.get(fl as usize).copied()).unwrap_or(0) as i32;
                                    let base_tl = ndr_ranks.and_then(|r| r.get(tl as usize).copied()).unwrap_or(0) as i32;
                                    let get_tr = |layer: u32, tw: i32| -> i32 {
                                        let dw = default_widths.get(layer as usize).copied().unwrap_or(0.0);
                                        width_ratio_to_rank(taper_widths_f32[tw as usize], dw) as i32
                                    };
                                    let mut r_fl = -1i32;
                                    if let Some(hs) = h_by_ly.get(&(fl, vy)) {
                                        for &(s0, s1, tw) in hs {
                                            if s0 <= vx && vx <= s1 {
                                                let rr = if tw >= 0 && (tw as usize) < n_tw { get_tr(fl, tw) } else { base_fl };
                                                if rr > r_fl { r_fl = rr; }
                                            }
                                        }
                                    }
                                    if let Some(vs) = v_by_lx.get(&(fl, vx)) {
                                        for &(s0, s1, tw) in vs {
                                            if s0 <= vy && vy <= s1 {
                                                let rr = if tw >= 0 && (tw as usize) < n_tw { get_tr(fl, tw) } else { base_fl };
                                                if rr > r_fl { r_fl = rr; }
                                            }
                                        }
                                    }
                                    if let Some(dm) = d_tw_by_lpt.as_ref() {
                                        if let Some(&dr) = dm.get(&(fl, vx, vy)) {
                                            if (dr as i32) > r_fl { r_fl = dr as i32; }
                                        }
                                    }
                                    if r_fl < 0 { r_fl = base_fl; }

                                    let mut r_tl = -1i32;
                                    if let Some(hs) = h_by_ly.get(&(tl, vy)) {
                                        for &(s0, s1, tw) in hs {
                                            if s0 <= vx && vx <= s1 {
                                                let rr = if tw >= 0 && (tw as usize) < n_tw { get_tr(tl, tw) } else { base_tl };
                                                if rr > r_tl { r_tl = rr; }
                                            }
                                        }
                                    }
                                    if let Some(vs) = v_by_lx.get(&(tl, vx)) {
                                        for &(s0, s1, tw) in vs {
                                            if s0 <= vy && vy <= s1 {
                                                let rr = if tw >= 0 && (tw as usize) < n_tw { get_tr(tl, tw) } else { base_tl };
                                                if rr > r_tl { r_tl = rr; }
                                            }
                                        }
                                    }
                                    if let Some(dm) = d_tw_by_lpt.as_ref() {
                                        if let Some(&dr) = dm.get(&(tl, vx, vy)) {
                                            if (dr as i32) > r_tl { r_tl = dr as i32; }
                                        }
                                    }
                                    if r_tl < 0 { r_tl = base_tl; }
                                    (r_fl * 5 + r_tl) as i16
                                };

                                *junc.entry((fl, tl, oc, wc_key)).or_default().entry(vm).or_insert(0) += 1;
                            }
                        }

                        (any_pair, junc, vcounts)
                    })
                    .collect()
            });

            let mut any_all: HashMap<(u32, u32), HashMap<u32, u64>> = HashMap::new();
            let mut junc_all: HashMap<(u32, u32, String, String), HashMap<u32, u64>> = HashMap::new();
            let mut dedup_counts: Vec<Vec<u32>> = Vec::with_capacity(per_shard.len());

            for (p_any, p_junc, vcounts) in per_shard {
                dedup_counts.push(vcounts);
                for (k, d) in p_any {
                    let dst = any_all.entry(k).or_default();
                    for (vm, cnt) in d {
                        *dst.entry(vm).or_insert(0) += cnt;
                    }
                }
                for ((fl, tl, oc, wck), d) in p_junc {
                    let os = orient_str(oc).to_string();
                    let ws = if wck < 0 {
                        String::new()
                    } else {
                        width_pair_str((wck / 5) as usize, (wck % 5) as usize)
                    };
                    let dst = junc_all.entry((fl, tl, os, ws)).or_default();
                    for (vm, cnt) in d {
                        *dst.entry(vm).or_insert(0) += cnt;
                    }
                }
            }
            Ok((any_all, junc_all, dedup_counts))
        });

    let (any_all, junc_all, dedup_counts) = res.map_err(PyValueError::new_err)?;
    store.dedup_via_counts = if overlay_plan.is_some() { Vec::new() } else { dedup_counts };
    Ok((any_all, junc_all))
}

#[allow(clippy::too_many_arguments)]
pub fn encode_chunks_impl<'py>(
    store: &RsNetRouteStore,
    py: Python<'py>,
    remaps: Vec<(
        Vec<u32>,
        bool,
        Vec<u32>,
        Vec<i32>,
        bool,
        bool,
        HashMap<(u32, u32, u32), Vec<(u32, u32, u32)>>,
    )>,
    default_via_entries: Vec<(u32, u32, String, String, u32)>,
    metal_layers: Vec<String>,
    ndr_name_by_id: HashMap<u32, String>,
    via_masters: Vec<String>,
    taper_widths_um: Vec<f64>,
    default_widths: Vec<f64>,
    ndr_rank_by_id: HashMap<u32, Vec<u8>>,
    die_bbox_um: (f64, f64, f64, f64),
    scale_to_um: f64,
    codec: String,
    chunk_order: String,
    cdc_min_raw_bytes: usize,
    cdc_avg_raw_bytes: usize,
    cdc_max_raw_bytes: usize,
    num_threads: usize,
    overlay_plan: Option<&crate::net_overlay::RsOverlayDiffPlan>,
    build_digest: bool,
    new_layer_depth: u8,
) -> PyResult<Py<PyDict>> {
    let parsed_remaps = parse_remaps(remaps);
    let dvia = DefaultViaLookup::from_flat(default_via_entries);
    let taper_widths_f32: Vec<f64> = taper_widths_um.iter().map(|&w| f32_round5(w)).collect();
    let mut ndr_name_fx: FxHashMap<u32, String> = FxHashMap::default();
    for (k, v) in ndr_name_by_id {
        ndr_name_fx.insert(k, v);
    }
    let mut ndr_rank_fx: FxHashMap<u32, Vec<u8>> = FxHashMap::default();
    for (k, v) in ndr_rank_by_id {
        ndr_rank_fx.insert(k, v);
    }
    let is_spatial = chunk_order == "spatial";

    let shards = &store.shards;
    let dedup_vcounts = &store.dedup_via_counts;
    let cached_hashes = &store.canonical_hashes;
    let selected_refs_opt: Option<&[(usize, usize)]> = overlay_plan.map(|pl| pl.changed_refs.as_slice());
    let survivors_opt: Option<&[(Vec<u8>, u64, u8, u32)]> = overlay_plan.map(|pl| pl.survivors.as_slice());

        let encoded_res = py.allow_threads(|| -> Result<_, String> {
            let mut h_total: u64 = 0;
            let mut v_total: u64 = 0;
            let mut d_total: u64 = 0;
            let mut ndr_net_total: u64 = 0;
            let mut taper_total: u64 = 0;
            let mut wirelen_q: f64 = 0.0;
            let mut total_nets: usize = 0;

            let mut by_bucket: FxHashMap<u16, Vec<(Vec<u8>, usize, usize, usize)>> = FxHashMap::default();
            let mut all_meta: Vec<(Vec<u8>, usize, usize, usize)> = Vec::new();

            for sh in shards.iter() {
                let n_sh = sh.ndr_ids.len();
                if n_sh == 0 {
                    continue;
                }
                total_nets += n_sh;
                h_total += sh.h_segs.len() as u64;
                v_total += sh.v_segs.len() as u64;
                d_total += sh.d_segs.len() as u64;
                ndr_net_total += sh.ndr_net_total;
                taper_total += sh.taper_total;
                wirelen_q += sh.wirelen_q;
            }

            if let Some(sel_refs) = selected_refs_opt {
                for &(wid, idx) in sel_refs {
                    let sh = &shards[wid];
                    let n0 = if idx == 0 { 0 } else { sh.name_ends[idx - 1] as usize };
                    let n1 = sh.name_ends[idx] as usize;
                    let name_b = &sh.names_blob[n0..n1];
                    let h0 = if idx == 0 { 0 } else { sh.h_ends[idx - 1] as usize };
                    let nh = (sh.h_ends[idx] as usize) - h0;
                    let v0 = if idx == 0 { 0 } else { sh.v_ends[idx - 1] as usize };
                    let nv = (sh.v_ends[idx] as usize) - v0;
                    let d0 = if idx == 0 { 0 } else { sh.d_ends[idx - 1] as usize };
                    let nd = (sh.d_ends[idx] as usize) - d0;
                    let va0 = if idx == 0 { 0 } else { sh.via_ends[idx - 1] as usize };
                    let nva = (sh.via_ends[idx] as usize) - va0;

                    let nlen = if name_b.is_ascii() {
                        name_b.len()
                    } else {
                        std::str::from_utf8(name_b).map_or(name_b.len(), |s| s.chars().count())
                    };
                    let est = 16 + nlen.min(64) + 8 * (nh + nv) + 14 * nd + 2 * nva;
                    if is_spatial {
                        let b = sh.buckets[idx];
                        by_bucket.entry(b).or_default().push((name_b.to_vec(), est, wid, idx));
                    } else {
                        all_meta.push((name_b.to_vec(), est, wid, idx));
                    }
                }
            } else {
                for (wid, sh) in shards.iter().enumerate() {
                    let n_sh = sh.ndr_ids.len();
                    if n_sh == 0 {
                        continue;
                    }
                    let vc_slice = dedup_vcounts.get(wid);
                    let mut prev_n = 0usize;
                    let mut prev_h = 0usize;
                    let mut prev_v = 0usize;
                    let mut prev_d = 0usize;
                    let mut prev_va = 0usize;

                    for idx in 0..n_sh {
                        let n1 = sh.name_ends[idx] as usize;
                        let name_b = &sh.names_blob[prev_n..n1];
                        prev_n = n1;
                        let h1 = sh.h_ends[idx] as usize;
                        let nh = h1 - prev_h;
                        prev_h = h1;
                        let v1 = sh.v_ends[idx] as usize;
                        let nv = v1 - prev_v;
                        prev_v = v1;
                        let d1 = sh.d_ends[idx] as usize;
                        let nd = d1 - prev_d;
                        prev_d = d1;
                        let va1 = sh.via_ends[idx] as usize;
                        let nva = vc_slice.map_or(va1 - prev_va, |s| s[idx] as usize);
                        prev_va = va1;

                        let nlen = if name_b.is_ascii() {
                            name_b.len()
                        } else {
                            std::str::from_utf8(name_b).map_or(name_b.len(), |s| s.chars().count())
                        };
                        let est = 16 + nlen.min(64) + 8 * (nh + nv) + 14 * nd + 2 * nva;

                        if is_spatial {
                            let b = sh.buckets[idx];
                            by_bucket.entry(b).or_default().push((name_b.to_vec(), est, wid, idx));
                        } else {
                            all_meta.push((name_b.to_vec(), est, wid, idx));
                        }
                    }
                }
            }

            let mut chunk_plan: Vec<(Option<u16>, Vec<(usize, usize)>)> = Vec::new();
            if is_spatial {
                let mut pending_items: Vec<(Vec<u8>, usize, usize, usize)> = Vec::new();
                let mut pending_bytes: usize = 0;
                let mut pending_bucket: u16 = 0;

                let flush_pending = |pending_items: &mut Vec<(Vec<u8>, usize, usize, usize)>,
                                     pending_bytes: &mut usize,
                                     pending_bucket: u16,
                                     chunk_plan: &mut Vec<(Option<u16>, Vec<(usize, usize)>)>| {
                    if pending_items.is_empty() {
                        return;
                    }
                    pending_items.sort_by(|a, b| a.0.cmp(&b.0));
                    for sub in split_meta_cdc(pending_items, cdc_min_raw_bytes, cdc_avg_raw_bytes, cdc_max_raw_bytes) {
                        chunk_plan.push((Some(pending_bucket), sub));
                    }
                    pending_items.clear();
                    *pending_bytes = 0;
                };

                let mut local_keys: Vec<u16> = by_bucket
                    .keys()
                    .copied()
                    .filter(|&k| k < SPATIAL_GLOBAL_BUCKET)
                    .collect();
                local_keys.sort_unstable();

                for b in local_keys {
                    let mut b_items = by_bucket.remove(&b).unwrap();
                    let b_est: usize = b_items.iter().map(|it| it.1).sum();
                    if b_est >= cdc_min_raw_bytes {
                        flush_pending(&mut pending_items, &mut pending_bytes, pending_bucket, &mut chunk_plan);
                        b_items.sort_by(|a, c| a.0.cmp(&c.0));
                        for sub in split_meta_cdc(&b_items, cdc_min_raw_bytes, cdc_avg_raw_bytes, cdc_max_raw_bytes) {
                            chunk_plan.push((Some(b), sub));
                        }
                    } else {
                        if !pending_items.is_empty() && pending_bytes + b_est > cdc_avg_raw_bytes {
                            flush_pending(&mut pending_items, &mut pending_bytes, pending_bucket, &mut chunk_plan);
                        }
                        if pending_items.is_empty() {
                            pending_bucket = b;
                        }
                        pending_items.extend(b_items);
                        pending_bytes += b_est;
                    }
                }
                flush_pending(&mut pending_items, &mut pending_bytes, pending_bucket, &mut chunk_plan);

                if let Some(mut glob_items) = by_bucket.remove(&SPATIAL_GLOBAL_BUCKET) {
                    glob_items.sort_by(|a, b| a.0.cmp(&b.0));
                    for sub in split_meta_cdc(&glob_items, cdc_min_raw_bytes, cdc_avg_raw_bytes, cdc_max_raw_bytes) {
                        chunk_plan.push((Some(SPATIAL_GLOBAL_BUCKET), sub));
                    }
                }
            } else {
                all_meta.sort_by(|a, b| a.0.cmp(&b.0));
                for sub in split_meta_cdc(&all_meta, cdc_min_raw_bytes, cdc_avg_raw_bytes, cdc_max_raw_bytes) {
                    chunk_plan.push((None, sub));
                }
            }

            let pool = build_pool(num_threads)?;
            let chunks_res: Result<Vec<EncodedChunkOut>, String> = pool.install(|| {
                chunk_plan
                    .par_iter()
                    .enumerate()
                    .map(|(cno, (sbucket, refs))| {
                        encode_one_chunk(
                            cno,
                            *sbucket,
                            refs,
                            shards,
                            &parsed_remaps,
                            &dvia,
                            &metal_layers,
                            &ndr_name_fx,
                            &via_masters,
                            &taper_widths_um,
                            &default_widths,
                            &ndr_rank_fx,
                            &taper_widths_f32,
                            scale_to_um,
                            die_bbox_um,
                            &codec,
                            is_spatial,
                        )
                    })
                    .collect()
            });
            let chunks = chunks_res?;
            let mut total_stats = ViaFilterStats::default();
            let mut via_total: u64 = 0;
            let mut via_exc_total: u64 = 0;
            for c in &chunks {
                total_stats.merge(&c.stats);
                via_total += c.via_total as u64;
                via_exc_total += c.via_exception_count as u64;
            }
            let digest_shards: Vec<(String, Vec<u8>, usize)> = if build_digest {
                let owned_hashes: Vec<Vec<u64>>;
                let use_hashes: &[Vec<u64>] = if cached_hashes.len() == shards.len() {
                    cached_hashes
                } else {
                    owned_hashes = crate::net_overlay::compute_canonical_hashes_internal(
                        shards,
                        &parsed_remaps,
                        &metal_layers,
                        &ndr_name_fx,
                        &via_masters,
                        &taper_widths_um,
                        &pool,
                    );
                    &owned_hashes
                };
                crate::net_overlay::build_digest_shards_for_plan(
                    shards,
                    use_hashes,
                    new_layer_depth,
                    &chunk_plan,
                    survivors_opt,
                    crate::net_overlay::DEFAULT_DIGEST_MAX_NETS_PER_SHARD,
                    &pool,
                )?
            } else {
                Vec::new()
            };
            Ok((
                chunks,
                total_stats,
                total_nets,
                h_total,
                v_total,
                d_total,
                via_total,
                via_exc_total,
                ndr_net_total,
                taper_total,
                wirelen_q,
                digest_shards,
            ))
        });

        let (
            chunks,
            total_stats,
            total_nets,
            h_total,
            v_total,
            d_total,
            via_total,
            via_exc_total,
            ndr_net_total,
            taper_total,
            wirelen_q,
            digest_shards,
        ) = encoded_res.map_err(PyValueError::new_err)?;

        let out = PyDict::new(py);
        let py_chunks = PyList::empty(py);
        for c in chunks {
            let cd = PyDict::new(py);
            cd.set_item("chunk_no", c.chunk_no)?;
            cd.set_item("sha256", c.sha256)?;
            cd.set_item("framed_bytes", PyBytes::new(py, &c.framed_bytes))?;
            cd.set_item("raw_byte_length", c.raw_byte_length)?;
            cd.set_item("net_count", c.net_count)?;
            cd.set_item("seg_count", c.seg_count)?;
            cd.set_item("via_exception_count", c.via_exception_count)?;
            cd.set_item("first_net", c.first_net)?;
            cd.set_item("last_net", c.last_net)?;
            cd.set_item("bbox_um", c.bbox_um)?;
            cd.set_item("layer_mask", c.layer_mask)?;
            cd.set_item("tile_mask", c.tile_mask)?;
            cd.set_item("tile_mask_16_hex", c.tile_mask_16_hex)?;
            cd.set_item("spatial_bucket", c.spatial_bucket)?;
            cd.set_item("net_bloom_b64", c.net_bloom_b64)?;
            cd.set_item("prefix_bloom_b64", c.prefix_bloom_b64)?;
            py_chunks.append(cd)?;
        }
        out.set_item("chunks", py_chunks)?;
        out.set_item("via_filter_stats", total_stats.to_py_dict(py)?)?;
        out.set_item("total_nets", total_nets)?;
        out.set_item("h_total", h_total)?;
        out.set_item("v_total", v_total)?;
        out.set_item("d_total", d_total)?;
        out.set_item("via_total", via_total)?;
        out.set_item("via_exc_total", via_exc_total)?;
        out.set_item("ndr_net_total", ndr_net_total)?;
    out.set_item("taper_total", taper_total)?;
    out.set_item("wirelen_q", wirelen_q)?;
    let py_digests = PyList::empty(py);
    for (dsha, dbytes, dcnt) in digest_shards {
        py_digests.append((dsha, PyBytes::new(py, &dbytes), dcnt))?;
    }
    out.set_item("digest_shards", py_digests)?;
    Ok(out.unbind())
}
