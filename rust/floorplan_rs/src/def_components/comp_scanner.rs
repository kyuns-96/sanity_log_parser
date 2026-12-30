use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::fs::File;
use std::path::Path;

use crate::util::{
    build_pool, eq_ignore_ascii_case, inst_hash64, parse_i64_ascii, parse_orient_code_b, round3,
    split_mmap_semicolon_ranges, stream_def_gz_section_chunks, strip_def_comments_and_quotes,
    trim_ascii,
};

use super::pack_builders::{
    build_cell_and_pin_pack, build_cell_name_pack, build_pmk_pack, CellPackBuiltRs,
    NamePackBuiltRs, PmkPackBuiltRs,
};
use super::{
    CELL_PACK_KIND_SHIFT, CELL_PACK_SIZE_MASK, CHUNK_GRID_SIZE, MAX_MOD_SAMPLES, MAX_NODE_DEPTH,
    MAX_SIZE_TABLE_V2, MODULE_TILE_COUNT, MODULE_TILE_GRID,
};

/// Fast SIMD case-insensitive substring check for `tessent_mbist`.
#[inline]
fn contains_tessent_mbist_ci(hay: &[u8]) -> bool {
    const NEEDLE: &[u8] = b"TESSENT_MBIST";
    if hay.len() < NEEDLE.len() {
        return false;
    }
    let mut pos = 9usize; // index of 'B' inside "TESSENT_MBIST" (rare byte -> fast SIMD skip)
    while let Some(rel) = memchr::memchr2(b'b', b'B', &hay[pos..]) {
        let idx = pos + rel;
        if idx + 4 <= hay.len() && eq_ignore_ascii_case(&hay[idx - 9..idx + 4], NEEDLE) {
            return true;
        }
        pos = idx + 1;
    }
    false
}

#[derive(Clone, Copy)]
pub(super) struct StdMasterInfo {
    pub(super) w_um: f64,
    pub(super) h_um: f64,
    pub(super) area: f64,
    pub(super) mcode: u32,
    pub(super) vt: u8,
    pub(super) kind: u8,
    pub(super) drv: u32,
    pub(super) pmk: u8,
    pub(super) w_dbu: i64,
    pub(super) h_dbu: i64,
    pub(super) pin_tid: u16,
}

pub(super) struct ModAccRs {
    pub(super) count: usize,
    pub(super) area: f64,
    pub(super) sum_ix: i64,
    pub(super) sum_iy: i64,
    pub(super) ixs: Vec<i64>,
    pub(super) iys: Vec<i64>,
    pub(super) tiles: Vec<f64>,
}

impl ModAccRs {
    pub(super) fn new() -> Self {
        Self {
            count: 0,
            area: 0.0,
            sum_ix: 0,
            sum_iy: 0,
            ixs: Vec::new(),
            iys: Vec::new(),
            tiles: vec![0.0; MODULE_TILE_COUNT],
        }
    }

    pub(super) fn merge_from(&mut self, other: &ModAccRs) {
        let n1 = self.count;
        let n2 = other.count;
        let total = n1 + n2;
        self.count = total;
        self.area += other.area;
        self.sum_ix += other.sum_ix;
        self.sum_iy += other.sum_iy;
        if total <= MAX_MOD_SAMPLES {
            self.ixs.extend_from_slice(&other.ixs);
            self.iys.extend_from_slice(&other.iys);
        } else if !other.ixs.is_empty() {
            let mut target1 = if n1 > 0 {
                ((MAX_MOD_SAMPLES as f64) * (n1 as f64 / total as f64))
                    .round()
                    .max(1.0) as usize
            } else {
                0
            }
            .min(self.ixs.len());
            let target2 = other.ixs.len().min(MAX_MOD_SAMPLES.saturating_sub(target1));
            if target1 + target2 < MAX_MOD_SAMPLES && self.ixs.len() > target1 {
                target1 = self.ixs.len().min(MAX_MOD_SAMPLES.saturating_sub(target2));
            }
            if target1 < self.ixs.len() {
                let step1 = if target1 > 0 {
                    self.ixs.len() as f64 / target1 as f64
                } else {
                    1.0
                };
                let mut new_x = Vec::with_capacity(target1 + target2);
                let mut new_y = Vec::with_capacity(target1 + target2);
                for i in 0..target1 {
                    let idx = ((i as f64) * step1) as usize;
                    new_x.push(self.ixs[idx]);
                    new_y.push(self.iys[idx]);
                }
                self.ixs = new_x;
                self.iys = new_y;
            }
            if target2 < other.ixs.len() {
                let step2 = if target2 > 0 {
                    other.ixs.len() as f64 / target2 as f64
                } else {
                    1.0
                };
                for i in 0..target2 {
                    let idx = ((i as f64) * step2) as usize;
                    self.ixs.push(other.ixs[idx]);
                    self.iys.push(other.iys[idx]);
                }
            } else {
                self.ixs.extend_from_slice(&other.ixs);
                self.iys.extend_from_slice(&other.iys);
            }
        }
        for i in 0..MODULE_TILE_COUNT {
            let v = other.tiles[i];
            if v != 0.0 {
                self.tiles[i] += v;
            }
        }
    }
}

pub(super) struct CellChunkBuf {
    pub(super) xs: Vec<u16>,
    pub(super) ys: Vec<u16>,
    pub(super) sids: Vec<u16>,
    pub(super) attrs: Vec<u8>,
    pub(super) pin_tids: Vec<u16>,
    pub(super) pin_orients: Vec<u8>,
}

pub(super) struct NameParentBuf {
    pub(super) leaves: Vec<Vec<u8>>,
    pub(super) xs: Vec<u16>,
    pub(super) ys: Vec<u16>,
    pub(super) kinds: Vec<u8>,
}

pub(super) struct PmkRecRs {
    pub(super) pmk_code: u8,
    pub(super) inst_b: Vec<u8>,
    pub(super) x_um: f64,
    pub(super) y_um: f64,
    pub(super) w_um: f64,
    pub(super) h_um: f64,
}

