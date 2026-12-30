use memchr::memmem;
use rayon::prelude::*;
use rayon::ThreadPool;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::cell_pack_rs::{
    compute_attr_raster_dims, compute_drive_raster_blocks_pub, compute_kind_attr_raster_dims,
    compute_kind_drive_raster_blocks_pub, compute_kind_raster_blocks_pub,
    compute_kind_vt_raster_blocks_pub, compute_node_coverage_pub, compute_vt_raster_blocks_pub,
    encode_cell_name_hier_tree_pub, encode_chunk_cell_and_pins_pub, encode_chunk_cell_only_pub,
    encode_one_cell_name_block, EncodedCellNameBlock, NameCoordSlice, COVERAGE_LONG_SIDE,
};
use crate::pack_encoders::encode_pmk_raw_block;
use crate::util::{
    pack_dafp_frame, quantize_coord_u16, round4, sha256_hex, should_cut_cdc_item,
    should_cut_cdc_masked, trim_sep, unescape_def_bytes,
};

use super::comp_scanner::{CellChunkBuf, CompShard, PmkRecRs};
use super::{
    CELL_PACK_SIZE_MASK, CELL_PART_MIN_BYTES, CELL_PART_TARGET_BYTES, MAX_CHUNK_CELLS_PER_BLOCK,
    MAX_HIER_NODES, MAX_NODE_DEPTH, MAX_PART_BODY_BYTES, MAX_SIZE_TABLE_V2, NAME_CDC_MAX_CELLS,
    NAME_CDC_MAX_PARENTS, NAME_CDC_MAX_RAW, NAME_CDC_MIN_RAW, NAME_CDC_TARGET_RAW,
    PIN_TEMPLATE_NONE, PMK_CDC_MAX_CELLS, PMK_CDC_MAX_PARENTS, PMK_CDC_MAX_RAW, PMK_CDC_MIN_RAW,
    PMK_CDC_TARGET_RAW,
};

pub(super) struct CellPackBuiltRs {
    pub(super) format_version: u16,
    pub(super) size_table_dbu: Vec<(i64, i64)>,
    pub(super) nodes: Vec<(usize, i32, String, String, usize, usize, f64, usize, usize, f64, f64, usize, f64)>,
    pub(super) raster: (usize, usize),
    pub(super) pixel_um: f64,
    pub(super) cov_blocks: Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    pub(super) vt_raster: Option<(
        (usize, usize),
        f64,
        Vec<String>,
        Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    )>,
    pub(super) drive_raster: Option<(
        (usize, usize),
        f64,
        Vec<String>,
        Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    )>,
    pub(super) kind_raster: Option<(
        (usize, usize),
        f64,
        Vec<String>,
        Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    )>,
    pub(super) kind_vt_raster: Option<(
        (usize, usize),
        f64,
        Vec<String>,
        Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    )>,
    pub(super) kind_drive_raster: Option<(
        (usize, usize),
        f64,
        Vec<String>,
        Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
    )>,
    pub(super) chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)>,
    pub(super) parts: Vec<(usize, Vec<u8>, String)>,
    pub(super) total_cells: usize,
    pub(super) total_area: f64,
    pub(super) total_ff: usize,
    pub(super) total_lat: usize,
    pub(super) total_ff_area: f64,
    pub(super) total_lat_area: f64,
    pub(super) total_clk: usize,
    pub(super) total_clk_area: f64,
    pub(super) pin_chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)>,
    pub(super) pin_parts: Vec<(usize, Vec<u8>, String)>,
    pub(super) pin_mapped_cells: usize,
    pub(super) pin_uncompressed_bytes: usize,
}

pub(super) struct NamePackBuiltRs {
    pub(super) blocks: Vec<(
        usize,
        usize,
        usize,
        usize,
        usize,
        usize,
        String,
        String,
        String,
        String,
        (u16, u16, u16, u16),
    )>,
    pub(super) parts: Vec<(usize, Vec<u8>, String)>,
    pub(super) hier_tree: Option<(usize, usize, usize, usize, usize, usize)>,
    pub(super) total_cells: usize,
    pub(super) total_ff: usize,
    pub(super) total_lat: usize,
    pub(super) total_parents: usize,
    pub(super) uncompressed_bytes: usize,
}

pub(super) struct PmkPackBuiltRs {
    pub(super) size_table_um: Vec<(f64, f64)>,
    pub(super) type_counts: [usize; 8],
    pub(super) type_areas: [f64; 8],
    pub(super) type_bboxes: [Option<(f64, f64, f64, f64)>; 8],
    pub(super) blocks: Vec<(usize, usize, usize, usize, [usize; 8], (u16, u16, u16, u16))>,
    pub(super) parts: Vec<(usize, Vec<u8>, String)>,
    pub(super) total_cells: usize,
    pub(super) uncompressed_bytes: usize,
}

