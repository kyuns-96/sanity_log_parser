//! High-throughput Rust/Rayon spatial STD-cell utilization kernel (`RsStdUtilContext`).
//!
//! Mirrors the Floorplan Review `stdUtilization.ts` Instance Territory STD Utilization algorithm
//! (die/macro/halo/blockage rasterization, separable O(W*H) morphological closing, 8-connected
//! components, automatic outlier exclusion, multi-cluster placeable-area weighted aggregation)
//! so Area/Power hierarchy comparisons can evaluate hundreds of modules per page in milliseconds.

use flate2::read::ZlibDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::io::Read;

const BLOCK_BIT_MACRO: u8 = 1;
const BLOCK_BIT_HALO: u8 = 2;
const BLOCK_BIT_HARD_BLK: u8 = 4;
const BLOCK_BIT_SOFT_BLK: u8 = 8;
const PLACEABLE_EXCLUSION_MASK: u8 = BLOCK_BIT_MACRO | BLOCK_BIT_HALO | BLOCK_BIT_HARD_BLK;
const MAX_COV_BLOCK_BYTES: usize = 4 * 1024 * 1024 + 1;

struct DecodedCovBlock {
    bx: usize,
    by: usize,
    bw: usize,
    bh: usize,
    data: Vec<u8>,
}

struct ModRegion {
    area_um2: f64,
    bins_grid_size: usize,
    is_occ_permille: bool,
    bins: Vec<(usize, usize, u32)>,
}

type UtilTuple = (f64, f64, f64, f64, f64);
type UtilKindTuple = (f64, f64, f64, f64, f64, f64, f64, f64, f64);

/// Detect whether `pts` forms an axis-aligned rectangle `[x0, y0, x1, y1]`.
fn is_axis_aligned_rect(pts: &[(f64, f64)]) -> Option<(f64, f64, f64, f64)> {
    let n = if pts.len() == 5
        && (pts[0].0 - pts[4].0).abs() <= 1e-4
        && (pts[0].1 - pts[4].1).abs() <= 1e-4
    {
        4
    } else {
        pts.len()
    };
    if n != 4 {
        return None;
    }
    let slice = &pts[..4];
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for &(x, y) in slice {
        if x < x0 {
            x0 = x;
        }
        if x > x1 {
            x1 = x;
        }
        if y < y0 {
            y0 = y;
        }
        if y > y1 {
            y1 = y;
        }
    }
    if x1 - x0 <= 1e-6 || y1 - y0 <= 1e-6 {
        return None;
    }
    let mut corners = 0u8;
    for &(x, y) in slice {
        let on_x0 = (x - x0).abs() <= 1e-4;
        let on_x1 = (x - x1).abs() <= 1e-4;
        let on_y0 = (y - y0).abs() <= 1e-4;
        let on_y1 = (y - y1).abs() <= 1e-4;
        if !(on_x0 || on_x1) || !(on_y0 || on_y1) {
            return None;
        }
        let bit = match (on_x1, on_y1) {
            (false, false) => 1u8,
            (true, false) => 2u8,
            (true, true) => 4u8,
            (false, true) => 8u8,
        };
        corners |= bit;
    }
    if corners == 0x0F {
        Some((x0, y0, x1, y1))
    } else {
        None
    }
}