pub(super) struct CompShard {
    pub(super) std_count: usize,
    pub(super) std_area: f64,
    pub(super) ignored_count: usize,
    pub(super) ff_count: usize,
    pub(super) lat_count: usize,
    pub(super) clk_count: usize,
    pub(super) ff_area: f64,
    pub(super) lat_area: f64,
    pub(super) clk_area: f64,
    pub(super) kind_vt_areas: [[f64; 9]; 4],
    pub(super) kind_drv_areas: [[f64; 5]; 4],
    pub(super) density: Vec<f64>,
    pub(super) vt: [Vec<f64>; 8],
    pub(super) drv: [Vec<f64>; 8],
    pub(super) mod_accs: FxHashMap<Vec<u8>, ModAccRs>,
    pub(super) macro_stmts: Vec<Vec<u8>>,
    pub(super) unknown_masters: FxHashSet<Vec<u8>>,
    pub(super) controller_cells: Vec<(Vec<u8>, String, String)>,
    pub(super) seq_hashes: Vec<i64>,
    pub(super) exc_hashes: Vec<i64>,
    pub(super) exc_pids: Vec<u32>,
    // Cell pack & Pin pack
    pub(super) size_map: FxHashMap<(i64, i64), u16>,
    pub(super) size_list: Vec<(i64, i64)>,
    pub(super) node_map: FxHashMap<Vec<u8>, u32>,
    pub(super) node_keys: Vec<Vec<u8>>,
    pub(super) node_counts: Vec<usize>,
    pub(super) node_areas: Vec<f64>,
    pub(super) node_ff_counts: Vec<usize>,
    pub(super) node_lat_counts: Vec<usize>,
    pub(super) node_clk_counts: Vec<usize>,
    pub(super) node_ff_areas: Vec<f64>,
    pub(super) node_lat_areas: Vec<f64>,
    pub(super) node_clk_areas: Vec<f64>,
    pub(super) chunks: FxHashMap<(u32, u16, u16), CellChunkBuf>,
    // Cell name pack
    pub(super) name_parents: FxHashMap<Vec<u8>, NameParentBuf>,
    // PMK pack
    pub(super) pmk_records: Vec<PmkRecRs>,
}

impl CompShard {
    fn new(grid_len: usize, seed_sizes: &[(i64, i64)]) -> Self {
        let mut size_map = FxHashMap::default();
        let mut size_list = Vec::with_capacity(seed_sizes.len() + 64);
        for &(w, h) in seed_sizes {
            if size_list.len() < MAX_SIZE_TABLE_V2 && !size_map.contains_key(&(w, h)) {
                let id = size_list.len() as u16;
                size_map.insert((w, h), id);
                size_list.push((w, h));
            }
        }
        Self {
            std_count: 0,
            std_area: 0.0,
            ignored_count: 0,
            ff_count: 0,
            lat_count: 0,
            clk_count: 0,
            ff_area: 0.0,
            lat_area: 0.0,
            clk_area: 0.0,
            kind_vt_areas: [[0.0; 9]; 4],
            kind_drv_areas: [[0.0; 5]; 4],
            density: vec![0.0; grid_len],
            vt: std::array::from_fn(|_| vec![0.0; grid_len]),
            drv: std::array::from_fn(|_| vec![0.0; grid_len]),
            mod_accs: FxHashMap::default(),
            macro_stmts: Vec::new(),
            unknown_masters: FxHashSet::default(),
            controller_cells: Vec::new(),
            seq_hashes: Vec::new(),
            exc_hashes: Vec::new(),
            exc_pids: Vec::new(),
            size_map,
            size_list,
            node_map: FxHashMap::default(),
            node_keys: Vec::new(),
            node_counts: Vec::new(),
            node_areas: Vec::new(),
            node_ff_counts: Vec::new(),
            node_lat_counts: Vec::new(),
            node_clk_counts: Vec::new(),
            node_ff_areas: Vec::new(),
            node_lat_areas: Vec::new(),
            node_clk_areas: Vec::new(),
            chunks: FxHashMap::default(),
            name_parents: FxHashMap::default(),
            pmk_records: Vec::new(),
        }
    }

    #[inline]
    fn get_or_add_size(&mut self, w_dbu: i64, h_dbu: i64) -> u16 {
        if let Some(&id) = self.size_map.get(&(w_dbu, h_dbu)) {
            return id;
        }
        if self.size_list.len() < MAX_SIZE_TABLE_V2 {
            let id = self.size_list.len() as u16;
            self.size_map.insert((w_dbu, h_dbu), id);
            self.size_list.push((w_dbu, h_dbu));
            id
        } else {
            0
        }
    }
}

/// Match `^(.*_rtl_tessent_mbist_c(\d+)_controller_inst)(?:<sep>|$)` case-insensitively on clean instance bytes.
fn match_tessent_mbist_ctrl(clean_inst: &[u8], sep_b: &[u8]) -> Option<(Vec<u8>, String)> {
    let lower = clean_inst.to_ascii_lowercase();
    let marker = b"_rtl_tessent_mbist_c";
    let mpos = memmem::find(&lower, marker)?;
    let digit_start = mpos + marker.len();
    let mut d = digit_start;
    while d < lower.len() && lower[d].is_ascii_digit() {
        d += 1;
    }
    if d == digit_start {
        return None;
    }
    let suffix = b"_controller_inst";
    if d + suffix.len() > lower.len() || &lower[d..d + suffix.len()] != suffix {
        return None;
    }
    let ctrl_end = d + suffix.len();
    if ctrl_end < clean_inst.len() && !clean_inst[ctrl_end..].starts_with(sep_b) {
        return None;
    }
    let cnum = String::from_utf8_lossy(&clean_inst[digit_start..d]).into_owned();
    Some((clean_inst[..ctrl_end].to_vec(), cnum))
}

#[inline]
fn parse_std_placement_fast(rest: &[u8]) -> Option<(i64, i64, u8)> {
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &rest[pos..]) {
        let mut p = pos + rel + 1;
        while p < rest.len() && rest[p].is_ascii_whitespace() {
            p += 1;
        }
        let ks = p;
        while p < rest.len() && rest[p].is_ascii_alphabetic() {
            p += 1;
        }
        let kw = &rest[ks..p];
        if eq_ignore_ascii_case(kw, b"PLACED")
            || eq_ignore_ascii_case(kw, b"FIXED")
            || eq_ignore_ascii_case(kw, b"COVER")
        {
            while p < rest.len() && rest[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < rest.len() && rest[p] == b'(' {
                p += 1;
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let xs = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' {
                    p += 1;
                }
                let ix = parse_i64_ascii(&rest[xs..p])?;
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let ys = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' {
                    p += 1;
                }
                let iy = parse_i64_ascii(&rest[ys..p])?;
                while p < rest.len() && rest[p] != b')' {
                    p += 1;
                }
                if p < rest.len() {
                    p += 1;
                }
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let os = p;
                while p < rest.len() && rest[p].is_ascii_alphabetic() {
                    p += 1;
                }
                let ocode = parse_orient_code_b(&rest[os..p]);
                return Some((ix, iy, ocode));
            }
        }
        pos = pos + rel + 1;
    }
    None
}