/// Pack encoded blocks into ECO-stable CDC-boundary CAS parts (`<8sHHI` framed).
/// Never mixes across `group_key` if `cur_part >= CELL_PART_MIN_BYTES`, and cuts inside
/// large groups at deterministic `blake2b(block_key)` boundaries.
pub(super) fn pack_blocks_into_cdc_parts(
    blocks: &[(String, String, Vec<u8>)], // (group_key, block_key, comp_bytes)
    magic: &[u8; 8],
    fmt_ver: u16,
    art_type: u16,
    max_parts: usize,
) -> (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) {
    let mut part_bufs: Vec<Vec<u8>> = Vec::new();
    let mut locs: Vec<(usize, usize, usize)> = Vec::with_capacity(blocks.len());

    let total_bytes: usize = blocks.iter().map(|b| b.2.len()).sum();
    let min_b = if total_bytes / CELL_PART_TARGET_BYTES.max(1) + 64 > max_parts {
        (total_bytes / (max_parts / 2).max(1)).max(CELL_PART_MIN_BYTES)
    } else {
        CELL_PART_MIN_BYTES
    };
    let target_b = (min_b * 4).min(MAX_PART_BODY_BYTES / 2);
    let max_b = (target_b * 4).min(MAX_PART_BODY_BYTES);

    let mut cur: Vec<u8> = Vec::new();
    let mut cur_group: &str = "";

    for (gkey, bkey, bytes) in blocks {
        let blen = bytes.len();
        if !cur.is_empty() {
            let hit_hard = cur.len() + blen > MAX_PART_BODY_BYTES;
            let hit_group = gkey.as_str() != cur_group
                && (cur.len() >= min_b
                    || should_cut_cdc_masked(
                        gkey.as_bytes(),
                        cur.len(),
                        min_b / 4,
                        min_b,
                        max_b,
                        0x07,
                        0x01,
                    ));
            let hit_cdc =
                should_cut_cdc_masked(bkey.as_bytes(), cur.len(), min_b, target_b, max_b, 0x0F, 0x03);
            if hit_hard || hit_group || hit_cdc {
                part_bufs.push(std::mem::take(&mut cur));
            }
        }
        cur_group = gkey.as_str();
        let pno = part_bufs.len();
        let off = cur.len();
        cur.extend_from_slice(bytes);
        locs.push((pno, off, blen));
    }
    if !cur.is_empty() {
        part_bufs.push(cur);
    }

    let parts_framed: Vec<(usize, Vec<u8>, String)> = part_bufs
        .into_par_iter()
        .enumerate()
        .map(|(pno, body)| {
            let framed = pack_dafp_frame(magic, fmt_ver, art_type, &body);
            let sha = sha256_hex(&framed);
            (pno, framed, sha)
        })
        .collect();
    (locs, parts_framed)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_cell_and_pin_pack(
    shards: &[CompShard],
    pool: &ThreadPool,
    seed_size_table_dbu: &[(i64, i64)],
    preserved_paths_in: &[String],
    controller_cells: &[(Vec<u8>, String, String)],
    sep_str: &str,
    cell_hier_depth: usize,
    include_pin_pack: bool,
    die_bbox_dbu: (i64, i64, i64, i64),
    (dx_i, dy_i): (i64, i64),
    (chunk_span_x, chunk_span_y): (i64, i64),
    pos_quantum: i64,
    dbu: f64,
) -> Result<Option<CellPackBuiltRs>, String> {
    let mut size_table_dbu: Vec<(i64, i64)> = Vec::new();
    let mut global_size_idx: FxHashMap<(i64, i64), u16> = FxHashMap::default();
    for &(w, h) in seed_size_table_dbu {
        if size_table_dbu.len() < MAX_SIZE_TABLE_V2 && !global_size_idx.contains_key(&(w, h)) {
            let id = size_table_dbu.len() as u16;
            global_size_idx.insert((w, h), id);
            size_table_dbu.push((w, h));
        }
    }
    let mut extra_dims: Vec<(i64, i64)> = Vec::new();
    let mut seen_extra: FxHashSet<(i64, i64)> = FxHashSet::default();
    for sh in shards {
        for &dim in &sh.size_list {
            if !global_size_idx.contains_key(&dim) && seen_extra.insert(dim) {
                extra_dims.push(dim);
            }
        }
    }
    extra_dims.sort_unstable();
    for dim in extra_dims {
        if size_table_dbu.len() < MAX_SIZE_TABLE_V2 {
            let id = size_table_dbu.len() as u16;
            global_size_idx.insert(dim, id);
            size_table_dbu.push(dim);
        }
    }

    let mut direct_counts: FxHashMap<String, usize> = FxHashMap::default();
    let mut direct_areas: FxHashMap<String, f64> = FxHashMap::default();
    let mut direct_ff: FxHashMap<String, usize> = FxHashMap::default();
    let mut direct_lat: FxHashMap<String, usize> = FxHashMap::default();
    let mut direct_clk: FxHashMap<String, usize> = FxHashMap::default();
    let mut direct_ff_area: FxHashMap<String, f64> = FxHashMap::default();
    let mut direct_lat_area: FxHashMap<String, f64> = FxHashMap::default();
    let mut direct_clk_area: FxHashMap<String, f64> = FxHashMap::default();
    let mut shard_clean_paths: Vec<Vec<String>> = Vec::with_capacity(shards.len());
    for sh in shards {
        let mut clist = Vec::with_capacity(sh.node_keys.len());
        for (idx, raw_b) in sh.node_keys.iter().enumerate() {
            let path = if raw_b.as_slice() == b"(top)" {
                "(top)".to_string()
            } else {
                let clean_b = unescape_def_bytes(raw_b);
                let s = String::from_utf8_lossy(&clean_b);
                let t = trim_sep(&s, sep_str);
                if t.is_empty() {
                    "(top)".to_string()
                } else {
                    t.to_string()
                }
            };
            *direct_counts.entry(path.clone()).or_insert(0) += sh.node_counts[idx];
            *direct_areas.entry(path.clone()).or_insert(0.0) += sh.node_areas[idx];
            *direct_ff.entry(path.clone()).or_insert(0) += sh.node_ff_counts[idx];
            *direct_lat.entry(path.clone()).or_insert(0) += sh.node_lat_counts[idx];
            *direct_clk.entry(path.clone()).or_insert(0) += sh.node_clk_counts[idx];
            *direct_ff_area.entry(path.clone()).or_insert(0.0) += sh.node_ff_areas[idx];
            *direct_lat_area.entry(path.clone()).or_insert(0.0) += sh.node_lat_areas[idx];
            *direct_clk_area.entry(path.clone()).or_insert(0.0) += sh.node_clk_areas[idx];
            clist.push(path);
        }
        shard_clean_paths.push(clist);
    }

    let mut preserved_norm: FxHashSet<String> = FxHashSet::default();
    for pp in preserved_paths_in {
        let cp = trim_sep(pp, sep_str);
        if cp.is_empty() {
            continue;
        }
        let segs: Vec<&str> = cp.split(sep_str).filter(|s| !s.is_empty()).collect();
        if !segs.is_empty() && segs.len() <= MAX_NODE_DEPTH {
            for d in 1..=segs.len() {
                preserved_norm.insert(segs[..d].join(sep_str));
            }
        }
    }
    for (_, ctrl_p, _) in controller_cells {
        let cp = trim_sep(ctrl_p, sep_str);
        if !cp.is_empty() {
            let segs: Vec<&str> = cp.split(sep_str).filter(|s| !s.is_empty()).collect();
            if !segs.is_empty() && segs.len() <= MAX_NODE_DEPTH {
                for d in 1..=segs.len() {
                    preserved_norm.insert(segs[..d].join(sep_str));
                }
            }
        }
    }

    let mut all_paths: FxHashSet<String> = FxHashSet::default();
    for p in direct_counts.keys() {
        if p == "(top)" {
            all_paths.insert("(top)".to_string());
            continue;
        }
        let segs: Vec<&str> = p.split(sep_str).filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            all_paths.insert("(top)".to_string());
            continue;
        }
        let max_d = if preserved_norm.contains(p) {
            segs.len().min(MAX_NODE_DEPTH)
        } else {
            segs.len().min(cell_hier_depth)
        };
        for d in 1..=max_d {
            all_paths.insert(segs[..d].join(sep_str));
        }
    }

    let path_depth = |p: &str| -> usize {
        if p == "(top)" {
            0
        } else {
            p.matches(sep_str).count() + 1
        }
    };

    let kept_set: FxHashSet<String> = if all_paths.len() > MAX_HIER_NODES {
        let mut sub_area: FxHashMap<String, f64> = FxHashMap::default();
        for (p, &a) in &direct_areas {
            if p == "(top)" {
                *sub_area.entry("(top)".to_string()).or_insert(0.0) += a;
                continue;
            }
            let segs: Vec<&str> = p.split(sep_str).filter(|s| !s.is_empty()).collect();
            let max_d = if preserved_norm.contains(p) {
                segs.len().min(MAX_NODE_DEPTH)
            } else {
                segs.len().min(cell_hier_depth)
            };
            for d in 1..=max_d {
                *sub_area.entry(segs[..d].join(sep_str)).or_insert(0.0) += a;
            }
        }
        let mut ranked: Vec<String> = all_paths.into_iter().collect();
        ranked.sort_by(|a, b| {
            let pa = if preserved_norm.contains(a) { 0u8 } else { 1u8 };
            let pb = if preserved_norm.contains(b) { 0u8 } else { 1u8 };
            pa.cmp(&pb)
                .then_with(|| path_depth(a).cmp(&path_depth(b)))
                .then_with(|| {
                    let aa = sub_area.get(a).copied().unwrap_or(0.0);
                    let ab = sub_area.get(b).copied().unwrap_or(0.0);
                    ab.partial_cmp(&aa).unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.cmp(b))
        });
        let mut ks: FxHashSet<String> = ranked.into_iter().take(MAX_HIER_NODES).collect();
        ks.insert("(top)".to_string());
        ks
    } else {
        all_paths
    };

    let resolve_kept = |p: &str| -> String {
        if kept_set.contains(p) {
            return p.to_string();
        }
        if p != "(top)" {
            let segs: Vec<&str> = p.split(sep_str).filter(|s| !s.is_empty()).collect();
            for d in (1..segs.len()).rev() {
                let anc = segs[..d].join(sep_str);
                if kept_set.contains(&anc) {
                    return anc;
                }
            }
        }
        "(top)".to_string()
    };

    let mut folded_counts: FxHashMap<String, usize> = FxHashMap::default();
    let mut folded_areas: FxHashMap<String, f64> = FxHashMap::default();
    let mut folded_ff: FxHashMap<String, usize> = FxHashMap::default();
    let mut folded_lat: FxHashMap<String, usize> = FxHashMap::default();
    let mut folded_clk: FxHashMap<String, usize> = FxHashMap::default();
    let mut folded_ff_area: FxHashMap<String, f64> = FxHashMap::default();
    let mut folded_lat_area: FxHashMap<String, f64> = FxHashMap::default();
    let mut folded_clk_area: FxHashMap<String, f64> = FxHashMap::default();
    for (p, &cnt) in &direct_counts {
        let tgt = resolve_kept(p);
        *folded_counts.entry(tgt.clone()).or_insert(0) += cnt;
        *folded_areas.entry(tgt.clone()).or_insert(0.0) +=
            direct_areas.get(p).copied().unwrap_or(0.0);
        *folded_ff.entry(tgt.clone()).or_insert(0) += direct_ff.get(p).copied().unwrap_or(0);
        *folded_lat.entry(tgt.clone()).or_insert(0) += direct_lat.get(p).copied().unwrap_or(0);
        *folded_clk.entry(tgt.clone()).or_insert(0) += direct_clk.get(p).copied().unwrap_or(0);
        *folded_ff_area.entry(tgt.clone()).or_insert(0.0) +=
            direct_ff_area.get(p).copied().unwrap_or(0.0);
        *folded_lat_area.entry(tgt.clone()).or_insert(0.0) +=
            direct_lat_area.get(p).copied().unwrap_or(0.0);
        *folded_clk_area.entry(tgt).or_insert(0.0) +=
            direct_clk_area.get(p).copied().unwrap_or(0.0);
    }

    let mut ordered_paths: Vec<String> = kept_set.iter().cloned().collect();
    ordered_paths.sort_by(|a, b| path_depth(a).cmp(&path_depth(b)).then_with(|| a.cmp(b)));
    let path_to_gid: FxHashMap<&str, usize> = ordered_paths
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i))
        .collect();

    let mut nodes_out = Vec::with_capacity(ordered_paths.len());
    let mut total_cells = 0usize;
    let mut total_area = 0.0f64;
    let mut total_ff = 0usize;
    let mut total_lat = 0usize;
    let mut total_clk = 0usize;
    let mut total_ff_area = 0.0f64;
    let mut total_lat_area = 0.0f64;
    let mut total_clk_area = 0.0f64;
    for (gid, p) in ordered_paths.iter().enumerate() {
        let (parent_gid, name, depth) = if p == "(top)" {
            (-1i32, "(top)".to_string(), 0usize)
        } else if let Some(lsep) = p.rfind(sep_str) {
            if lsep > 0 {
                let pp = &p[..lsep];
                let pg = path_to_gid.get(pp).map(|&v| v as i32).unwrap_or(-1);
                (pg, p[lsep + sep_str.len()..].to_string(), path_depth(p))
            } else {
                (-1i32, p.clone(), path_depth(p))
            }
        } else {
            (-1i32, p.clone(), path_depth(p))
        };
        let cc = folded_counts.get(p).copied().unwrap_or(0);
        let ca = folded_areas.get(p).copied().unwrap_or(0.0);
        let ff = folded_ff.get(p).copied().unwrap_or(0);
        let lt = folded_lat.get(p).copied().unwrap_or(0);
        let ck = folded_clk.get(p).copied().unwrap_or(0);
        let ff_a = folded_ff_area.get(p).copied().unwrap_or(0.0);
        let lt_a = folded_lat_area.get(p).copied().unwrap_or(0.0);
        let ck_a = folded_clk_area.get(p).copied().unwrap_or(0.0);
        total_cells += cc;
        total_area += ca;
        total_ff += ff;
        total_lat += lt;
        total_clk += ck;
        total_ff_area += ff_a;
        total_lat_area += lt_a;
        total_clk_area += ck_a;
        let nm_trunc: String = name.chars().take(256).collect();
        let p_trunc: String = p.chars().take(512).collect();
        nodes_out.push((
            gid,
            parent_gid,
            if nm_trunc.is_empty() {
                "(top)".to_string()
            } else {
                nm_trunc
            },
            p_trunc,
            depth,
            cc,
            (ca * 100.0).round() / 100.0,
            ff,
            lt,
            (ff_a * 100.0).round() / 100.0,
            (lt_a * 100.0).round() / 100.0,
            ck,
            (ck_a * 100.0).round() / 100.0,
        ));
    }

    let mut by_node: Vec<FxHashMap<(u16, u16), CellChunkBuf>> =
        (0..ordered_paths.len()).map(|_| FxHashMap::default()).collect();
    let mut pin_mapped_cells = 0usize;
    for (sh, clean_paths) in shards.iter().zip(shard_clean_paths.iter()) {
        let size_remap: Vec<u16> = sh
            .size_list
            .iter()
            .map(|dim| global_size_idx.get(dim).copied().unwrap_or(0))
            .collect();
        let identity_sz = size_remap.iter().enumerate().all(|(i, &g)| g as usize == i);
        let node_remap: Vec<usize> = clean_paths
            .iter()
            .map(|p| path_to_gid[resolve_kept(p).as_str()])
            .collect();
        for (&(lnid, cx, cy), cb) in &sh.chunks {
            let gnid = node_remap[lnid as usize];
            let dst = by_node[gnid]
                .entry((cx, cy))
                .or_insert_with(|| CellChunkBuf {
                    xs: Vec::with_capacity(cb.xs.len()),
                    ys: Vec::with_capacity(cb.ys.len()),
                    sids: Vec::with_capacity(cb.sids.len()),
                    attrs: Vec::with_capacity(cb.attrs.len()),
                    pin_tids: Vec::new(),
                    pin_orients: Vec::new(),
                });
            dst.xs.extend_from_slice(&cb.xs);
            dst.ys.extend_from_slice(&cb.ys);
            dst.attrs.extend_from_slice(&cb.attrs);
            if identity_sz {
                dst.sids.extend_from_slice(&cb.sids);
            } else {
                for &ps in &cb.sids {
                    let kbits = ps & !CELL_PACK_SIZE_MASK;
                    let lid = (ps & CELL_PACK_SIZE_MASK) as usize;
                    dst.sids.push(kbits | size_remap[lid]);
                }
            }
            if include_pin_pack {
                for &tid in &cb.pin_tids {
                    if tid != PIN_TEMPLATE_NONE {
                        pin_mapped_cells += 1;
                    }
                }
                dst.pin_tids.extend_from_slice(&cb.pin_tids);
                dst.pin_orients.extend_from_slice(&cb.pin_orients);
            }
        }
    }

    let (rw, rh) = if dx_i >= dy_i {
        (
            COVERAGE_LONG_SIDE,
            ((COVERAGE_LONG_SIDE as f64 * (dy_i as f64 / dx_i as f64)).round_ties_even() as usize)
                .max(1),
        )
    } else {
        (
            ((COVERAGE_LONG_SIDE as f64 * (dx_i as f64 / dy_i as f64)).round_ties_even() as usize)
                .max(1),
            COVERAGE_LONG_SIDE,
        )
    };
    let pix_w = (dx_i as f64) / (rw as f64);
    let pix_h = (dy_i as f64) / (rh as f64);
    let pix_area = (pix_w * pix_h).max(1.0);
    let pixel_um = round4(pix_w.max(pix_h) / dbu);

    let (vw, vh) = compute_attr_raster_dims(dx_i, dy_i, dbu);
    let vt_pix_w = (dx_i as f64) / (vw as f64);
    let vt_pix_h = (dy_i as f64) / (vh as f64);
    let vt_pixel_um = round4(vt_pix_w.max(vt_pix_h) / dbu);

    let (kvw, kvh) = compute_kind_attr_raster_dims(dx_i, dy_i);
    let kvt_pixel_um = round4(((dx_i as f64) / (kvw as f64)).max((dy_i as f64) / (kvh as f64)) / dbu);

    let (vt_raw_blocks, drive_raw_blocks, kind_raw_blocks, kind_vt_raw_blocks, kind_drive_raw_blocks) = {
        let mut all_ch_refs: Vec<(i32, i32, &[u16], &[u16], &[u16], &[u8])> = Vec::new();
        for cmap in &by_node {
            for (&(cx, cy), b) in cmap {
                if !b.xs.is_empty() && b.attrs.len() == b.xs.len() {
                    all_ch_refs.push((
                        cx as i32,
                        cy as i32,
                        b.xs.as_slice(),
                        b.ys.as_slice(),
                        b.sids.as_slice(),
                        b.attrs.as_slice(),
                    ));
                }
            }
        }
        if all_ch_refs.is_empty() {
            (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new())
        } else {
            pool.install(|| -> Result<_, String> {
                let vt_b = compute_vt_raster_blocks_pub(
                    &all_ch_refs,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    (vw, vh),
                    6,
                    true,
                )?;
                let drv_b = compute_drive_raster_blocks_pub(
                    &all_ch_refs,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    (vw, vh),
                    6,
                    true,
                )?;
                let kind_b = compute_kind_raster_blocks_pub(
                    &all_ch_refs,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    (rw, rh),
                    6,
                    true,
                )?;
                let kind_vt_b = compute_kind_vt_raster_blocks_pub(
                    &all_ch_refs,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    (kvw, kvh),
                    6,
                    true,
                )?;
                let kind_drv_b = compute_kind_drive_raster_blocks_pub(
                    &all_ch_refs,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    (kvw, kvh),
                    6,
                    true,
                )?;
                Ok((vt_b, drv_b, kind_b, kind_vt_b, kind_drv_b))
            })?
        }
    };

    let size_area_ratio: Vec<f64> = size_table_dbu
        .iter()
        .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
        .collect();

    type EncNodeOut = (
        usize,
        Option<(usize, usize, usize, usize, Vec<u8>)>,
        Vec<(u16, u16, Vec<u8>, usize, Option<(Vec<u8>, usize)>)>,
    );
    let enc_nodes: Vec<EncNodeOut> = pool.install(|| -> Result<Vec<EncNodeOut>, String> {
        by_node
            .into_par_iter()
            .enumerate()
            .filter(|(_, m)| !m.is_empty())
            .map(|(gnid, cmap)| {
                let mut sorted_chunks: Vec<(u16, u16, CellChunkBuf)> =
                    cmap.into_iter().map(|((cx, cy), b)| (cx, cy, b)).collect();
                sorted_chunks.sort_unstable_by_key(|&(cx, cy, _)| (cy, cx));

                let cov_in: Vec<(i32, i32, &[u16], &[u16], &[u16])> = sorted_chunks
                    .iter()
                    .map(|(cx, cy, b)| {
                        (
                            *cx as i32,
                            *cy as i32,
                            b.xs.as_slice(),
                            b.ys.as_slice(),
                            b.sids.as_slice(),
                        )
                    })
                    .collect();
                let cov = compute_node_coverage_pub(
                    &cov_in,
                    die_bbox_dbu,
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    &size_table_dbu,
                    &size_area_ratio,
                    (rw, rh),
                    6,
                    true,
                )?;

                let sub_enc: Result<Vec<Vec<_>>, String> = sorted_chunks
                    .par_iter()
                    .map(|(cx, cy, b)| {
                        let n = b.xs.len();
                        let mut out = Vec::new();
                        let mut start = 0usize;
                        while start < n {
                            let end = (start + MAX_CHUNK_CELLS_PER_BLOCK).min(n);
                            let a_opt = if b.attrs.len() == n {
                                Some(&b.attrs[start..end])
                            } else {
                                None
                            };
                            if include_pin_pack && b.pin_tids.len() == n {
                                let (cb, pb, plen) = encode_chunk_cell_and_pins_pub(
                                    &b.xs[start..end],
                                    &b.ys[start..end],
                                    &b.sids[start..end],
                                    a_opt,
                                    &b.pin_tids[start..end],
                                    &b.pin_orients[start..end],
                                    6,
                                )?;
                                out.push((*cx, *cy, cb, end - start, Some((pb, plen))));
                            } else {
                                let cb = encode_chunk_cell_only_pub(
                                    &b.xs[start..end],
                                    &b.ys[start..end],
                                    &b.sids[start..end],
                                    a_opt,
                                    6,
                                )?;
                                out.push((*cx, *cy, cb, end - start, None));
                            }
                            start = end;
                        }
                        Ok(out)
                    })
                    .collect();
                Ok((gnid, cov, sub_enc?.into_iter().flatten().collect()))
            })
            .collect()
    })?;

    let mut cell_blk_items: Vec<(String, String, Vec<u8>)> = Vec::new();
    let mut cell_blk_meta: Vec<(u8, usize, u16, u16, usize, (usize, usize, usize, usize))> =
        Vec::new();
    let mut pin_blk_items: Vec<(String, String, Vec<u8>)> = Vec::new();
    let mut pin_blk_meta: Vec<(usize, u16, u16, usize)> = Vec::new();
    let mut pin_uncomp_total = 0usize;

    let mut vt_channels: Vec<String> = Vec::with_capacity(vt_raw_blocks.len());
    for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in vt_raw_blocks.into_iter().enumerate() {
        cell_blk_items.push((
            "__vt_raster__".to_string(),
            format!("vt:{ch_name}"),
            cbytes,
        ));
        cell_blk_meta.push((2u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
        vt_channels.push(ch_name);
    }
    let mut drive_channels: Vec<String> = Vec::with_capacity(drive_raw_blocks.len());
    for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in drive_raw_blocks.into_iter().enumerate() {
        cell_blk_items.push((
            "__drive_raster__".to_string(),
            format!("drv:{ch_name}"),
            cbytes,
        ));
        cell_blk_meta.push((3u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
        drive_channels.push(ch_name);
    }
    let mut kind_channels: Vec<String> = Vec::with_capacity(kind_raw_blocks.len());
    for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in kind_raw_blocks.into_iter().enumerate() {
        cell_blk_items.push((
            "__kind_raster__".to_string(),
            format!("kind:{ch_name}"),
            cbytes,
        ));
        cell_blk_meta.push((4u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
        kind_channels.push(ch_name);
    }
    let mut kind_vt_channels: Vec<String> = Vec::with_capacity(kind_vt_raw_blocks.len());
    for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in kind_vt_raw_blocks.into_iter().enumerate() {
        cell_blk_items.push((
            "__kind_vt_raster__".to_string(),
            format!("kvt:{ch_name}"),
            cbytes,
        ));
        cell_blk_meta.push((5u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
        kind_vt_channels.push(ch_name);
    }
    let mut kind_drive_channels: Vec<String> = Vec::with_capacity(kind_drive_raw_blocks.len());
    for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in kind_drive_raw_blocks.into_iter().enumerate() {
        cell_blk_items.push((
            "__kind_drive_raster__".to_string(),
            format!("kdrv:{ch_name}"),
            cbytes,
        ));
        cell_blk_meta.push((6u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
        kind_drive_channels.push(ch_name);
    }

    for (gnid, cov_opt, chunks) in enc_nodes {
        let npath = &ordered_paths[gnid];
        if let Some((bx, by, bw, bh, cbytes)) = cov_opt {
            cell_blk_items.push((npath.clone(), format!("cov:{npath}"), cbytes));
            cell_blk_meta.push((1u8, gnid, 0, 0, 0, (bx, by, bw, bh)));
        }
        for (sub_i, (cx, cy, cbytes, cnt, pin_opt)) in chunks.into_iter().enumerate() {
            let bkey = if sub_i == 0 {
                format!("{npath}:{cx}:{cy}")
            } else {
                format!("{npath}:{cx}:{cy}:{sub_i}")
            };
            cell_blk_items.push((npath.clone(), bkey.clone(), cbytes));
            cell_blk_meta.push((0u8, gnid, cx, cy, cnt, (0, 0, 0, 0)));
            if let Some((pbytes, praw_len)) = pin_opt {
                pin_uncomp_total += praw_len;
                pin_blk_items.push((npath.clone(), bkey, pbytes));
                pin_blk_meta.push((gnid, cx, cy, cnt));
            }
        }
    }

    let (cell_locs, cell_parts) = pool.install(|| {
        pack_blocks_into_cdc_parts(&cell_blk_items, b"DAFPCELL", 3, 2, 4096)
    });
    let mut cov_blocks = Vec::new();
    let mut vt_blocks_out = Vec::new();
    let mut drive_blocks_out = Vec::new();
    let mut kind_blocks_out = Vec::new();
    let mut kind_vt_blocks_out = Vec::new();
    let mut kind_drive_blocks_out = Vec::new();
    let mut chunk_entries = Vec::new();
    for ((kind_tag, idx_id, cx, cy, cnt, (bx, by, bw, bh)), (pno, off, blen)) in
        cell_blk_meta.into_iter().zip(cell_locs.into_iter())
    {
        if kind_tag == 6 {
            kind_drive_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else if kind_tag == 5 {
            kind_vt_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else if kind_tag == 4 {
            kind_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else if kind_tag == 3 {
            drive_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else if kind_tag == 2 {
            vt_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else if kind_tag == 1 {
            cov_blocks.push((idx_id, pno, off, blen, bx, by, bw, bh));
        } else {
            chunk_entries.push((idx_id, cx, cy, pno, off, blen, cnt));
        }
    }
    let vt_raster_out = if !vt_channels.is_empty() {
        Some(((vw, vh), vt_pixel_um, vt_channels, vt_blocks_out))
    } else {
        None
    };
    let drive_raster_out = if !drive_channels.is_empty() {
        Some(((vw, vh), vt_pixel_um, drive_channels, drive_blocks_out))
    } else {
        None
    };
    let kind_raster_out = if !kind_channels.is_empty() {
        Some(((rw, rh), pixel_um, kind_channels, kind_blocks_out))
    } else {
        None
    };
    let kind_vt_raster_out = if !kind_vt_channels.is_empty() {
        Some(((kvw, kvh), kvt_pixel_um, kind_vt_channels, kind_vt_blocks_out))
    } else {
        None
    };
    let kind_drive_raster_out = if !kind_drive_channels.is_empty() {
        Some(((kvw, kvh), kvt_pixel_um, kind_drive_channels, kind_drive_blocks_out))
    } else {
        None
    };

    let (pin_locs, pin_parts_raw) = if !pin_blk_items.is_empty() {
        pool.install(|| pack_blocks_into_cdc_parts(&pin_blk_items, b"DAFPPIN1", 1, 2, 4095))
    } else {
        (Vec::new(), Vec::new())
    };
    let pin_chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)> = pin_blk_meta
        .into_iter()
        .zip(pin_locs.into_iter())
        .map(|((gnid, cx, cy, cnt), (pno, off, blen))| (gnid, cx, cy, pno + 1, off, blen, cnt))
        .collect();
    let pin_parts: Vec<(usize, Vec<u8>, String)> = pin_parts_raw
        .into_iter()
        .map(|(pno, f, s)| (pno + 1, f, s))
        .collect();

    Ok(Some(CellPackBuiltRs {
        format_version: 3,
        size_table_dbu,
        nodes: nodes_out,
        raster: (rw, rh),
        pixel_um,
        cov_blocks,
        vt_raster: vt_raster_out,
        drive_raster: drive_raster_out,
        kind_raster: kind_raster_out,
        kind_vt_raster: kind_vt_raster_out,
        kind_drive_raster: kind_drive_raster_out,
        chunk_entries,
        parts: cell_parts,
        total_cells,
        total_area: (total_area * 100.0).round() / 100.0,
        total_ff,
        total_lat,
        total_ff_area: (total_ff_area * 100.0).round() / 100.0,
        total_lat_area: (total_lat_area * 100.0).round() / 100.0,
        total_clk,
        total_clk_area: (total_clk_area * 100.0).round() / 100.0,
        pin_chunk_entries,
        pin_parts,
        pin_mapped_cells,
        pin_uncompressed_bytes: pin_uncomp_total,
    }))
}

pub(super) fn build_cell_name_pack(
    shards: &[CompShard],
    pool: &ThreadPool,
    sep_str: &str,
) -> Result<Option<NamePackBuiltRs>, String> {
    let mut parent_map: FxHashMap<String, Vec<(usize, Vec<u8>)>> = FxHashMap::default();
    for (w_idx, sh) in shards.iter().enumerate() {
        for raw_pb in sh.name_parents.keys() {
            let clean_p = if raw_pb.is_empty() {
                String::new()
            } else {
                let cb = unescape_def_bytes(raw_pb);
                let s = String::from_utf8_lossy(&cb);
                trim_sep(&s, sep_str).to_string()
            };
            parent_map
                .entry(clean_p)
                .or_default()
                .push((w_idx, raw_pb.clone()));
        }
    }
    let mut sorted_parents: Vec<String> = parent_map.keys().cloned().collect();
    sorted_parents.sort();
    let total_parents = sorted_parents.len();

    type SortedParentRun = (String, Vec<Vec<u8>>, Vec<u16>, Vec<u16>, Vec<u8>);
    let sorted_runs: Vec<SortedParentRun> = pool.install(|| {
        sorted_parents
            .par_iter()
            .filter_map(|p_str| {
                let srcs = &parent_map[p_str];
                let total_n: usize = srcs
                    .iter()
                    .map(|(wi, raw_k)| shards[*wi].name_parents[raw_k].leaves.len())
                    .sum();
                if total_n == 0 {
                    return None;
                }
                let mut items: Vec<(Vec<u8>, u16, u16, u8)> = Vec::with_capacity(total_n);
                for (wi, raw_k) in srcs {
                    let pb = &shards[*wi].name_parents[raw_k];
                    for i in 0..pb.leaves.len() {
                        items.push((
                            unescape_def_bytes(&pb.leaves[i]),
                            pb.xs[i],
                            pb.ys[i],
                            pb.kinds[i],
                        ));
                    }
                }
                if items.len() > 1 {
                    items.sort_unstable();
                }
                let mut leaves = Vec::with_capacity(items.len());
                let mut xs = Vec::with_capacity(items.len());
                let mut ys = Vec::with_capacity(items.len());
                let mut kinds = Vec::with_capacity(items.len());
                for (l, x, y, k) in items {
                    leaves.push(l);
                    xs.push(x);
                    ys.push(y);
                    kinds.push(k);
                }
                Some((p_str.clone(), leaves, xs, ys, kinds))
            })
            .collect()
    });

    struct NameBlockSpec {
        runs: Vec<(usize, usize, usize)>, // (run_idx, start_leaf, end_leaf)
        first_p: String,
        first_l: String,
        last_p: String,
        last_l: String,
    }
    let mut block_specs: Vec<NameBlockSpec> = Vec::new();
    let mut cur_runs: Vec<(usize, usize, usize)> = Vec::new();
    let mut cur_cells = 0usize;
    let mut cur_raw = 0usize;

    let flush_name_blk = |cur_runs: &mut Vec<(usize, usize, usize)>,
                          cur_cells: &mut usize,
                          cur_raw: &mut usize,
                          specs: &mut Vec<NameBlockSpec>| {
        if cur_runs.is_empty() {
            return;
        }
        let (r0, s0, _) = cur_runs[0];
        let (rl, _, el) = cur_runs[cur_runs.len() - 1];
        let fp = sorted_runs[r0].0.chars().take(1024).collect();
        let fl = String::from_utf8_lossy(&sorted_runs[r0].1[s0])
            .chars()
            .take(1024)
            .collect();
        let lp = sorted_runs[rl].0.chars().take(1024).collect();
        let ll = String::from_utf8_lossy(&sorted_runs[rl].1[el - 1])
            .chars()
            .take(1024)
            .collect();
        specs.push(NameBlockSpec {
            runs: std::mem::take(cur_runs),
            first_p: fp,
            first_l: fl,
            last_p: lp,
            last_l: ll,
        });
        *cur_cells = 0;
        *cur_raw = 0;
    };

    for (ridx, (p_str, leaves, _, _, _)) in sorted_runs.iter().enumerate() {
        let n = leaves.len();
        let run_raw: usize = p_str.len() + 8 + leaves.iter().map(|l| l.len() + 10).sum::<usize>();
        if !cur_runs.is_empty() {
            let hit_hard = cur_cells + n > NAME_CDC_MAX_CELLS
                || cur_runs.len() >= NAME_CDC_MAX_PARENTS
                || cur_raw + run_raw > NAME_CDC_MAX_RAW;
            let hit_cdc = should_cut_cdc_masked(
                p_str.as_bytes(),
                cur_raw,
                NAME_CDC_MIN_RAW,
                NAME_CDC_TARGET_RAW,
                NAME_CDC_MAX_RAW,
                0x3F,
                0x0F,
            );
            if hit_hard || hit_cdc {
                flush_name_blk(&mut cur_runs, &mut cur_cells, &mut cur_raw, &mut block_specs);
            }
        }

        if n <= NAME_CDC_MAX_CELLS && run_raw <= NAME_CDC_MAX_RAW {
            cur_runs.push((ridx, 0, n));
            cur_cells += n;
            cur_raw += run_raw;
        } else {
            let mut l_start = 0usize;
            let mut acc_cells = 0usize;
            let mut acc_raw = p_str.len() + 8;
            for li in 0..n {
                let lsz = leaves[li].len() + 10;
                if acc_cells > 0
                    && (acc_cells >= NAME_CDC_MAX_CELLS
                        || acc_raw + lsz > NAME_CDC_MAX_RAW
                        || should_cut_cdc_item(
                            &leaves[li],
                            acc_cells,
                            2048,
                            8192,
                            NAME_CDC_MAX_CELLS,
                        ))
                {
                    cur_runs.push((ridx, l_start, li));
                    flush_name_blk(&mut cur_runs, &mut cur_cells, &mut cur_raw, &mut block_specs);
                    l_start = li;
                    acc_cells = 0;
                    acc_raw = p_str.len() + 8;
                }
                acc_cells += 1;
                acc_raw += lsz;
            }
            if l_start < n {
                cur_runs.push((ridx, l_start, n));
                cur_cells += n - l_start;
                cur_raw += acc_raw;
            }
        }
    }
    flush_name_blk(&mut cur_runs, &mut cur_cells, &mut cur_raw, &mut block_specs);

    // Parallel encode all CDC name blocks via shared `cell_pack_rs::encode_one_cell_name_block`!
    let enc_blks: Vec<EncodedCellNameBlock> =
        pool.install(|| -> Result<Vec<EncodedCellNameBlock>, String> {
            block_specs
                .par_iter()
                .map(|spec| {
                    let n_parents = spec.runs.len();
                    let n_cells: usize = spec.runs.iter().map(|&(_, s, e)| e - s).sum();
                    encode_one_cell_name_block(
                        spec.runs.iter().map(|&(ridx, s, e)| {
                            let (ref p_str, ref leaves, ref xs, ref ys, ref kinds) =
                                sorted_runs[ridx];
                            (
                                p_str.as_bytes(),
                                &leaves[s..e],
                                NameCoordSlice::U16(&xs[s..e]),
                                NameCoordSlice::U16(&ys[s..e]),
                                &kinds[s..e],
                            )
                        }),
                        n_parents,
                        n_cells,
                        6,
                    )
                })
                .collect()
        })?;

    let (name_locs, mut name_parts): (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) =
        if enc_blks.len() <= 2048 {
            let parts: Vec<(usize, Vec<u8>, String)> = pool.install(|| {
                enc_blks
                    .par_iter()
                    .enumerate()
                    .map(|(pno, (comp, _, _, _, _, _))| {
                        let framed = pack_dafp_frame(b"DAFPNAME", 1, 2, comp);
                        let sha = sha256_hex(&framed);
                        (pno, framed, sha)
                    })
                    .collect()
            });
            let locs = enc_blks
                .iter()
                .enumerate()
                .map(|(pno, (comp, _, _, _, _, _))| (pno, 0usize, comp.len()))
                .collect();
            (locs, parts)
        } else {
            let items: Vec<(String, String, Vec<u8>)> = block_specs
                .iter()
                .zip(enc_blks.iter())
                .map(|(sp, eb)| {
                    (
                        sp.first_p.clone(),
                        format!("{}:{}", sp.first_p, sp.first_l),
                        eb.0.clone(),
                    )
                })
                .collect();
            pool.install(|| pack_blocks_into_cdc_parts(&items, b"DAFPNAME", 1, 2, 4095))
        };

    let parent_stats: Vec<(String, u32, u32, u32, u16, u16, u16, u16)> = pool.install(|| {
        sorted_runs
            .par_iter()
            .filter_map(|(p_str, leaves, xs, ys, kinds)| {
                let n = leaves.len();
                if n == 0 {
                    return None;
                }
                let mut ff_c = 0u32;
                let mut lat_c = 0u32;
                let mut x0 = u16::MAX;
                let mut y0 = u16::MAX;
                let mut x1 = 0u16;
                let mut y1 = 0u16;
                for i in 0..n {
                    let kv = kinds[i] & 3;
                    if kv == 1 {
                        ff_c += 1;
                    } else if kv == 2 {
                        lat_c += 1;
                    }
                    let xv = xs[i];
                    let yv = ys[i];
                    if xv < x0 {
                        x0 = xv;
                    }
                    if xv > x1 {
                        x1 = xv;
                    }
                    if yv < y0 {
                        y0 = yv;
                    }
                    if yv > y1 {
                        y1 = yv;
                    }
                }
                Some((p_str.clone(), n as u32, ff_c, lat_c, x0, y0, x1, y1))
            })
            .collect()
    });
    let hier_tree_ref = if name_parts.len() < 4096 {
        if let Some((ht_comp, ht_raw_len, ht_nodes, ht_max_depth)) =
            encode_cell_name_hier_tree_pub(&parent_stats, sep_str, 6)?
        {
            let pno = name_parts.len();
            let blen = ht_comp.len();
            let framed = pack_dafp_frame(b"DAFPNAME", 1, 2, &ht_comp);
            let sha = sha256_hex(&framed);
            name_parts.push((pno, framed, sha));
            Some((pno, 0usize, blen, ht_nodes, ht_max_depth, ht_raw_len))
        } else {
            None
        }
    } else {
        None
    };

    let mut tot_cells = 0usize;
    let mut tot_ff = 0usize;
    let mut tot_lat = 0usize;
    let mut tot_uncomp = 0usize;
    let mut blk_refs = Vec::with_capacity(block_specs.len());
    for ((sp, (_, rlen, nc, ffc, latc, bbq)), (pno, off, blen)) in block_specs
        .into_iter()
        .zip(enc_blks.into_iter())
        .zip(name_locs.into_iter())
    {
        tot_cells += nc;
        tot_ff += ffc;
        tot_lat += latc;
        tot_uncomp += rlen;
        blk_refs.push((
            pno, off, blen, nc, ffc, latc, sp.first_p, sp.first_l, sp.last_p, sp.last_l, bbq,
        ));
    }

    if tot_cells > 0 {
        Ok(Some(NamePackBuiltRs {
            blocks: blk_refs,
            parts: name_parts,
            hier_tree: hier_tree_ref,
            total_cells: tot_cells,
            total_ff: tot_ff,
            total_lat: tot_lat,
            total_parents,
            uncompressed_bytes: tot_uncomp,
        }))
    } else {
        Ok(None)
    }
}

pub(super) fn build_pmk_pack(
    shards: &[CompShard],
    pool: &ThreadPool,
    die_bbox_dbu: (i64, i64, i64, i64),
    dbu: f64,
    seed_pmk_sizes_um: &[(f64, f64)],
    sep_b: &[u8],
) -> Result<Option<PmkPackBuiltRs>, String> {
    let mut all_pmk: Vec<&PmkRecRs> = Vec::new();
    for sh in shards {
        for r in &sh.pmk_records {
            all_pmk.push(r);
        }
    }
    if all_pmk.is_empty() {
        return Ok(None);
    }
    let (die_x0_i, die_y0_i, die_x1_i, die_y1_i) = die_bbox_dbu;
    let x0_um = (die_x0_i as f64) / dbu;
    let y0_um = (die_y0_i as f64) / dbu;
    let x1_um = (die_x1_i as f64) / dbu;
    let y1_um = (die_y1_i as f64) / dbu;

    let mut size_table_um: Vec<(f64, f64)> = Vec::new();
    let mut size_map_um: FxHashMap<(u64, u64), u16> = FxHashMap::default();
    for &(w, h) in seed_pmk_sizes_um {
        let rw = round4(w.max(1e-4));
        let rh = round4(h.max(1e-4));
        let key = (rw.to_bits(), rh.to_bits());
        if size_table_um.len() < 65_535 && !size_map_um.contains_key(&key) {
            let id = size_table_um.len() as u16;
            size_map_um.insert(key, id);
            size_table_um.push((rw, rh));
        }
    }

    let mut type_counts = [0usize; 8];
    let mut type_areas = [0.0f64; 8];
    let mut type_bboxes: [Option<(f64, f64, f64, f64)>; 8] = [None; 8];
    let mut extra_pmk_sizes: Vec<(f64, f64)> = Vec::new();
    let mut seen_extra_pmk: FxHashSet<(u64, u64)> = FxHashSet::default();
    for r in &all_pmk {
        let rw = round4(r.w_um.max(1e-4));
        let rh = round4(r.h_um.max(1e-4));
        let key = (rw.to_bits(), rh.to_bits());
        if !size_map_um.contains_key(&key) && seen_extra_pmk.insert(key) {
            extra_pmk_sizes.push((rw, rh));
        }
    }
    extra_pmk_sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    for (rw, rh) in extra_pmk_sizes {
        if size_table_um.len() < 65_535 {
            let id = size_table_um.len() as u16;
            size_map_um.insert((rw.to_bits(), rh.to_bits()), id);
            size_table_um.push((rw, rh));
        }
    }

    let sep_single = if sep_b.len() == 1 { Some(sep_b[0]) } else { None };
    let mut norm: Vec<(Vec<u8>, Vec<u8>, u16, u16, u16, u8)> = Vec::with_capacity(all_pmk.len());
    for r in all_pmk {
        let c = r.pmk_code as usize;
        if c == 0 || c >= 8 {
            continue;
        }
        let rw = round4(r.w_um.max(1e-4));
        let rh = round4(r.h_um.max(1e-4));
        let sid = size_map_um
            .get(&(rw.to_bits(), rh.to_bits()))
            .copied()
            .unwrap_or(0);
        let xq = quantize_coord_u16(r.x_um, x0_um, x1_um);
        let yq = quantize_coord_u16(r.y_um, y0_um, y1_um);
        type_counts[c] += 1;
        type_areas[c] += r.w_um * r.h_um;
        let bx1 = r.x_um + r.w_um;
        let by1 = r.y_um + r.h_um;
        type_bboxes[c] = Some(match type_bboxes[c] {
            None => (r.x_um, r.y_um, bx1, by1),
            Some((a0, b0, a1, b1)) => (a0.min(r.x_um), b0.min(r.y_um), a1.max(bx1), b1.max(by1)),
        });
        let last_sep = if let Some(sb) = sep_single {
            memchr::memrchr(sb, &r.inst_b)
        } else {
            memmem::rfind(&r.inst_b, sep_b)
        };
        let (pb, lb) = match last_sep {
            Some(ls) if ls > 0 && ls + sep_b.len() < r.inst_b.len() => {
                (r.inst_b[..ls].to_vec(), r.inst_b[ls + sep_b.len()..].to_vec())
            }
            _ => (Vec::new(), r.inst_b.clone()),
        };
        norm.push((pb, lb, xq, yq, sid, r.pmk_code));
    }
    norm.sort_unstable();
    let total_pmk_cells = norm.len();

    let mut pmk_blk_ranges: Vec<(usize, usize)> = Vec::new();
    let mut cur_start = 0usize;
    let mut cur_parents = 0usize;
    let mut cur_raw = 12usize;
    let mut prev_parent: Option<&[u8]> = None;
    for i in 0..norm.len() {
        let pb = norm[i].0.as_slice();
        let new_parent = prev_parent != Some(pb);
        let est = norm[i].1.len() + 13 + if new_parent { pb.len() + 2 } else { 0 };
        let cur_len = i - cur_start;
        if cur_len > 0 {
            let hit_hard = cur_len >= PMK_CDC_MAX_CELLS
                || (new_parent && cur_parents >= PMK_CDC_MAX_PARENTS)
                || cur_raw + est > PMK_CDC_MAX_RAW;
            let hit_cdc = new_parent
                && should_cut_cdc_masked(
                    pb,
                    cur_raw,
                    PMK_CDC_MIN_RAW,
                    PMK_CDC_TARGET_RAW,
                    PMK_CDC_MAX_RAW,
                    0x1F,
                    0x07,
                );
            if hit_hard || hit_cdc {
                pmk_blk_ranges.push((cur_start, i));
                cur_start = i;
                cur_parents = 0;
                cur_raw = 12;
                prev_parent = None;
            }
        }
        if prev_parent != Some(pb) {
            cur_parents += 1;
            prev_parent = Some(pb);
        }
        cur_raw += est;
    }
    if cur_start < norm.len() {
        pmk_blk_ranges.push((cur_start, norm.len()));
    }

    // Parallel encode PMK blocks via shared `pack_encoders::encode_pmk_raw_block`!
    type EncPmk = (Vec<u8>, usize, usize, [usize; 8], (u16, u16, u16, u16), Vec<u8>);
    let enc_pmk: Vec<EncPmk> = pool.install(|| -> Result<Vec<EncPmk>, String> {
        pmk_blk_ranges
            .par_iter()
            .map(|&(s, e)| {
                let n_cells = e - s;
                let mut parents: Vec<&[u8]> = Vec::new();
                let mut pmap: FxHashMap<&[u8], u16> = FxHashMap::default();
                let mut pids_le: Vec<u8> = Vec::with_capacity(n_cells * 2);
                let mut xs_le: Vec<u8> = Vec::with_capacity(n_cells * 2);
                let mut ys_le: Vec<u8> = Vec::with_capacity(n_cells * 2);
                let mut sids_le: Vec<u8> = Vec::with_capacity(n_cells * 2);
                let mut kinds: Vec<u8> = Vec::with_capacity(n_cells);
                let mut kcounts = [0usize; 8];
                let mut min_x = u16::MAX;
                let mut min_y = u16::MAX;
                let mut max_x = 0u16;
                let mut max_y = 0u16;
                for row in &norm[s..e] {
                    let pb = row.0.as_slice();
                    let pid = if let Some(&id) = pmap.get(pb) {
                        id
                    } else {
                        let id = parents.len() as u16;
                        parents.push(pb);
                        pmap.insert(pb, id);
                        id
                    };
                    pids_le.extend_from_slice(&pid.to_le_bytes());
                    xs_le.extend_from_slice(&row.2.to_le_bytes());
                    ys_le.extend_from_slice(&row.3.to_le_bytes());
                    sids_le.extend_from_slice(&row.4.to_le_bytes());
                    kinds.push(row.5);
                    kcounts[row.5 as usize] += 1;
                    if row.2 < min_x {
                        min_x = row.2;
                    }
                    if row.2 > max_x {
                        max_x = row.2;
                    }
                    if row.3 < min_y {
                        min_y = row.3;
                    }
                    if row.3 > max_y {
                        max_y = row.3;
                    }
                }
                let (comp, raw_len) = encode_pmk_raw_block(
                    parents.iter().copied(),
                    parents.len(),
                    &pids_le,
                    norm[s..e].iter().map(|row| row.1.as_slice()),
                    n_cells,
                    &xs_le,
                    &ys_le,
                    &sids_le,
                    &kinds,
                    true,
                    6,
                )?;
                Ok((
                    comp,
                    raw_len,
                    n_cells,
                    kcounts,
                    (min_x, min_y, max_x, max_y),
                    norm[s].0.clone(),
                ))
            })
            .collect()
    })?;

    let (pmk_locs, pmk_parts): (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) =
        if enc_pmk.len() <= 512 {
            let parts = pool.install(|| {
                enc_pmk
                    .par_iter()
                    .enumerate()
                    .map(|(pno, ep)| {
                        let framed = pack_dafp_frame(b"DAFPPMK1", 1, 2, &ep.0);
                        let sha = sha256_hex(&framed);
                        (pno, framed, sha)
                    })
                    .collect()
            });
            let locs = enc_pmk
                .iter()
                .enumerate()
                .map(|(pno, ep)| (pno, 0usize, ep.0.len()))
                .collect();
            (locs, parts)
        } else {
            let items: Vec<(String, String, Vec<u8>)> = enc_pmk
                .iter()
                .enumerate()
                .map(|(i, ep)| {
                    let k = String::from_utf8_lossy(&ep.5).into_owned();
                    (k.clone(), format!("{k}:{i}"), ep.0.clone())
                })
                .collect();
            pool.install(|| pack_blocks_into_cdc_parts(&items, b"DAFPPMK1", 1, 2, 1024))
        };

    let mut pmk_uncomp = 0usize;
    let mut pmk_blocks = Vec::with_capacity(enc_pmk.len());
    for (ep, (pno, off, blen)) in enc_pmk.into_iter().zip(pmk_locs.into_iter()) {
        pmk_uncomp += ep.1;
        pmk_blocks.push((pno, off, blen, ep.2, ep.3, ep.4));
    }
    Ok(Some(PmkPackBuiltRs {
        size_table_um,
        type_counts,
        type_areas,
        type_bboxes,
        blocks: pmk_blocks,
        parts: pmk_parts,
        total_cells: total_pmk_cells,
        uncompressed_bytes: pmk_uncomp,
    }))
}