/// Scanline-rasterize one polygon into a bitmask buffer (`target[py * rw + px] |= bit`).
fn rasterize_polygon_into_bits(
    pts: &[(f64, f64)],
    bit: u8,
    target: &mut [u8],
    rw: usize,
    rh: usize,
    die_x0: f64,
    die_y0: f64,
    pix_w: f64,
    pix_h: f64,
) {
    if pts.len() < 3 || rw == 0 || rh == 0 {
        return;
    }
    let inv_pix_w = 1.0 / pix_w;
    let inv_pix_h = 1.0 / pix_h;

    if let Some((rx0, ry0, rx1, ry1)) = is_axis_aligned_rect(pts) {
        let px0_i = ((rx0 - die_x0) * inv_pix_w - 0.5).ceil() as isize;
        let px1_i = ((rx1 - die_x0) * inv_pix_w - 0.5).floor() as isize;
        let py0_i = ((ry0 - die_y0) * inv_pix_h - 0.5).ceil() as isize;
        let py1_i = ((ry1 - die_y0) * inv_pix_h - 0.5).floor() as isize;
        let px0 = px0_i.max(0) as usize;
        let py0 = py0_i.max(0) as usize;
        if px1_i < 0 || py1_i < 0 {
            return;
        }
        let px1 = (px1_i as usize).min(rw - 1);
        let py1 = (py1_i as usize).min(rh - 1);
        if px0 > px1 || py0 > py1 {
            return;
        }
        for py in py0..=py1 {
            let row = py * rw;
            for px in px0..=px1 {
                target[row + px] |= bit;
            }
        }
        return;
    }

    let mut by0 = f64::INFINITY;
    let mut by1 = f64::NEG_INFINITY;
    for &(_, y) in pts {
        if y < by0 {
            by0 = y;
        }
        if y > by1 {
            by1 = y;
        }
    }
    let py0_i = ((by0 - die_y0) * inv_pix_h).floor() as isize;
    let py1_i = ((by1 - die_y0) * inv_pix_h).ceil() as isize;
    if py1_i < 0 {
        return;
    }
    let py0 = py0_i.max(0) as usize;
    let py1 = (py1_i as usize).min(rh - 1);
    if py0 > py1 {
        return;
    }

    let n = pts.len();
    let mut xs: Vec<f64> = Vec::with_capacity(16);
    for py in py0..=py1 {
        let wy = die_y0 + (py as f64 + 0.5) * pix_h;
        xs.clear();
        let mut j = n - 1;
        for i in 0..n {
            let (xi, yi) = pts[i];
            let (xj, yj) = pts[j];
            if (yi > wy) != (yj > wy) {
                let ix = xi + ((wy - yi) * (xj - xi)) / (yj - yi);
                xs.push(ix);
            }
            j = i;
        }
        if xs.len() < 2 {
            continue;
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        let row = py * rw;
        let mut k = 0usize;
        while k + 1 < xs.len() {
            let px0_i = ((xs[k] - die_x0) * inv_pix_w - 0.5).ceil() as isize;
            let px1_i = ((xs[k + 1] - die_x0) * inv_pix_w - 0.5).floor() as isize;
            if px1_i >= 0 {
                let px0 = px0_i.max(0) as usize;
                let px1 = (px1_i as usize).min(rw - 1);
                if px0 <= px1 {
                    for px in px0..=px1 {
                        target[row + px] |= bit;
                    }
                }
            }
            k += 2;
        }
    }
}

/// O(W*H) separable box dilation with radius `r` on binary mask `src`.
fn dilate_box(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    if r == 0 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![0u8; w * h];
    let mut out = vec![0u8; w * h];
    for y in 0..h {
        let row = y * w;
        let mut count = 0usize;
        let init_end = (w - 1).min(r);
        for x in 0..=init_end {
            count += src[row + x] as usize;
        }
        for x in 0..w {
            if count > 0 {
                tmp[row + x] = 1;
            }
            if x >= r {
                count -= src[row + (x - r)] as usize;
            }
            let add = x + r + 1;
            if add < w {
                count += src[row + add] as usize;
            }
        }
    }
    for x in 0..w {
        let mut count = 0usize;
        let init_end = (h - 1).min(r);
        for y in 0..=init_end {
            count += tmp[y * w + x] as usize;
        }
        for y in 0..h {
            if count > 0 {
                out[y * w + x] = 1;
            }
            if y >= r {
                count -= tmp[(y - r) * w + x] as usize;
            }
            let add = y + r + 1;
            if add < h {
                count += tmp[add * w + x] as usize;
            }
        }
    }
    out
}

/// O(W*H) separable box erosion with radius `r` on binary mask `src` (outside treated as 0).
fn erode_box(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    if r == 0 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![0u8; w * h];
    let mut out = vec![0u8; w * h];
    let r_i = r as isize;
    let w_i = w as isize;
    let h_i = h as isize;

    for y in 0..h {
        let row = y * w;
        let mut zeros = 0usize;
        for dx in -r_i..=r_i {
            if dx < 0 || dx >= w_i || src[row + dx as usize] == 0 {
                zeros += 1;
            }
        }
        for x in 0..w {
            if zeros == 0 {
                tmp[row + x] = 1;
            }
            let rem = x as isize - r_i;
            if rem < 0 || rem >= w_i || src[row + rem as usize] == 0 {
                zeros -= 1;
            }
            let add = x as isize + r_i + 1;
            if add < 0 || add >= w_i || src[row + add as usize] == 0 {
                zeros += 1;
            }
        }
    }
    for x in 0..w {
        let mut zeros = 0usize;
        for dy in -r_i..=r_i {
            if dy < 0 || dy >= h_i || tmp[dy as usize * w + x] == 0 {
                zeros += 1;
            }
        }
        for y in 0..h {
            if zeros == 0 {
                out[y * w + x] = 1;
            }
            let rem = y as isize - r_i;
            if rem < 0 || rem >= h_i || tmp[rem as usize * w + x] == 0 {
                zeros -= 1;
            }
            let add = y as isize + r_i + 1;
            if add < 0 || add >= h_i || tmp[add as usize * w + x] == 0 {
                zeros += 1;
            }
        }
    }
    out
}

fn inflate_cov_block(compressed: &[u8], expected_len: usize) -> Result<Vec<u8>, String> {
    if expected_len == 0 || expected_len >= MAX_COV_BLOCK_BYTES {
        return Err("Coverage block dimension exceeds safety limit.".to_string());
    }
    let mut decoder = ZlibDecoder::new(compressed).take((expected_len + 1) as u64);
    let mut out = Vec::with_capacity(expected_len);
    decoder
        .read_to_end(&mut out)
        .map_err(|e| format!("Coverage block zlib decode error: {e}"))?;
    if out.len() != expected_len {
        return Err(format!(
            "Coverage block length mismatch: expected {expected_len}, got {}",
            out.len()
        ));
    }
    Ok(out)
}

#[pyclass]
pub struct RsStdUtilContext {
    rw: usize,
    rh: usize,
    die_x0: f64,
    die_y0: f64,
    pix_w: f64,
    pix_h: f64,
    pix_um: f64,
    pix_area: f64,
    source_is_cell_pack: bool,
    in_die: Vec<u8>,
    blocked: Vec<u8>,
    total_std_cov: Vec<f32>,
    kind_cov: Option<[Vec<f32>; 4]>,
    cov_by_node: FxHashMap<u32, DecodedCovBlock>,
    scene_die_bbox: (f64, f64, f64, f64),
    module_regions: Vec<ModRegion>,
    root_result: Option<UtilTuple>,
    root_kind_result: Option<UtilKindTuple>,
}

impl RsStdUtilContext {
    fn eval_one_full(
        &self,
        is_root: bool,
        ids: &[u32],
        total_cells: u64,
        merge_radius_um: f64,
        outlier_max_share_pct: f64,
        outlier_max_cells: u64,
    ) -> Option<UtilKindTuple> {
        if is_root {
            if let Some(rk) = self.root_kind_result {
                return Some(rk);
            }
            return self
                .root_result
                .map(|(a, b, c, d, e)| (a, b, c, d, e, -1.0, -1.0, -1.0, -1.0));
        }
        if ids.is_empty() || self.rw == 0 || self.rh == 0 {
            return None;
        }

        let mut min_px = self.rw;
        let mut max_px_i: isize = -1;
        let mut min_py = self.rh;
        let mut max_py_i: isize = -1;

        if self.source_is_cell_pack {
            for &nid in ids {
                if let Some(cov) = self.cov_by_node.get(&nid) {
                    if cov.bw == 0 || cov.bh == 0 {
                        continue;
                    }
                    if cov.bx < min_px {
                        min_px = cov.bx;
                    }
                    let ex = (cov.bx + cov.bw - 1) as isize;
                    if ex > max_px_i {
                        max_px_i = ex;
                    }
                    if cov.by < min_py {
                        min_py = cov.by;
                    }
                    let ey = (cov.by + cov.bh - 1) as isize;
                    if ey > max_py_i {
                        max_py_i = ey;
                    }
                }
            }
        } else {
            min_px = 0;
            max_px_i = (self.rw - 1) as isize;
            min_py = 0;
            max_py_i = (self.rh - 1) as isize;
        }

        if max_px_i < min_px as isize || max_py_i < min_py as isize {
            return None;
        }
        let max_px = (max_px_i as usize).min(self.rw - 1);
        let max_py = (max_py_i as usize).min(self.rh - 1);

        let r_px = ((merge_radius_um / self.pix_um).round() as isize).clamp(1, 28) as usize;
        let pad = r_px + 1;
        let x_off = min_px.saturating_sub(pad);
        let y_off = min_py.saturating_sub(pad);
        let x_end = (max_px + pad).min(self.rw - 1);
        let y_end = (max_py + pad).min(self.rh - 1);
        let sub_w = x_end - x_off + 1;
        let sub_h = y_end - y_off + 1;
        let sub_n = sub_w * sub_h;

        let mut self_cov = vec![0.0f32; sub_n];
        let mut self_mask = vec![0u8; sub_n];
        let mut total_self_cov_sum = 0.0f64;

        if self.source_is_cell_pack {
            for &nid in ids {
                let Some(cov) = self.cov_by_node.get(&nid) else {
                    continue;
                };
                if cov.bw == 0 || cov.bh == 0 {
                    continue;
                }
                let ox0 = x_off.max(cov.bx);
                let ox1 = x_end.min(cov.bx + cov.bw - 1);
                let oy0 = y_off.max(cov.by);
                let oy1 = y_end.min(cov.by + cov.bh - 1);
                if ox1 < ox0 || oy1 < oy0 {
                    continue;
                }
                for gy in oy0..=oy1 {
                    let dst_base = (gy - y_off) * sub_w;
                    let src_base = (gy - cov.by) * cov.bw;
                    for gx in ox0..=ox1 {
                        let v = cov.data[src_base + (gx - cov.bx)];
                        if v > 0 {
                            self_cov[dst_base + (gx - x_off)] += (v as f32) / 255.0;
                        }
                    }
                }
            }
            for ly in 0..sub_h {
                let row = ly * sub_w;
                let g_row = (y_off + ly) * self.rw + x_off;
                for lx in 0..sub_w {
                    let idx = row + lx;
                    let val = self_cov[idx];
                    if val > 0.0 {
                        let tc = self.total_std_cov[g_row + lx];
                        let cap = if tc > 0.0 { tc.min(1.0) } else { 1.0 };
                        let clamped = if val > cap { cap } else { val };
                        self_cov[idx] = clamped;
                        self_mask[idx] = 1;
                        total_self_cov_sum += clamped as f64;
                    }
                }
            }
        } else {
            let (sdx0, sdy0, sdx1, sdy1) = self.scene_die_bbox;
            let sdw = (sdx1 - sdx0).max(1e-6);
            let sdh = (sdy1 - sdy0).max(1e-6);
            for &rid_u32 in ids {
                let Some(mr) = self.module_regions.get(rid_u32 as usize) else {
                    continue;
                };
                let g = mr.bins_grid_size.max(1) as f64;
                let tile_area = ((sdw / g) * (sdh / g)).max(1e-6);
                let weight_sum: f64 = if mr.is_occ_permille {
                    1.0
                } else {
                    mr.bins
                        .iter()
                        .map(|&(_, _, v)| v as f64)
                        .sum::<f64>()
                        .max(1.0)
                };
                for &(bx, by, val) in &mr.bins {
                    if val == 0 {
                        continue;
                    }
                    let occ = if mr.is_occ_permille {
                        ((val as f64) / 1000.0).min(1.0)
                    } else {
                        (((val as f64) / weight_sum) * mr.area_um2 / tile_area).min(1.0)
                    };
                    if occ <= 0.002 {
                        continue;
                    }
                    let tx0 = sdx0 + (bx as f64 / g) * sdw;
                    let tx1 = sdx0 + ((bx as f64 + 1.0) / g) * sdw;
                    let ty0 = sdy0 + (by as f64 / g) * sdh;
                    let ty1 = sdy0 + ((by as f64 + 1.0) / g) * sdh;
                    let p0_i = ((tx0 - self.die_x0) / self.pix_w).floor() as isize;
                    let p1_i = ((tx1 - self.die_x0) / self.pix_w).ceil() as isize - 1;
                    let q0_i = ((ty0 - self.die_y0) / self.pix_h).floor() as isize;
                    let q1_i = ((ty1 - self.die_y0) / self.pix_h).ceil() as isize - 1;
                    if p1_i < x_off as isize || q1_i < y_off as isize {
                        continue;
                    }
                    let p0 = (p0_i.max(x_off as isize)) as usize;
                    let p1 = (p1_i.min(x_end as isize)) as usize;
                    let q0 = (q0_i.max(y_off as isize)) as usize;
                    let q1 = (q1_i.min(y_end as isize)) as usize;
                    if p0 > p1 || q0 > q1 {
                        continue;
                    }
                    let occ_f = occ as f32;
                    for gy in q0..=q1 {
                        let dst_base = (gy - y_off) * sub_w;
                        for gx in p0..=p1 {
                            let idx = dst_base + (gx - x_off);
                            self_cov[idx] = (self_cov[idx] + occ_f).min(1.0);
                        }
                    }
                }
            }
            for i in 0..sub_n {
                if self_cov[i] > 0.0 {
                    self_mask[i] = 1;
                    total_self_cov_sum += self_cov[i] as f64;
                }
            }
        }

        if total_self_cov_sum <= 0.0 {
            return None;
        }

        // 1. Morphological Closing (dilate -> erode)
        let dilated = dilate_box(&self_mask, sub_w, sub_h, r_px);
        let closed = erode_box(&dilated, sub_w, sub_h, r_px);

        // Clip to placeable die space
        let mut territory_mask = vec![0u8; sub_n];
        let mut placeable_self_count = 0usize;
        for ly in 0..sub_h {
            let row = ly * sub_w;
            let g_row = (y_off + ly) * self.rw + x_off;
            for lx in 0..sub_w {
                let idx = row + lx;
                if closed[idx] == 0 && self_mask[idx] == 0 {
                    continue;
                }
                let gi = g_row + lx;
                if self.in_die[gi] == 0 {
                    continue;
                }
                if (self.blocked[gi] & PLACEABLE_EXCLUSION_MASK) != 0 {
                    continue;
                }
                territory_mask[idx] = 1;
                if self_mask[idx] != 0 {
                    placeable_self_count += 1;
                }
            }
        }
        if placeable_self_count == 0 {
            for ly in 0..sub_h {
                let row = ly * sub_w;
                let g_row = (y_off + ly) * self.rw + x_off;
                for lx in 0..sub_w {
                    let idx = row + lx;
                    if (closed[idx] != 0 || self_mask[idx] != 0) && self.in_die[g_row + lx] != 0 {
                        territory_mask[idx] = 1;
                    }
                }
            }
        }

        // 2. 8-connected components BFS
        let mut labels = vec![0i32; sub_n];
        let mut queue: Vec<usize> = Vec::with_capacity(sub_n.min(4096));
        let mut next_label = 0i32;
        struct RawIsland {
            label: i32,
            px_count: usize,
            self_cov_sum: f64,
            total_std_cov_sum: f64,
            kind_cov_sums: [f64; 4],
        }
        let mut islands: Vec<RawIsland> = Vec::new();
        let kind_cov_ref = self.kind_cov.as_ref();

        for ly in 0..sub_h {
            let row = ly * sub_w;
            for lx in 0..sub_w {
                let start = row + lx;
                if territory_mask[start] == 0 || labels[start] != 0 {
                    continue;
                }
                next_label += 1;
                let label = next_label;
                queue.clear();
                queue.push(start);
                labels[start] = label;

                let mut head = 0usize;
                let mut px_count = 0usize;
                let mut self_sum = 0.0f64;
                let mut total_sum = 0.0f64;
                let mut kind_sums = [0.0f64; 4];

                while head < queue.len() {
                    let cur = queue[head];
                    head += 1;
                    let cy = cur / sub_w;
                    let cx = cur - cy * sub_w;
                    px_count += 1;

                    let sc = self_cov[cur] as f64;
                    let gi = (y_off + cy) * self.rw + (x_off + cx);
                    let tc = self.total_std_cov[gi] as f64;
                    self_sum += sc;
                    total_sum += sc.max(tc);
                    if let Some(kc) = kind_cov_ref {
                        kind_sums[0] += kc[0][gi] as f64;
                        kind_sums[1] += kc[1][gi] as f64;
                        kind_sums[2] += kc[2][gi] as f64;
                        kind_sums[3] += kc[3][gi] as f64;
                    }

                    let y_lo = cy.saturating_sub(1);
                    let y_hi = (cy + 1).min(sub_h - 1);
                    let x_lo = cx.saturating_sub(1);
                    let x_hi = (cx + 1).min(sub_w - 1);
                    for ny in y_lo..=y_hi {
                        let n_row = ny * sub_w;
                        for nx in x_lo..=x_hi {
                            if nx == cx && ny == cy {
                                continue;
                            }
                            let n_idx = n_row + nx;
                            if territory_mask[n_idx] != 0 && labels[n_idx] == 0 {
                                labels[n_idx] = label;
                                queue.push(n_idx);
                            }
                        }
                    }
                }

                if self_sum > 0.0 {
                    islands.push(RawIsland {
                        label,
                        px_count,
                        self_cov_sum: self_sum,
                        total_std_cov_sum: total_sum,
                        kind_cov_sums: kind_sums,
                    });
                }
            }
        }

        if islands.is_empty() {
            return None;
        }

        islands.sort_by(|a, b| {
            b.self_cov_sum
                .total_cmp(&a.self_cov_sum)
                .then_with(|| a.label.cmp(&b.label))
        });

        let island_self_total: f64 = islands.iter().map(|isl| isl.self_cov_sum).sum();
        let mut sum_plc_px = 0usize;
        let mut sum_total_std_cov = 0.0f64;
        let mut sum_self_std_cov = 0.0f64;
        let mut sum_kind_cov = [0.0f64; 4];

        for (idx, isl) in islands.iter().enumerate() {
            let share_frac = if island_self_total > 0.0 {
                isl.self_cov_sum / island_self_total
            } else {
                0.0
            };
            let share_pct = share_frac * 100.0;
            let estimated_self_cells = if total_cells > 0 {
                ((total_cells as f64) * share_frac).round().max(1.0) as u64
            } else {
                isl.self_cov_sum.round().max(1.0) as u64
            };
            let is_tiny_share_outlier = outlier_max_share_pct > 0.0
                && share_pct < outlier_max_share_pct
                && estimated_self_cells <= outlier_max_cells;
            let is_stray_one_two_cells = outlier_max_share_pct > 0.0
                && total_cells >= 8
                && estimated_self_cells <= 2
                && share_pct < 15.0;
            let is_outlier = idx > 0 && (is_tiny_share_outlier || is_stray_one_two_cells);
            if !is_outlier {
                sum_plc_px += isl.px_count;
                sum_total_std_cov += isl.total_std_cov_sum;
                sum_self_std_cov += isl.self_cov_sum;
                for k in 0..4 {
                    sum_kind_cov[k] += isl.kind_cov_sums[k];
                }
            }
        }

        let placeable_area_um2 = (sum_plc_px as f64) * self.pix_area;
        if placeable_area_um2 <= 1e-4 {
            return None;
        }
        let total_std_area_um2 = sum_total_std_cov * self.pix_area;
        let self_std_area_um2 = sum_self_std_cov * self.pix_area;
        let effective_total_util_pct = ((total_std_area_um2 / placeable_area_um2) * 100.0).min(100.0);
        let effective_self_util_pct = ((self_std_area_um2 / placeable_area_um2) * 100.0).min(100.0);

        let (comb_u, ff_u, lat_u, clk_u) = if kind_cov_ref.is_some() {
            let k_tot: f64 = sum_kind_cov.iter().sum();
            if k_tot > 1e-9 {
                let scale = effective_total_util_pct / k_tot;
                (
                    (sum_kind_cov[0] * scale).min(100.0),
                    (sum_kind_cov[1] * scale).min(100.0),
                    (sum_kind_cov[2] * scale).min(100.0),
                    (sum_kind_cov[3] * scale).min(100.0),
                )
            } else {
                (0.0, 0.0, 0.0, 0.0)
            }
        } else {
            (-1.0, -1.0, -1.0, -1.0)
        };

        Some((
            effective_total_util_pct,
            effective_self_util_pct,
            total_std_area_um2,
            self_std_area_um2,
            placeable_area_um2,
            comb_u,
            ff_u,
            lat_u,
            clk_u,
        ))
    }

    fn eval_one(
        &self,
        is_root: bool,
        ids: &[u32],
        total_cells: u64,
        merge_radius_um: f64,
        outlier_max_share_pct: f64,
        outlier_max_cells: u64,
    ) -> Option<UtilTuple> {
        self.eval_one_full(
            is_root,
            ids,
            total_cells,
            merge_radius_um,
            outlier_max_share_pct,
            outlier_max_cells,
        )
        .map(|(a, b, c, d, e, _, _, _, _)| (a, b, c, d, e))
    }
}

#[pymethods]
impl RsStdUtilContext {
    #[new]
    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (
        rw,
        rh,
        die_x0,
        die_y0,
        die_w,
        die_h,
        die_polygon,
        macro_polys,
        halo_polys,
        hard_blk_polys,
        soft_blk_polys,
        source_is_cell_pack,
        cov_blocks,
        scene_die_bbox,
        density_grid_size,
        density_grid,
        module_regions,
        kind_blocks=None
    ))]
    fn new(
        py: Python<'_>,
        rw: usize,
        rh: usize,
        die_x0: f64,
        die_y0: f64,
        die_w: f64,
        die_h: f64,
        die_polygon: Vec<(f64, f64)>,
        macro_polys: Vec<Vec<(f64, f64)>>,
        halo_polys: Vec<Vec<(f64, f64)>>,
        hard_blk_polys: Vec<Vec<(f64, f64)>>,
        soft_blk_polys: Vec<Vec<(f64, f64)>>,
        source_is_cell_pack: bool,
        cov_blocks: Vec<(u32, usize, usize, usize, usize, Vec<u8>)>,
        scene_die_bbox: (f64, f64, f64, f64),
        density_grid_size: usize,
        density_grid: Vec<u16>,
        module_regions: Vec<(f64, usize, bool, Vec<(usize, usize, u32)>)>,
        kind_blocks: Option<Vec<(u8, usize, usize, usize, usize, Vec<u8>)>>,
    ) -> PyResult<Self> {
        if rw == 0 || rh == 0 || rw > 2048 || rh > 2048 {
            return Err(PyValueError::new_err("Raster dimensions must be within 1..2048."));
        }
        let die_w_safe = die_w.max(1e-6);
        let die_h_safe = die_h.max(1e-6);
        let pix_w = die_w_safe / (rw as f64);
        let pix_h = die_h_safe / (rh as f64);
        let pix_um = pix_w.max(pix_h);
        let pix_area = pix_w * pix_h;

        let built = py.allow_threads(|| -> Result<RsStdUtilContext, String> {
            let total_px = rw * rh;

            // 1. Die polygon mask
            let mut in_die = vec![0u8; total_px];
            let has_non_rect_die =
                die_polygon.len() >= 3 && is_axis_aligned_rect(&die_polygon).is_none();
            if has_non_rect_die {
                rasterize_polygon_into_bits(
                    &die_polygon,
                    1,
                    &mut in_die,
                    rw,
                    rh,
                    die_x0,
                    die_y0,
                    pix_w,
                    pix_h,
                );
            } else {
                in_die.fill(1);
            }

            // 2. Macro / Halo / Blockage mask
            let mut blocked = vec![0u8; total_px];
            for poly in &macro_polys {
                rasterize_polygon_into_bits(
                    poly,
                    BLOCK_BIT_MACRO,
                    &mut blocked,
                    rw,
                    rh,
                    die_x0,
                    die_y0,
                    pix_w,
                    pix_h,
                );
            }
            for poly in &halo_polys {
                rasterize_polygon_into_bits(
                    poly,
                    BLOCK_BIT_HALO,
                    &mut blocked,
                    rw,
                    rh,
                    die_x0,
                    die_y0,
                    pix_w,
                    pix_h,
                );
            }
            for poly in &hard_blk_polys {
                rasterize_polygon_into_bits(
                    poly,
                    BLOCK_BIT_HARD_BLK,
                    &mut blocked,
                    rw,
                    rh,
                    die_x0,
                    die_y0,
                    pix_w,
                    pix_h,
                );
            }
            for poly in &soft_blk_polys {
                rasterize_polygon_into_bits(
                    poly,
                    BLOCK_BIT_SOFT_BLK,
                    &mut blocked,
                    rw,
                    rh,
                    die_x0,
                    die_y0,
                    pix_w,
                    pix_h,
                );
            }

            // 3. Total std-cell coverage per pixel
            let mut total_std_cov = vec![0.0f32; total_px];
            let mut cov_by_node: FxHashMap<u32, DecodedCovBlock> = FxHashMap::default();
            let mut effective_cell_pack = source_is_cell_pack;

            if source_is_cell_pack && !cov_blocks.is_empty() {
                let decoded: Vec<Option<(u32, DecodedCovBlock)>> = cov_blocks
                    .par_iter()
                    .map(|(nid, bx, by, bw, bh, zbytes)| {
                        let expected = bw.checked_mul(*bh)?;
                        let raw = inflate_cov_block(zbytes, expected).ok()?;
                        Some((
                            *nid,
                            DecodedCovBlock {
                                bx: *bx,
                                by: *by,
                                bw: *bw,
                                bh: *bh,
                                data: raw,
                            },
                        ))
                    })
                    .collect();
                let mut any_cov = false;
                for item in decoded.into_iter().flatten() {
                    let (nid, blk) = item;
                    any_cov = true;
                    for py_i in 0..blk.bh {
                        let gy = blk.by + py_i;
                        if gy >= rh {
                            continue;
                        }
                        let src_row = py_i * blk.bw;
                        let dst_row = gy * rw;
                        for px_i in 0..blk.bw {
                            let gx = blk.bx + px_i;
                            if gx >= rw {
                                continue;
                            }
                            let v = blk.data[src_row + px_i];
                            if v > 0 {
                                total_std_cov[dst_row + gx] += (v as f32) / 255.0;
                            }
                        }
                    }
                    cov_by_node.insert(nid, blk);
                }
                if any_cov {
                    for v in &mut total_std_cov {
                        if *v > 1.0 {
                            *v = 1.0;
                        }
                    }
                } else {
                    effective_cell_pack = false;
                }
            } else {
                effective_cell_pack = false;
            }

            if !effective_cell_pack
                && density_grid_size > 0
                && density_grid.len() == density_grid_size * density_grid_size
            {
                let (sdx0, sdy0, sdx1, sdy1) = scene_die_bbox;
                let sdw = (sdx1 - sdx0).max(1e-6);
                let sdh = (sdy1 - sdy0).max(1e-6);
                let g = density_grid_size;
                let g_f = g as f64;
                for py_i in 0..rh {
                    let wy = die_y0 + (py_i as f64 + 0.5) * pix_h;
                    let gy = ((((wy - sdy0) / sdh) * g_f).floor() as isize)
                        .clamp(0, (g - 1) as isize) as usize;
                    let row = py_i * rw;
                    for px_i in 0..rw {
                        let wx = die_x0 + (px_i as f64 + 0.5) * pix_w;
                        let gx = ((((wx - sdx0) / sdw) * g_f).floor() as isize)
                            .clamp(0, (g - 1) as isize) as usize;
                        let v = density_grid[gy * g + gx] as f32;
                        total_std_cov[row + px_i] = (v / 100.0).clamp(0.0, 1.0);
                    }
                }
            }

            // 3b. Optional 4-channel kind_raster (`0=comb, 1=ff, 2=lat, 3=clk`) aligned with `(rw, rh)`
            let mut kind_cov: Option<[Vec<f32>; 4]> = None;
            if effective_cell_pack {
                if let Some(ref kblks) = kind_blocks {
                    if !kblks.is_empty() {
                        let mut karr: [Vec<f32>; 4] = std::array::from_fn(|_| vec![0.0f32; total_px]);
                        let mut any_k = false;
                        for (kidx, bx, by, bw, bh, zbytes) in kblks {
                            let ki = *kidx as usize;
                            if ki >= 4 || *bw == 0 || *bh == 0 {
                                continue;
                            }
                            let Some(expected) = bw.checked_mul(*bh) else { continue };
                            let Ok(raw) = inflate_cov_block(zbytes, expected) else { continue };
                            any_k = true;
                            for py_i in 0..*bh {
                                let gy = *by + py_i;
                                if gy >= rh { continue; }
                                let srow = py_i * (*bw);
                                let drow = gy * rw;
                                for px_i in 0..*bw {
                                    let gx = *bx + px_i;
                                    if gx >= rw { continue; }
                                    let v = raw[srow + px_i];
                                    if v > 0 {
                                        karr[ki][drow + gx] = (karr[ki][drow + gx] + (v as f32) / 255.0).min(1.0);
                                    }
                                }
                            }
                        }
                        if any_k {
                            kind_cov = Some(karr);
                        }
                    }
                }
            }

            // 4. Whole-die root STD utilization summary
            let mut plc_px = 0usize;
            let mut std_sum = 0.0f64;
            let mut root_k_sums = [0.0f64; 4];
            for i in 0..total_px {
                if in_die[i] == 0 {
                    continue;
                }
                std_sum += total_std_cov[i] as f64;
                if let Some(ref kc) = kind_cov {
                    root_k_sums[0] += kc[0][i] as f64;
                    root_k_sums[1] += kc[1][i] as f64;
                    root_k_sums[2] += kc[2][i] as f64;
                    root_k_sums[3] += kc[3][i] as f64;
                }
                if (blocked[i] & PLACEABLE_EXCLUSION_MASK) == 0 {
                    plc_px += 1;
                }
            }
            let root_plc_um2 = (plc_px as f64) * pix_area;
            let root_std_um2 = std_sum * pix_area;
            let root_result = if root_plc_um2 > 1e-4 {
                let u = ((root_std_um2 / root_plc_um2) * 100.0).min(100.0);
                Some((u, u, root_std_um2, root_std_um2, root_plc_um2))
            } else {
                None
            };
            let root_kind_result = root_result.map(|(u, su, sa, ssa, pa)| {
                if kind_cov.is_some() {
                    let kt: f64 = root_k_sums.iter().sum();
                    if kt > 1e-9 {
                        let sc = u / kt;
                        (u, su, sa, ssa, pa, (root_k_sums[0] * sc).min(100.0), (root_k_sums[1] * sc).min(100.0), (root_k_sums[2] * sc).min(100.0), (root_k_sums[3] * sc).min(100.0))
                    } else {
                        (u, su, sa, ssa, pa, 0.0, 0.0, 0.0, 0.0)
                    }
                } else {
                    (u, su, sa, ssa, pa, -1.0, -1.0, -1.0, -1.0)
                }
            });

            let parsed_regions: Vec<ModRegion> = module_regions
                .into_iter()
                .map(|(area_um2, bins_grid_size, is_occ_permille, bins)| ModRegion {
                    area_um2,
                    bins_grid_size,
                    is_occ_permille,
                    bins,
                })
                .collect();

            Ok(RsStdUtilContext {
                rw,
                rh,
                die_x0,
                die_y0,
                pix_w,
                pix_h,
                pix_um,
                pix_area,
                source_is_cell_pack: effective_cell_pack,
                in_die,
                blocked,
                total_std_cov,
                kind_cov,
                cov_by_node,
                scene_die_bbox,
                module_regions: parsed_regions,
                root_result,
                root_kind_result,
            })
        });

        built.map_err(PyValueError::new_err)
    }

    #[getter]
    fn source_is_cell_pack(&self) -> bool {
        self.source_is_cell_pack
    }

    #[getter]
    fn has_kind_cov(&self) -> bool {
        self.kind_cov.is_some()
    }

    #[pyo3(signature = (queries, merge_radius_um=12.0, outlier_max_share_pct=2.0, outlier_max_cells=30))]
    fn evaluate_batch(
        &self,
        py: Python<'_>,
        queries: Vec<(bool, Vec<u32>, u64)>,
        merge_radius_um: f64,
        outlier_max_share_pct: f64,
        outlier_max_cells: u64,
    ) -> Vec<Option<UtilTuple>> {
        let mr = merge_radius_um.clamp(2.0, 60.0);
        let os = outlier_max_share_pct.clamp(0.0, 25.0);
        let oc = outlier_max_cells.min(5000);
        py.allow_threads(|| {
            queries
                .par_iter()
                .map(|(is_root, ids, total_cells)| self.eval_one(*is_root, ids, *total_cells, mr, os, oc))
                .collect()
        })
    }

    #[pyo3(signature = (queries, merge_radius_um=12.0, outlier_max_share_pct=2.0, outlier_max_cells=30))]
    fn evaluate_batch_with_kinds(
        &self,
        py: Python<'_>,
        queries: Vec<(bool, Vec<u32>, u64)>,
        merge_radius_um: f64,
        outlier_max_share_pct: f64,
        outlier_max_cells: u64,
    ) -> Vec<Option<UtilKindTuple>> {
        let mr = merge_radius_um.clamp(2.0, 60.0);
        let os = outlier_max_share_pct.clamp(0.0, 25.0);
        let oc = outlier_max_cells.min(5000);
        py.allow_threads(|| {
            queries
                .par_iter()
                .map(|(is_root, ids, total_cells)| self.eval_one_full(*is_root, ids, *total_cells, mr, os, oc))
                .collect()
        })
    }
}