struct CompScanCtx<'a> {
    master_std: &'a FxHashMap<Vec<u8>, StdMasterInfo>,
    master_macro: &'a FxHashSet<Vec<u8>>,
    master_ignore: &'a FxHashSet<Vec<u8>>,
    exact_macros: &'a FxHashSet<Vec<u8>>,
    bist_insts: &'a FxHashSet<Vec<u8>>,
    ignored_prefixes: &'a [Vec<u8>],
    bist_ctrl_prefixes: &'a [(Vec<u8>, Vec<u8>)],
    dbu: f64,
    die_x0_i: i64,
    die_y0_i: i64,
    inv_span_x_grid: f64,
    inv_span_y_grid: f64,
    inv_span_x_tile: f64,
    inv_span_y_tile: f64,
    inv_span_x_name: f64,
    inv_span_y_name: f64,
    chunk_span_x: i64,
    chunk_span_y: i64,
    pos_quantum: i64,
    grid_size: usize,
    sep_b: &'a [u8],
    cell_hier_depth: usize,
    include_cell_pack: bool,
    include_cell_name_pack: bool,
    include_pin_pack: bool,
    include_pmk_pack: bool,
    auto_detect_bist: bool,
}

#[inline]
fn ensure_clean<'a>(raw: &[u8], buf: &'a mut Vec<u8>, ready: &mut bool) -> &'a [u8] {
    if !*ready {
        buf.clear();
        if memchr::memchr(b'\\', raw).is_none() {
            buf.extend_from_slice(raw);
        } else {
            for &b in raw {
                if b != b'\\' {
                    buf.push(b);
                }
            }
        }
        *ready = true;
    }
    buf.as_slice()
}

fn process_comp_slice(slice_raw: &[u8], ctx: &CompScanCtx<'_>, shard: &mut CompShard) {
    let cleaned = strip_def_comments_and_quotes(slice_raw);
    let block: &[u8] = &cleaned;
    let check_mbist = ctx.auto_detect_bist && contains_tessent_mbist_ci(block);
    let has_bist = !ctx.bist_insts.is_empty();
    let has_exact = !ctx.exact_macros.is_empty();
    let has_ignored_pfx = !ctx.ignored_prefixes.is_empty();
    let has_bist_ctrl_pfx = !ctx.bist_ctrl_prefixes.is_empty();
    let grid_m1 = (ctx.grid_size as i64) - 1;
    let sep_len = ctx.sep_b.len().max(1);
    let sep_single = if sep_len == 1 { Some(ctx.sep_b[0]) } else { None };

    let mut pos = 0usize;
    let blen = block.len();
    let mut clean_buf: Vec<u8> = Vec::with_capacity(256);

    while pos < blen {
        let semi = memchr::memchr(b';', &block[pos..blen])
            .map(|r| pos + r)
            .unwrap_or(blen);
        let st_s = trim_ascii(&block[pos..semi]);
        pos = if semi < blen { semi + 1 } else { blen };
        if st_s.len() < 5 || st_s[0] != b'-' || st_s[1] > 32 {
            continue;
        }
        let mut p = 2usize;
        while p < st_s.len() && st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let inst_s = p;
        while p < st_s.len() && !st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let raw_inst_b = &st_s[inst_s..p];
        if raw_inst_b.is_empty() {
            continue;
        }
        while p < st_s.len() && st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let mast_s = p;
        while p < st_s.len() && !st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let master_b = &st_s[mast_s..p];
        if master_b.is_empty() {
            continue;
        }
        let rest_b = &st_s[p..];

        let std_info = ctx.master_std.get(master_b);
        let is_known_macro = std_info.is_none() && ctx.master_macro.contains(master_b);
        let is_known_ignore =
            std_info.is_none() && !is_known_macro && ctx.master_ignore.contains(master_b);

        if std_info.is_none() && !is_known_macro && !is_known_ignore {
            shard.unknown_masters.insert(master_b.to_vec());
            continue;
        }

        if is_known_ignore && !has_bist && !has_exact {
            shard.ignored_count += 1;
            continue;
        }

        let mut clean_ready = false;

        let mut bist_ctrl_node_b: Option<Vec<u8>> = None;
        if check_mbist && !is_known_ignore && contains_tessent_mbist_ci(raw_inst_b) {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            if let Some((ctrl_path, cnum)) = match_tessent_mbist_ctrl(ci, ctx.sep_b) {
                let ctrl_str = String::from_utf8_lossy(&ctrl_path).into_owned();
                shard
                    .controller_cells
                    .push((ci.to_vec(), ctrl_str, cnum));
                let sep_cnt = if let Some(sb) = sep_single {
                    ctrl_path.iter().filter(|&&b| b == sb).count()
                } else {
                    memmem::find_iter(&ctrl_path, ctx.sep_b).count()
                };
                if sep_cnt + 1 <= MAX_NODE_DEPTH {
                    bist_ctrl_node_b = Some(ctrl_path);
                }
            }
        }
        if bist_ctrl_node_b.is_none() && has_bist_ctrl_pfx && !is_known_ignore {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            for (cp, cp_sep) in ctx.bist_ctrl_prefixes {
                if ci == cp.as_slice() || ci.starts_with(cp_sep.as_slice()) {
                    bist_ctrl_node_b = Some(cp.clone());
                    break;
                }
            }
        }

        let bist_hit = if has_bist {
            ctx.bist_insts.contains(raw_inst_b)
                || (memchr::memchr(b'\\', raw_inst_b).is_some()
                    && ctx
                        .bist_insts
                        .contains(ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready)))
        } else {
            false
        };
        let exact_hit = if has_exact {
            ctx.exact_macros.contains(raw_inst_b)
                || (memchr::memchr(b'\\', raw_inst_b).is_some()
                    && ctx
                        .exact_macros
                        .contains(ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready)))
        } else {
            false
        };

        if is_known_macro || bist_hit || exact_hit {
            if shard.macro_stmts.len() < 4000 {
                shard.macro_stmts.push(st_s.to_vec());
            }
            continue;
        }

        if is_known_ignore {
            shard.ignored_count += 1;
            continue;
        }

        let info = *std_info.unwrap();
        if ctx.auto_detect_bist && info.mcode != 0 {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            let ih = inst_hash64(ci);
            if (info.mcode & 1) != 0 {
                shard.seq_hashes.push(ih);
            }
            if info.mcode >= 2 {
                shard.exc_hashes.push(ih);
                shard.exc_pids.push((info.mcode >> 1) - 1);
            }
        }

        if has_ignored_pfx {
            let matched = ctx
                .ignored_prefixes
                .iter()
                .any(|pfx| raw_inst_b.starts_with(pfx.as_slice()))
                || (memchr::memchr(b'\\', raw_inst_b).is_some() && {
                    let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
                    ctx.ignored_prefixes
                        .iter()
                        .any(|pfx| ci.starts_with(pfx.as_slice()))
                });
            if matched {
                shard.ignored_count += 1;
                continue;
            }
        }

        let Some((ix, iy, orient_code)) = parse_std_placement_fast(rest_b) else {
            continue;
        };
        let orient_rot = matches!(orient_code, 2 | 3 | 6 | 7);

        shard.std_count += 1;
        shard.std_area += info.area;
        let is_clk_cell = (info.drv & 8) != 0;
        let kind_bucket: usize = if info.kind == 1 {
            shard.ff_count += 1;
            shard.ff_area += info.area;
            1
        } else if info.kind == 2 {
            shard.lat_count += 1;
            shard.lat_area += info.area;
            2
        } else if is_clk_cell {
            shard.clk_count += 1;
            shard.clk_area += info.area;
            3
        } else {
            0
        };
        let vt_idx = if info.vt <= 8 { info.vt as usize } else { 0 };
        shard.kind_vt_areas[kind_bucket][vt_idx] += info.area;
        let drv_cls_k = info.drv & 3;
        let drv_idx: usize = if drv_cls_k == 3 && (info.drv & 4) != 0 {
            4
        } else {
            (drv_cls_k as usize).min(4)
        };
        shard.kind_drv_areas[kind_bucket][drv_idx] += info.area;

        if ctx.include_pmk_pack && info.pmk > 0 && info.pmk < 8 {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            let (pw, ph) = if orient_rot {
                (info.h_um, info.w_um)
            } else {
                (info.w_um, info.h_um)
            };
            shard.pmk_records.push(PmkRecRs {
                pmk_code: info.pmk,
                inst_b: ci.to_vec(),
                x_um: (ix as f64) / ctx.dbu,
                y_um: (iy as f64) / ctx.dbu,
                w_um: pw,
                h_um: ph,
            });
        }

        let gx = ((((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_grid) as i64).clamp(0, grid_m1)
            as usize;
        let gy = ((((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_grid) as i64).clamp(0, grid_m1)
            as usize;
        let t_idx = gy * ctx.grid_size + gx;
        shard.density[t_idx] += info.area;
        if info.vt >= 1 && info.vt <= 8 {
            shard.vt[(info.vt - 1) as usize][t_idx] += info.area;
        }
        if info.drv != 0 {
            let drv_cls = info.drv & 3;
            if drv_cls == 1 {
                shard.drv[0][t_idx] += info.area;
            } else if drv_cls == 2 {
                shard.drv[1][t_idx] += info.area;
            } else if drv_cls == 3 {
                shard.drv[2][t_idx] += info.area;
            }
            if (info.drv & 4) != 0 {
                shard.drv[3][t_idx] += info.area;
            }
            let x10 = info.drv >> 4;
            if x10 > 0 {
                shard.drv[4][t_idx] += info.area * (x10 as f64);
            }
            if (info.drv & 8) == 0 {
                shard.drv[5][t_idx] += info.area;
                if drv_cls == 3 {
                    shard.drv[6][t_idx] += info.area;
                }
                if (info.drv & 4) != 0 {
                    shard.drv[7][t_idx] += info.area;
                }
            }
        }

        let s1 = if let Some(sb) = sep_single {
            memchr::memchr(sb, raw_inst_b)
        } else {
            memmem::find(raw_inst_b, ctx.sep_b)
        };

        if ctx.include_cell_pack {
            let cp_node_slice: &[u8] = if let Some(ref bcn) = bist_ctrl_node_b {
                bcn.as_slice()
            } else if let Some(first_sep) = s1 {
                if first_sep == 0 {
                    b"(top)"
                } else {
                    let mut d_found = 1usize;
                    let mut p_sep = first_sep;
                    while d_found < ctx.cell_hier_depth {
                        let next_sep = if let Some(sb) = sep_single {
                            memchr::memchr(sb, &raw_inst_b[p_sep + 1..]).map(|r| p_sep + 1 + r)
                        } else {
                            memmem::find(&raw_inst_b[p_sep + sep_len..], ctx.sep_b)
                                .map(|r| p_sep + sep_len + r)
                        };
                        match next_sep {
                            Some(ns) => {
                                p_sep = ns;
                                d_found += 1;
                            }
                            None => break,
                        }
                    }
                    &raw_inst_b[..p_sep]
                }
            } else {
                b"(top)"
            };

            let dx_rel = ix - ctx.die_x0_i;
            let dy_rel = iy - ctx.die_y0_i;
            let (cx, x_q) = if dx_rel <= 0 {
                (0u16, 0u16)
            } else {
                let c = dx_rel / ctx.chunk_span_x;
                if c >= CHUNK_GRID_SIZE {
                    ((CHUNK_GRID_SIZE - 1) as u16, 65535u16)
                } else {
                    let q = ((dx_rel - c * ctx.chunk_span_x) + (ctx.pos_quantum >> 1))
                        / ctx.pos_quantum;
                    (c as u16, q.min(65535) as u16)
                }
            };
            let (cy, y_q) = if dy_rel <= 0 {
                (0u16, 0u16)
            } else {
                let c = dy_rel / ctx.chunk_span_y;
                if c >= CHUNK_GRID_SIZE {
                    ((CHUNK_GRID_SIZE - 1) as u16, 65535u16)
                } else {
                    let q = ((dy_rel - c * ctx.chunk_span_y) + (ctx.pos_quantum >> 1))
                        / ctx.pos_quantum;
                    (c as u16, q.min(65535) as u16)
                }
            };

            let (sw_dbu, sh_dbu) = if orient_rot {
                (info.h_dbu, info.w_dbu)
            } else {
                (info.w_dbu, info.h_dbu)
            };
            let sid = shard.get_or_add_size(sw_dbu, sh_dbu);
            let packed_sid =
                (((info.kind as u16) & 3) << CELL_PACK_KIND_SHIFT) | (sid & CELL_PACK_SIZE_MASK);

            let nid = if let Some(&id) = shard.node_map.get(cp_node_slice) {
                let idx = id as usize;
                shard.node_counts[idx] += 1;
                shard.node_areas[idx] += info.area;
                if kind_bucket == 1 {
                    shard.node_ff_counts[idx] += 1;
                    shard.node_ff_areas[idx] += info.area;
                } else if kind_bucket == 2 {
                    shard.node_lat_counts[idx] += 1;
                    shard.node_lat_areas[idx] += info.area;
                } else if kind_bucket == 3 {
                    shard.node_clk_counts[idx] += 1;
                    shard.node_clk_areas[idx] += info.area;
                }
                id
            } else {
                let id = shard.node_keys.len() as u32;
                shard.node_map.insert(cp_node_slice.to_vec(), id);
                shard.node_keys.push(cp_node_slice.to_vec());
                shard.node_counts.push(1);
                shard.node_areas.push(info.area);
                shard.node_ff_counts.push(if kind_bucket == 1 { 1 } else { 0 });
                shard.node_lat_counts.push(if kind_bucket == 2 { 1 } else { 0 });
                shard.node_clk_counts.push(if kind_bucket == 3 { 1 } else { 0 });
                shard.node_ff_areas.push(if kind_bucket == 1 { info.area } else { 0.0 });
                shard.node_lat_areas.push(if kind_bucket == 2 { info.area } else { 0.0 });
                shard.node_clk_areas.push(if kind_bucket == 3 { info.area } else { 0.0 });
                id
            };

            let drv_cls = info.drv & 3;
            let drive_code: u8 = if drv_cls == 3 && (info.drv & 4) != 0 {
                4u8
            } else {
                drv_cls as u8
            };
            let clk_bit: u8 = if (info.drv & 8) != 0 { 0x80u8 } else { 0u8 };
            let cell_attr: u8 = clk_bit | ((drive_code & 0x07) << 4) | (info.vt & 0x0F);

            let cbuf = shard
                .chunks
                .entry((nid, cx, cy))
                .or_insert_with(|| CellChunkBuf {
                    xs: Vec::new(),
                    ys: Vec::new(),
                    sids: Vec::new(),
                    attrs: Vec::new(),
                    pin_tids: Vec::new(),
                    pin_orients: Vec::new(),
                });
            cbuf.xs.push(x_q);
            cbuf.ys.push(y_q);
            cbuf.sids.push(packed_sid);
            cbuf.attrs.push(cell_attr);
            if ctx.include_pin_pack {
                cbuf.pin_tids.push(info.pin_tid);
                cbuf.pin_orients.push(orient_code & 7);
            }
        }

        if ctx.include_cell_name_pack {
            let nx_q = (((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_name + 0.5)
                .clamp(0.0, 65535.0) as u16;
            let ny_q = (((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_name + 0.5)
                .clamp(0.0, 65535.0) as u16;
            let last_sep = if let Some(sb) = sep_single {
                memchr::memrchr(sb, raw_inst_b)
            } else {
                memmem::rfind(raw_inst_b, ctx.sep_b)
            };
            let (p_b, l_b) = match last_sep {
                Some(ls) if ls > 0 && ls + sep_len < raw_inst_b.len() => {
                    (&raw_inst_b[..ls], &raw_inst_b[ls + sep_len..])
                }
                _ => (&b""[..], raw_inst_b),
            };
            let pb = shard
                .name_parents
                .entry(p_b.to_vec())
                .or_insert_with(|| NameParentBuf {
                    leaves: Vec::new(),
                    xs: Vec::new(),
                    ys: Vec::new(),
                    kinds: Vec::new(),
                });
            pb.leaves.push(l_b.to_vec());
            pb.xs.push(nx_q);
            pb.ys.push(ny_q);
            pb.kinds.push(info.kind);
        }

        if bist_ctrl_node_b.is_some() || s1.map(|v| v > 0).unwrap_or(false) {
            let prefix_slice: &[u8] = if let Some(ref bcn) = bist_ctrl_node_b {
                bcn.as_slice()
            } else {
                let first_sep = s1.unwrap();
                let s2 = if let Some(sb) = sep_single {
                    memchr::memchr(sb, &raw_inst_b[first_sep + 1..]).map(|r| first_sep + 1 + r)
                } else {
                    memmem::find(&raw_inst_b[first_sep + sep_len..], ctx.sep_b)
                        .map(|r| first_sep + sep_len + r)
                };
                match s2 {
                    Some(pos2) if pos2 > 0 => &raw_inst_b[..pos2],
                    _ => &raw_inst_b[..first_sep],
                }
            };
            let acc_opt = if let Some(acc) = shard.mod_accs.get_mut(prefix_slice) {
                Some(acc)
            } else if shard.mod_accs.len() < 600
                || (bist_ctrl_node_b.is_some() && shard.mod_accs.len() < 1000)
            {
                shard
                    .mod_accs
                    .insert(prefix_slice.to_vec(), ModAccRs::new());
                shard.mod_accs.get_mut(prefix_slice)
            } else {
                None
            };
            if let Some(acc) = acc_opt {
                acc.count += 1;
                acc.area += info.area;
                acc.sum_ix += ix;
                acc.sum_iy += iy;
                if acc.count <= MAX_MOD_SAMPLES {
                    acc.ixs.push(ix);
                    acc.iys.push(iy);
                } else {
                    let h = ((acc.count as u64).wrapping_mul(2654435761)) & 0xFFFF_FFFF;
                    let r = (((h ^ (h >> 16)) * (acc.count as u64)) >> 32) as usize;
                    if r < MAX_MOD_SAMPLES {
                        acc.ixs[r] = ix;
                        acc.iys[r] = iy;
                    }
                }
                let tx = ((((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_tile) as i64)
                    .clamp(0, 63) as usize;
                let ty = ((((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_tile) as i64)
                    .clamp(0, 63) as usize;
                acc.tiles[(ty << 6) | tx] += info.area;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    comp_ranges,
    master_std_in,
    master_macro_in,
    master_ignore_in,
    exact_macros_in,
    bist_insts_in,
    ignored_prefixes_in,
    bist_ctrl_prefixes_in,
    dbu,
    die_bbox_dbu,
    grid_size,
    sep_b,
    cell_hier_depth,
    include_cell_pack,
    include_cell_name_pack,
    include_pin_pack,
    include_pmk_pack,
    auto_detect_bist,
    seed_size_table_dbu,
    preserved_paths_in,
    seed_pmk_sizes_um,
    num_threads
))]
pub fn scan_def_components_rs<'py>(
    py: Python<'py>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    master_std_in: HashMap<Vec<u8>, (f64, f64, f64, u32, u8, u8, u32, u8, u16)>,
    master_macro_in: Vec<Vec<u8>>,
    master_ignore_in: Vec<Vec<u8>>,
    exact_macros_in: Vec<Vec<u8>>,
    bist_insts_in: Vec<Vec<u8>>,
    ignored_prefixes_in: Vec<Vec<u8>>,
    bist_ctrl_prefixes_in: Vec<(Vec<u8>, Vec<u8>)>,
    dbu: f64,
    die_bbox_dbu: (i64, i64, i64, i64),
    grid_size: usize,
    sep_b: Vec<u8>,
    cell_hier_depth: usize,
    include_cell_pack: bool,
    include_cell_name_pack: bool,
    include_pin_pack: bool,
    include_pmk_pack: bool,
    auto_detect_bist: bool,
    seed_size_table_dbu: Vec<(i64, i64)>,
    preserved_paths_in: Vec<String>,
    seed_pmk_sizes_um: Vec<(f64, f64)>,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let (die_x0_i, die_y0_i, die_x1_i, die_y1_i) = die_bbox_dbu;
    let dx_i = (die_x1_i - die_x0_i).max(1);
    let dy_i = (die_y1_i - die_y0_i).max(1);
    let chunk_span_x = ((dx_i + CHUNK_GRID_SIZE - 1) / CHUNK_GRID_SIZE).max(1);
    let chunk_span_y = ((dy_i + CHUNK_GRID_SIZE - 1) / CHUNK_GRID_SIZE).max(1);
    let max_span = chunk_span_x.max(chunk_span_y);
    let pos_quantum = ((max_span + 65534) / 65535).max(1);
    let grid_len = grid_size * grid_size;
    let sep_str = String::from_utf8_lossy(&sep_b).into_owned();

    let mut master_std: FxHashMap<Vec<u8>, StdMasterInfo> = FxHashMap::default();
    master_std.reserve(master_std_in.len());
    for (k, (w_um, h_um, area, mcode, vt, kind, drv, pmk, pin_tid)) in master_std_in {
        master_std.insert(
            k,
            StdMasterInfo {
                w_um,
                h_um,
                area,
                mcode,
                vt,
                kind,
                drv,
                pmk,
                w_dbu: (w_um * dbu).round().max(1.0) as i64,
                h_dbu: (h_um * dbu).round().max(1.0) as i64,
                pin_tid,
            },
        );
    }
    let master_macro: FxHashSet<Vec<u8>> = master_macro_in.into_iter().collect();
    let master_ignore: FxHashSet<Vec<u8>> = master_ignore_in.into_iter().collect();
    let exact_macros: FxHashSet<Vec<u8>> = exact_macros_in.into_iter().collect();
    let bist_insts: FxHashSet<Vec<u8>> = bist_insts_in.into_iter().collect();

    let ctx = CompScanCtx {
        master_std: &master_std,
        master_macro: &master_macro,
        master_ignore: &master_ignore,
        exact_macros: &exact_macros,
        bist_insts: &bist_insts,
        ignored_prefixes: &ignored_prefixes_in,
        bist_ctrl_prefixes: &bist_ctrl_prefixes_in,
        dbu,
        die_x0_i,
        die_y0_i,
        inv_span_x_grid: (grid_size as f64) / (dx_i as f64),
        inv_span_y_grid: (grid_size as f64) / (dy_i as f64),
        inv_span_x_tile: (MODULE_TILE_GRID as f64) / (dx_i as f64),
        inv_span_y_tile: (MODULE_TILE_GRID as f64) / (dy_i as f64),
        inv_span_x_name: 65535.0 / (dx_i as f64),
        inv_span_y_name: 65535.0 / (dy_i as f64),
        chunk_span_x,
        chunk_span_y,
        pos_quantum,
        grid_size,
        sep_b: &sep_b,
        cell_hier_depth,
        include_cell_pack,
        include_cell_name_pack,
        include_pin_pack,
        include_pmk_pack,
        auto_detect_bist,
    };

    let n_threads = num_threads.max(1).min(32);

    struct FullScanOut {
        unknown_masters: Vec<Vec<u8>>,
        std_count: usize,
        std_area: f64,
        ignored_count: usize,
        ff_count: usize,
        lat_count: usize,
        clk_count: usize,
        ff_area: f64,
        lat_area: f64,
        clk_area: f64,
        kind_vt_areas: [[f64; 9]; 4],
        kind_drv_areas: [[f64; 5]; 4],
        density: Vec<f64>,
        vt: [Vec<f64>; 8],
        drv: [Vec<f64>; 8],
        mod_accs: Vec<(Vec<u8>, usize, f64, i64, i64, Vec<i64>, Vec<i64>, Vec<f64>)>,
        macro_stmts: Vec<Vec<u8>>,
        controller_cells: Vec<(Vec<u8>, String, String)>,
        seq_hashes: Vec<i64>,
        exc_hashes: Vec<i64>,
        exc_pids: Vec<u32>,
        cell_pack: Option<CellPackBuiltRs>,
        name_pack: Option<NamePackBuiltRs>,
        pmk_pack: Option<PmkPackBuiltRs>,
    }

    let result = py
        .allow_threads(|| -> Result<FullScanOut, String> {
            let pool = build_pool(n_threads)?;
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");

            let shards: Vec<CompShard> = if !is_gz && !comp_ranges.is_empty() {
                let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                let meta = file.metadata().map_err(|e| e.to_string())?;
                if meta.len() == 0 {
                    Vec::new()
                } else {
                    let mmap =
                        unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                    let data: &[u8] = &mmap;
                    let total: usize = comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                    let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                        n_threads * 2
                    } else {
                        1
                    };
                    let sub_ranges = split_mmap_semicolon_ranges(
                        data,
                        &comp_ranges,
                        target_slices,
                        (total / target_slices.max(1)).max(256 * 1024),
                    );
                    pool.install(|| {
                        sub_ranges
                            .par_iter()
                            .map(|&(s, e)| {
                                let mut sh = CompShard::new(grid_len, &seed_size_table_dbu);
                                process_comp_slice(&data[s..e], &ctx, &mut sh);
                                sh
                            })
                            .collect()
                    })
                }
            } else {
                let mut blocks: Vec<Vec<u8>> = Vec::new();
                stream_def_gz_section_chunks(
                    Path::new(&def_path),
                    b"COMPONENTS",
                    4 * 1024 * 1024,
                    |blk| {
                        blocks.push(blk.to_vec());
                        Ok(())
                    },
                )?;
                pool.install(|| {
                    blocks
                        .par_iter()
                        .map(|blk| {
                            let mut sh = CompShard::new(grid_len, &seed_size_table_dbu);
                            process_comp_slice(blk, &ctx, &mut sh);
                            sh
                        })
                        .collect()
                })
            };

            let mut unknown_set: FxHashSet<Vec<u8>> = FxHashSet::default();
            for sh in &shards {
                for um in &sh.unknown_masters {
                    unknown_set.insert(um.clone());
                }
            }
            if !unknown_set.is_empty() {
                let mut unknown_vec: Vec<Vec<u8>> = unknown_set.into_iter().collect();
                unknown_vec.sort();
                return Ok(FullScanOut {
                    unknown_masters: unknown_vec,
                    std_count: 0,
                    std_area: 0.0,
                    ignored_count: 0,
                    ff_count: 0,
                    lat_count: 0,
                    clk_count: 0,
                    ff_area: 0.0,
                    lat_area: 0.0,
                    clk_area: 0.0,
                    kind_vt_areas: [[0.0; 9]; 4],
                    kind_drv_areas: [[0.0; 5]; 4],
                    density: vec![],
                    vt: std::array::from_fn(|_| vec![]),
                    drv: std::array::from_fn(|_| vec![]),
                    mod_accs: vec![],
                    macro_stmts: vec![],
                    controller_cells: vec![],
                    seq_hashes: vec![],
                    exc_hashes: vec![],
                    exc_pids: vec![],
                    cell_pack: None,
                    name_pack: None,
                    pmk_pack: None,
                });
            }

            let mut std_count = 0usize;
            let mut std_area = 0.0f64;
            let mut ignored_count = 0usize;
            let mut ff_count = 0usize;
            let mut lat_count = 0usize;
            let mut clk_count = 0usize;
            let mut ff_area = 0.0f64;
            let mut lat_area = 0.0f64;
            let mut clk_area = 0.0f64;
            let mut kind_vt_areas = [[0.0f64; 9]; 4];
            let mut kind_drv_areas = [[0.0f64; 5]; 4];
            let mut density = vec![0.0f64; grid_len];
            let mut vt: [Vec<f64>; 8] = std::array::from_fn(|_| vec![0.0f64; grid_len]);
            let mut drv: [Vec<f64>; 8] = std::array::from_fn(|_| vec![0.0f64; grid_len]);
            let mut merged_mods: FxHashMap<Vec<u8>, ModAccRs> = FxHashMap::default();
            let mut macro_stmts: Vec<Vec<u8>> = Vec::new();
            let mut controller_cells: Vec<(Vec<u8>, String, String)> = Vec::new();
            let mut seq_hashes: Vec<i64> = Vec::new();
            let mut exc_hashes: Vec<i64> = Vec::new();
            let mut exc_pids: Vec<u32> = Vec::new();

            for sh in &shards {
                std_count += sh.std_count;
                std_area += sh.std_area;
                ignored_count += sh.ignored_count;
                ff_count += sh.ff_count;
                lat_count += sh.lat_count;
                clk_count += sh.clk_count;
                ff_area += sh.ff_area;
                lat_area += sh.lat_area;
                clk_area += sh.clk_area;
                for kb in 0..4 {
                    for v in 0..9 {
                        kind_vt_areas[kb][v] += sh.kind_vt_areas[kb][v];
                    }
                    for d in 0..5 {
                        kind_drv_areas[kb][d] += sh.kind_drv_areas[kb][d];
                    }
                }
                for i in 0..grid_len {
                    density[i] += sh.density[i];
                }
                for k in 0..8 {
                    for i in 0..grid_len {
                        vt[k][i] += sh.vt[k][i];
                        drv[k][i] += sh.drv[k][i];
                    }
                }
                for (mk, ma) in &sh.mod_accs {
                    if let Some(dst) = merged_mods.get_mut(mk) {
                        dst.merge_from(ma);
                    } else {
                        let mut cp = ModAccRs::new();
                        cp.merge_from(ma);
                        merged_mods.insert(mk.clone(), cp);
                    }
                }
                for ms in &sh.macro_stmts {
                    if macro_stmts.len() < 4000 {
                        macro_stmts.push(ms.clone());
                    }
                }
                controller_cells.extend(sh.controller_cells.iter().cloned());
                seq_hashes.extend_from_slice(&sh.seq_hashes);
                exc_hashes.extend_from_slice(&sh.exc_hashes);
                exc_pids.extend_from_slice(&sh.exc_pids);
            }

            let cell_pack = if include_cell_pack && std_count > 0 {
                build_cell_and_pin_pack(
                    &shards,
                    &pool,
                    &seed_size_table_dbu,
                    &preserved_paths_in,
                    &controller_cells,
                    &sep_str,
                    cell_hier_depth,
                    include_pin_pack,
                    die_bbox_dbu,
                    (dx_i, dy_i),
                    (chunk_span_x, chunk_span_y),
                    pos_quantum,
                    dbu,
                )?
            } else {
                None
            };

            let name_pack = if include_cell_name_pack && std_count > 0 {
                build_cell_name_pack(&shards, &pool, &sep_str)?
            } else {
                None
            };

            let pmk_pack = if include_pmk_pack {
                build_pmk_pack(
                    &shards,
                    &pool,
                    die_bbox_dbu,
                    dbu,
                    &seed_pmk_sizes_um,
                    &sep_b,
                )?
            } else {
                None
            };

            let mod_accs_vec: Vec<_> = merged_mods
                .into_iter()
                .map(|(k, a)| (k, a.count, a.area, a.sum_ix, a.sum_iy, a.ixs, a.iys, a.tiles))
                .collect();

            Ok(FullScanOut {
                unknown_masters: Vec::new(),
                std_count,
                std_area,
                ignored_count,
                ff_count,
                lat_count,
                clk_count,
                ff_area,
                lat_area,
                clk_area,
                kind_vt_areas,
                kind_drv_areas,
                density,
                vt,
                drv,
                mod_accs: mod_accs_vec,
                macro_stmts,
                controller_cells,
                seq_hashes,
                exc_hashes,
                exc_pids,
                cell_pack,
                name_pack,
                pmk_pack,
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    let py_unk = PyList::empty(py);
    for um in result.unknown_masters {
        py_unk.append(PyBytes::new(py, &um))?;
    }
    let has_unknown = !py_unk.is_empty();
    out.set_item("unknown_masters", py_unk)?;
    if has_unknown {
        return Ok(out.unbind());
    }

    out.set_item("std_count", result.std_count)?;
    out.set_item("std_area", result.std_area)?;
    out.set_item("ignored_count", result.ignored_count)?;
    out.set_item("ff_count", result.ff_count)?;
    out.set_item("lat_count", result.lat_count)?;
    out.set_item("clk_count", result.clk_count)?;
    out.set_item("ff_area", result.ff_area)?;
    out.set_item("lat_area", result.lat_area)?;
    out.set_item("clk_area", result.clk_area)?;
    out.set_item(
        "kind_vt_areas",
        result.kind_vt_areas.iter().map(|r| r.to_vec()).collect::<Vec<_>>(),
    )?;
    out.set_item(
        "kind_drv_areas",
        result.kind_drv_areas.iter().map(|r| r.to_vec()).collect::<Vec<_>>(),
    )?;
    out.set_item("density", result.density)?;
    out.set_item("vt", result.vt.to_vec())?;
    out.set_item("drv", result.drv.to_vec())?;

    let py_mods = PyList::empty(py);
    for (k, c, a, sx, sy, ixs, iys, tiles) in result.mod_accs {
        py_mods.append((PyBytes::new(py, &k).unbind(), c, a, sx, sy, ixs, iys, tiles))?;
    }
    out.set_item("mod_accs", py_mods)?;

    let py_macros = PyList::empty(py);
    for ms in result.macro_stmts {
        py_macros.append(PyBytes::new(py, &ms))?;
    }
    out.set_item("macro_stmts", py_macros)?;

    let py_ctrls = PyList::empty(py);
    for (ib, cp, cn) in result.controller_cells {
        py_ctrls.append((PyBytes::new(py, &ib).unbind(), cp, cn))?;
    }
    out.set_item("controller_cells", py_ctrls)?;

    let mut seq_b = Vec::with_capacity(result.seq_hashes.len() * 8);
    for v in &result.seq_hashes {
        seq_b.extend_from_slice(&v.to_le_bytes());
    }
    let mut exc_b = Vec::with_capacity(result.exc_hashes.len() * 8);
    for v in &result.exc_hashes {
        exc_b.extend_from_slice(&v.to_le_bytes());
    }
    let mut pid_b = Vec::with_capacity(result.exc_pids.len() * 4);
    for v in &result.exc_pids {
        pid_b.extend_from_slice(&v.to_le_bytes());
    }
    out.set_item("seq_hashes_bytes", PyBytes::new(py, &seq_b))?;
    out.set_item("exc_hashes_bytes", PyBytes::new(py, &exc_b))?;
    out.set_item("exc_pids_bytes", PyBytes::new(py, &pid_b))?;

    if let Some(cp) = result.cell_pack {
        let d = PyDict::new(py);
        d.set_item("format_version", cp.format_version)?;
        d.set_item("size_table_dbu", cp.size_table_dbu)?;
        let py_nodes = PyList::empty(py);
        for (gid, pgid, nm, pth, dep, cc, ca, ff, lt, ffa, lta, ck, cka) in cp.nodes {
            let tup = pyo3::types::PyTuple::new(
                py,
                [
                    gid.into_pyobject(py)?.into_any(),
                    pgid.into_pyobject(py)?.into_any(),
                    nm.into_pyobject(py)?.into_any(),
                    pth.into_pyobject(py)?.into_any(),
                    dep.into_pyobject(py)?.into_any(),
                    cc.into_pyobject(py)?.into_any(),
                    ca.into_pyobject(py)?.into_any(),
                    ff.into_pyobject(py)?.into_any(),
                    lt.into_pyobject(py)?.into_any(),
                    ffa.into_pyobject(py)?.into_any(),
                    lta.into_pyobject(py)?.into_any(),
                    ck.into_pyobject(py)?.into_any(),
                    cka.into_pyobject(py)?.into_any(),
                ],
            )?;
            py_nodes.append(tup)?;
        }
        d.set_item("nodes", py_nodes)?;
        d.set_item("raster", cp.raster)?;
        d.set_item("pixel_um", cp.pixel_um)?;
        d.set_item("cov_blocks", cp.cov_blocks)?;
        if let Some((vr_dims, vr_px_um, vr_chs, vr_blks)) = cp.vt_raster {
            let vd = PyDict::new(py);
            vd.set_item("raster", vr_dims)?;
            vd.set_item("pixel_um", vr_px_um)?;
            vd.set_item("channels", vr_chs)?;
            vd.set_item("blocks", vr_blks)?;
            d.set_item("vt_raster", vd)?;
        }
        if let Some((dr_dims, dr_px_um, dr_chs, dr_blks)) = cp.drive_raster {
            let dd = PyDict::new(py);
            dd.set_item("raster", dr_dims)?;
            dd.set_item("pixel_um", dr_px_um)?;
            dd.set_item("channels", dr_chs)?;
            dd.set_item("blocks", dr_blks)?;
            d.set_item("drive_raster", dd)?;
        }
        if let Some((kr_dims, kr_px_um, kr_chs, kr_blks)) = cp.kind_raster {
            let kd = PyDict::new(py);
            kd.set_item("raster", kr_dims)?;
            kd.set_item("pixel_um", kr_px_um)?;
            kd.set_item("channels", kr_chs)?;
            kd.set_item("blocks", kr_blks)?;
            d.set_item("kind_raster", kd)?;
        }
        if let Some((kvr_dims, kvr_px_um, kvr_chs, kvr_blks)) = cp.kind_vt_raster {
            let kvd = PyDict::new(py);
            kvd.set_item("raster", kvr_dims)?;
            kvd.set_item("pixel_um", kvr_px_um)?;
            kvd.set_item("channels", kvr_chs)?;
            kvd.set_item("blocks", kvr_blks)?;
            d.set_item("kind_vt_raster", kvd)?;
        }
        if let Some((kdr_dims, kdr_px_um, kdr_chs, kdr_blks)) = cp.kind_drive_raster {
            let kdd = PyDict::new(py);
            kdd.set_item("raster", kdr_dims)?;
            kdd.set_item("pixel_um", kdr_px_um)?;
            kdd.set_item("channels", kdr_chs)?;
            kdd.set_item("blocks", kdr_blks)?;
            d.set_item("kind_drive_raster", kdd)?;
        }
        d.set_item("chunks", cp.chunk_entries)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in cp.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        d.set_item("total_cells", cp.total_cells)?;
        d.set_item("total_area", cp.total_area)?;
        d.set_item("total_ff", cp.total_ff)?;
        d.set_item("total_lat", cp.total_lat)?;
        d.set_item("total_ff_area", cp.total_ff_area)?;
        d.set_item("total_lat_area", cp.total_lat_area)?;
        d.set_item("total_clk", cp.total_clk)?;
        d.set_item("total_clk_area", cp.total_clk_area)?;
        d.set_item("pin_chunks", cp.pin_chunk_entries)?;
        let ppl = PyList::empty(py);
        for (pno, f, s) in cp.pin_parts {
            ppl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("pin_parts", ppl)?;
        d.set_item("pin_mapped_cells", cp.pin_mapped_cells)?;
        d.set_item("pin_uncompressed_bytes", cp.pin_uncompressed_bytes)?;
        out.set_item("cell_pack", d)?;
    }

    if let Some(np) = result.name_pack {
        let d = PyDict::new(py);
        d.set_item("blocks", np.blocks)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in np.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        if let Some(ht) = np.hier_tree {
            d.set_item("hier_tree", ht)?;
        }
        d.set_item("total_cells", np.total_cells)?;
        d.set_item("total_ff", np.total_ff)?;
        d.set_item("total_lat", np.total_lat)?;
        d.set_item("total_parents", np.total_parents)?;
        d.set_item("uncompressed_bytes", np.uncompressed_bytes)?;
        out.set_item("name_pack", d)?;
    }

    if let Some(pmk) = result.pmk_pack {
        let d = PyDict::new(py);
        d.set_item("size_table_um", pmk.size_table_um)?;
        d.set_item("type_counts", pmk.type_counts.to_vec())?;
        d.set_item("type_areas", pmk.type_areas.to_vec())?;
        let bb_list = PyList::empty(py);
        for bbo in pmk.type_bboxes {
            match bbo {
                Some((a0, b0, a1, b1)) => {
                    bb_list.append((round3(a0), round3(b0), round3(a1), round3(b1)))?
                }
                None => bb_list.append(py.None())?,
            }
        }
        d.set_item("type_bboxes", bb_list)?;
        let bl = PyList::empty(py);
        for (pno, off, blen, cnt, kc, bbq) in pmk.blocks {
            bl.append((pno, off, blen, cnt, kc.to_vec(), bbq))?;
        }
        d.set_item("blocks", bl)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in pmk.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        d.set_item("total_cells", pmk.total_cells)?;
        d.set_item("uncompressed_bytes", pmk.uncompressed_bytes)?;
        out.set_item("pmk_pack", d)?;
    }

    Ok(out.unbind())
}
