//! Geometric Legality Checker (Containment, Non-overlap, Channel, IO Keepout, PDN Snap)
//! and MAGE / PlaceReasoner-Beta 4 Normalized Human-Likeness Metrics (S_notch, S_whitespace,
//! S_pocket, S_alignment) + Proxy QoR Metrics.
use crate::auto_place_types::{
    def_to_openroad_orient, effective_hard_blockages, expand_rects_halo, macro_body_rects_local,
    normalize_def_orient, oriented_size, point_in_polygon, polygon_area, rect_gap_distance,
    rects_inside_polygon, rects_list_overlap, rects_overlap, round4, shift_rects,
    transform_local_point, AutoPlacementInputPack, DrcViolationItem, HumanLikenessScores,
    LegalityCheck, MacroInstanceSpec, MacroPlacementOut, PlacementRequest, ProxyMetrics,
    SubBlockPolygonOut,
};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::collections::VecDeque;

const EPS: f64 = 0.02;

#[derive(Debug, Clone, Serialize)]
pub struct EvaluationBundle {
    pub legality_check: LegalityCheck,
    pub human_likeness_scores: HumanLikenessScores,
    pub proxy_metrics: ProxyMetrics,
}

#[inline]
pub fn macro_body_rect(m: &MacroPlacementOut) -> [f64; 4] {
    [m.x, m.y, m.x + m.width_um, m.y + m.height_um]
}

#[inline]
pub fn macro_halo_rect(m: &MacroPlacementOut) -> [f64; 4] {
    [
        m.x - m.halo_um[0],
        m.y - m.halo_um[1],
        m.x + m.width_um + m.halo_um[2],
        m.y + m.height_um + m.halo_um[3],
    ]
}

fn macro_body_rects_world(
    m: &MacroPlacementOut,
    spec_by_name: &FxHashMap<&str, &MacroInstanceSpec>,
    pack: &AutoPlacementInputPack,
) -> Vec<[f64; 4]> {
    if let Some(spec) = spec_by_name.get(m.inst_name.as_str()) {
        if spec.polygon.len() >= 3 {
            let (mw, mh) = pack
                .macro_masters
                .get(&spec.master)
                .map(|mm| (mm.width_um, mm.height_um))
                .unwrap_or((spec.width_um, spec.height_um));
            let local = macro_body_rects_local(&spec.polygon, mw, mh, &m.orient);
            return shift_rects(&local, m.x, m.y);
        }
    }
    vec![macro_body_rect(m)]
}

pub fn min_channel_um(pack: &AutoPlacementInputPack, req: &PlacementRequest) -> f64 {
    let ten_std_rows = (pack.tech_spec.site_height_um * 10.0).max(10.0);
    req.channel_um.max(ten_std_rows)
}

pub fn check_legality(
    pack: &AutoPlacementInputPack,
    placements: &[MacroPlacementOut],
    req: &PlacementRequest,
) -> LegalityCheck {
    let core_poly = pack.canvas.effective_core_polygon();
    let core_bbox = pack.canvas.effective_core_bbox();
    let ch_min = min_channel_um(pack, req);
    let io_keepout = (ch_min * 0.5).max(req.halo_um * 2.0).min(10.0 * ch_min);

    let mut out_of_bounds = Vec::new();
    let mut overlaps = Vec::new();
    let mut blockage_collisions = Vec::new();
    let mut violations: Vec<DrcViolationItem> = Vec::new();
    let mut channel_violations = 0usize;
    let mut io_keepout_violations = 0usize;
    let mut pdn_snap_misaligned = 0usize;

    let hard_blockages = effective_hard_blockages(pack, req);
    let spec_by_name: FxHashMap<&str, &MacroInstanceSpec> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|s| (s.inst_name.as_str(), s))
        .collect();
    let body_rects_all: Vec<Vec<[f64; 4]>> = placements
        .iter()
        .map(|m| macro_body_rects_world(m, &spec_by_name, pack))
        .collect();
    let halo_rects_all: Vec<Vec<[f64; 4]>> = placements
        .iter()
        .zip(body_rects_all.iter())
        .map(|(m, brs)| expand_rects_halo(brs, m.halo_um))
        .collect();

    for (idx, m) in placements.iter().enumerate() {
        let body = macro_body_rect(m);
        let body_rects = &body_rects_all[idx];
        if !rects_inside_polygon(body_rects, &core_poly, EPS) {
            out_of_bounds.push(m.inst_name.clone());
            violations.push(DrcViolationItem {
                rule: "containment".to_string(),
                severity: "error".to_string(),
                message: format!("Macro {} extends outside core/die polygon boundary", m.inst_name),
                targets: vec![m.inst_name.clone()],
                bbox: Some(body),
            });
        }
        // Hard blockage check (only active when req.respect_blockages is explicitly enabled)
        for (blk_name, blk_bbox) in &hard_blockages {
            if body_rects.iter().any(|&r| rects_overlap(r, *blk_bbox, EPS)) {
                blockage_collisions.push(format!("{} <-> {}", m.inst_name, blk_name));
                violations.push(DrcViolationItem {
                    rule: "hard_blockage".to_string(),
                    severity: "error".to_string(),
                    message: format!("Macro {} overlaps hard blockage {}", m.inst_name, blk_name),
                    targets: vec![m.inst_name.clone(), blk_name.clone()],
                    bbox: Some(body),
                });
            }
        }
        // PDN power strap snap alignment check
        if req.pdn_snap {
            let mut mis = false;
            if let Some(px) = pack.pdn_spec.snap_pitch_x_um {
                if px > 1e-6 {
                    let rem = (m.x - pack.pdn_spec.snap_offset_x_um).rem_euclid(px);
                    let err = rem.min(px - rem);
                    if err > 0.05 {
                        mis = true;
                    }
                }
            }
            if let Some(py) = pack.pdn_spec.snap_pitch_y_um {
                if py > 1e-6 {
                    let rem = (m.y - pack.pdn_spec.snap_offset_y_um).rem_euclid(py);
                    let err = rem.min(py - rem);
                    if err > 0.05 {
                        mis = true;
                    }
                }
            }
            if mis {
                pdn_snap_misaligned += 1;
                violations.push(DrcViolationItem {
                    rule: "pdn_snap".to_string(),
                    severity: "warning".to_string(),
                    message: format!("Macro {} origin is not snapped to PDN power strap pitch", m.inst_name),
                    targets: vec![m.inst_name.clone()],
                    bbox: Some(body),
                });
            }
        }
        // Boundary I/O pin keepout check
        if !pack.boundary_pins.is_empty() {
            let mut near_io = false;
            for pin in &pack.boundary_pins {
                let mut min_d = f64::INFINITY;
                for &r in body_rects {
                    let dx = if pin.x_um < r[0] {
                        r[0] - pin.x_um
                    } else if pin.x_um > r[2] {
                        pin.x_um - r[2]
                    } else {
                        0.0
                    };
                    let dy = if pin.y_um < r[1] {
                        r[1] - pin.y_um
                    } else if pin.y_um > r[3] {
                        pin.y_um - r[3]
                    } else {
                        0.0
                    };
                    min_d = min_d.min(dx + dy);
                }
                if min_d < io_keepout.min(req.halo_um.max(2.0)) - EPS {
                    near_io = true;
                    break;
                }
            }
            if near_io {
                io_keepout_violations += 1;
                violations.push(DrcViolationItem {
                    rule: "io_keepout".to_string(),
                    severity: "warning".to_string(),
                    message: format!("Macro {} encroaches on boundary I/O pin keepout", m.inst_name),
                    targets: vec![m.inst_name.clone()],
                    bbox: Some(body),
                });
            }
        }
    }

    // Pairwise macro body & halo non-overlap + channel width (exact rectilinear sub-rect support)
    for i in 0..placements.len() {
        let a_body = macro_body_rect(&placements[i]);
        let a_halo = macro_halo_rect(&placements[i]);
        let a_body_rects = &body_rects_all[i];
        let a_halo_rects = &halo_rects_all[i];
        for j in (i + 1)..placements.len() {
            let b_body = macro_body_rect(&placements[j]);
            let b_halo = macro_halo_rect(&placements[j]);
            let b_body_rects = &body_rects_all[j];
            let b_halo_rects = &halo_rects_all[j];
            if rects_overlap(a_body, b_body, EPS) && rects_list_overlap(a_body_rects, b_body_rects, EPS) {
                overlaps.push(format!("{} <-> {}", placements[i].inst_name, placements[j].inst_name));
                violations.push(DrcViolationItem {
                    rule: "overlap".to_string(),
                    severity: "error".to_string(),
                    message: format!(
                        "Macro body overlap between {} and {}",
                        placements[i].inst_name, placements[j].inst_name
                    ),
                    targets: vec![placements[i].inst_name.clone(), placements[j].inst_name.clone()],
                    bbox: Some([
                        a_body[0].max(b_body[0]),
                        a_body[1].max(b_body[1]),
                        a_body[2].min(b_body[2]),
                        a_body[3].min(b_body[3]),
                    ]),
                });
            } else if rects_overlap(a_halo, b_halo, EPS) && rects_list_overlap(a_halo_rects, b_halo_rects, EPS) {
                overlaps.push(format!(
                    "{} <-> {} (halo)",
                    placements[i].inst_name, placements[j].inst_name
                ));
                violations.push(DrcViolationItem {
                    rule: "halo_overlap".to_string(),
                    severity: "error".to_string(),
                    message: format!(
                        "Macro halo overlap between {} and {}",
                        placements[i].inst_name, placements[j].inst_name
                    ),
                    targets: vec![placements[i].inst_name.clone(), placements[j].inst_name.clone()],
                    bbox: Some([
                        a_halo[0].max(b_halo[0]),
                        a_halo[1].max(b_halo[1]),
                        a_halo[2].min(b_halo[2]),
                        a_halo[3].min(b_halo[3]),
                    ]),
                });
            } else {
                // Check narrow non-abutted channel (< ch_min but > halo_sum) across sub-rects
                let mut gap = f64::INFINITY;
                for &ar in a_body_rects {
                    for &br in b_body_rects {
                        let (dx, dy) = rect_gap_distance(ar, br);
                        let x_overlap = ar[0] < br[2] - EPS && ar[2] > br[0] + EPS;
                        let y_overlap = ar[1] < br[3] - EPS && ar[3] > br[1] + EPS;
                        let g = if y_overlap && !x_overlap {
                            dx
                        } else if x_overlap && !y_overlap {
                            dy
                        } else {
                            f64::INFINITY
                        };
                        gap = gap.min(g);
                    }
                }
                // Narrow unusable channel (wider than tight abutment but narrower than routing channel)
                let abut_tol = (placements[i].halo_um[0] + placements[j].halo_um[2]).max(2.0) + 0.5;
                if gap > abut_tol && gap < ch_min - EPS {
                    channel_violations += 1;
                    violations.push(DrcViolationItem {
                        rule: "channel_width".to_string(),
                        severity: "warning".to_string(),
                        message: format!(
                            "Narrow channel ({:.1}um < {:.1}um) between {} and {}",
                            gap, ch_min, placements[i].inst_name, placements[j].inst_name
                        ),
                        targets: vec![placements[i].inst_name.clone(), placements[j].inst_name.clone()],
                        bbox: Some([
                            a_body[0].min(b_body[0]),
                            a_body[1].min(b_body[1]),
                            a_body[2].max(b_body[2]),
                            a_body[3].max(b_body[3]),
                        ]),
                    });
                }
            }
        }
    }

    // Core boundary tight sliver check (non-flush small gaps < 10um)
    let edge_tol = 1.0;
    for m in placements {
        let body = macro_body_rect(m);
        let gaps = [
            body[0] - core_bbox[0],
            core_bbox[2] - body[2],
            body[1] - core_bbox[1],
            core_bbox[3] - body[3],
        ];
        for g in gaps {
            if g > edge_tol && g < 10.0 - EPS {
                channel_violations += 1;
            }
        }
    }

    let containment_ok = out_of_bounds.is_empty();
    let non_overlap_ok = overlaps.is_empty() && blockage_collisions.is_empty();
    LegalityCheck {
        passed: containment_ok && non_overlap_ok,
        containment_ok,
        non_overlap_ok,
        out_of_bounds,
        overlaps,
        blockage_collisions,
        channel_violations,
        io_keepout_violations,
        pdn_snap_misaligned,
        violations,
    }
}

/// Computes MAGE / PlaceReasoner-Beta 4 normalized Human-Likeness Scores (0..1):
/// - S_notch = max(0, 1 - sum(d_i * l_i) / (L_total * 2 * c_w))
/// - S_whitespace (largest contiguous standard-cell region & continuity)
/// - S_pocket (1 - unusable narrow pocket area / total free area)
/// - S_alignment (boundary placement, edge/corner stacking regularity, pin-facing openness)
pub fn compute_human_likeness_scores(
    pack: &AutoPlacementInputPack,
    placements: &[MacroPlacementOut],
    req: &PlacementRequest,
) -> (HumanLikenessScores, f64, f64, f64) {
    let core_poly = pack.canvas.effective_core_polygon();
    let [cx0, cy0, cx1, cy1] = pack.canvas.effective_core_bbox();
    let cw = (cx1 - cx0).max(1.0);
    let ch = (cy1 - cy0).max(1.0);
    let channel_w = min_channel_um(pack, req).max(10.0);

    // 2D occupancy raster (64x64) for Whitespace, Pocket, Notch silhouette scanning, and Density variance
    const GRID: usize = 64;
    let dx = cw / GRID as f64;
    let dy = ch / GRID as f64;
    // 0 = outside core polygon, 1 = free std-cell space, 2 = occupied by macro/halo/hard blockage
    let mut cell = vec![0u8; GRID * GRID];
    let mut core_cells = 0usize;
    let mut free_cells = 0usize;

    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(pack, req)
        .into_iter()
        .map(|(_, bbox)| bbox)
        .collect();
    let spec_by_name: FxHashMap<&str, &MacroInstanceSpec> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|s| (s.inst_name.as_str(), s))
        .collect();
    let macro_rects: Vec<[f64; 4]> = placements
        .iter()
        .flat_map(|m| {
            let brs = macro_body_rects_world(m, &spec_by_name, pack);
            expand_rects_halo(&brs, m.halo_um)
        })
        .collect();

    for gy in 0..GRID {
        let py = cy0 + (gy as f64 + 0.5) * dy;
        for gx in 0..GRID {
            let px = cx0 + (gx as f64 + 0.5) * dx;
            if !point_in_polygon(px, py, &core_poly, 0.05) {
                continue;
            }
            core_cells += 1;
            let mut blocked = false;
            for r in &macro_rects {
                if px >= r[0] && px <= r[2] && py >= r[1] && py <= r[3] {
                    blocked = true;
                    break;
                }
            }
            if !blocked {
                for r in &hard_blockages {
                    if px >= r[0] && px <= r[2] && py >= r[1] && py <= r[3] {
                        blocked = true;
                        break;
                    }
                }
            }
            if blocked {
                cell[gy * GRID + gx] = 2;
            } else {
                cell[gy * GRID + gx] = 1;
                free_cells += 1;
            }
        }
    }

    // 1) Whitespace score: largest connected free component fraction + rectangularity
    let mut visited = vec![false; GRID * GRID];
    let mut largest_cc = 0usize;
    let mut isolated_pocket_cells = 0usize;
    let mut narrow_pocket_cells = 0usize;
    let mut cc_sizes: Vec<usize> = Vec::new();

    for idx in 0..(GRID * GRID) {
        if cell[idx] != 1 || visited[idx] {
            continue;
        }
        let mut q = VecDeque::new();
        q.push_back(idx);
        visited[idx] = true;
        let mut cnt = 0usize;
        while let Some(u) = q.pop_front() {
            cnt += 1;
            let ux = u % GRID;
            let uy = u / GRID;
            for (nx, ny) in [
                (ux.wrapping_sub(1), uy),
                (ux + 1, uy),
                (ux, uy.wrapping_sub(1)),
                (ux, uy + 1),
            ] {
                if nx < GRID && ny < GRID {
                    let v = ny * GRID + nx;
                    if cell[v] == 1 && !visited[v] {
                        visited[v] = true;
                        q.push_back(v);
                    }
                }
            }
        }
        cc_sizes.push(cnt);
        if cnt > largest_cc {
            largest_cc = cnt;
        }
    }

    // Detect narrow pocket cells (free cells whose horizontal OR vertical continuous run is < channel_w)
    let min_run_x = (channel_w / dx).ceil().max(1.0) as usize;
    let min_run_y = (channel_w / dy).ceil().max(1.0) as usize;
    let mut h_run = vec![0usize; GRID * GRID];
    let mut v_run = vec![0usize; GRID * GRID];

    for gy in 0..GRID {
        let mut gx = 0;
        while gx < GRID {
            if cell[gy * GRID + gx] != 1 {
                gx += 1;
                continue;
            }
            let start = gx;
            while gx < GRID && cell[gy * GRID + gx] == 1 {
                gx += 1;
            }
            let run = gx - start;
            for x in start..gx {
                h_run[gy * GRID + x] = run;
            }
        }
    }
    for gx in 0..GRID {
        let mut gy = 0;
        while gy < GRID {
            if cell[gy * GRID + gx] != 1 {
                gy += 1;
                continue;
            }
            let start = gy;
            while gy < GRID && cell[gy * GRID + gx] == 1 {
                gy += 1;
            }
            let run = gy - start;
            for y in start..gy {
                v_run[y * GRID + gx] = run;
            }
        }
    }
    for idx in 0..(GRID * GRID) {
        if cell[idx] == 1 && (h_run[idx] < min_run_x || v_run[idx] < min_run_y) {
            narrow_pocket_cells += 1;
        }
    }
    for &sz in &cc_sizes {
        if sz < largest_cc && sz * 20 < free_cells.max(1) {
            isolated_pocket_cells += sz;
        }
    }

    let whitespace_cc_ratio = if free_cells > 0 {
        largest_cc as f64 / free_cells as f64
    } else {
        0.0
    };
    let core_open_pct = if core_cells > 0 {
        100.0 * free_cells as f64 / core_cells as f64
    } else {
        0.0
    };
    let pocket_cells = narrow_pocket_cells.max(isolated_pocket_cells).min(free_cells);
    let pocket_area_ratio = if free_cells > 0 {
        pocket_cells as f64 / free_cells as f64
    } else {
        1.0
    };
    let pocket_score = (1.0 - pocket_area_ratio).clamp(0.0, 1.0);
    let whitespace_score = (0.65 * whitespace_cc_ratio + 0.35 * pocket_score).clamp(0.0, 1.0);

    // 2) S_notch = max(0, 1 - sum(d_i * l_i) / (L_total * 2 * c_w))
    // Scan left/right/bottom/top macro silhouettes facing the core interior
    let mut notch_area_sum = 0.0f64;
    let mut notch_count = 0usize;
    let l_total = (2.0 * (cw + ch)).max(1.0);

    let scan_profile = |profile: &[f64], step_len: f64, area_sum: &mut f64, cnt: &mut usize| {
        // Concave step valleys where profile dips inward between two deeper flanks
        let n = profile.len();
        if n < 3 {
            return;
        }
        let mut i = 1;
        while i + 1 < n {
            if profile[i] > 0.0 {
                // Compare against neighboring peak envelope within +-4 bins
                let left_max = profile[i.saturating_sub(4)..i]
                    .iter()
                    .copied()
                    .fold(0.0f64, f64::max);
                let right_max = profile[(i + 1)..(i + 5).min(n)]
                    .iter()
                    .copied()
                    .fold(0.0f64, f64::max);
                let flank = left_max.min(right_max);
                if flank > profile[i] + 0.5 * channel_w {
                    let start = i;
                    let mut sum_depth = 0.0;
                    while i + 1 < n && profile[i] < flank - 0.25 * channel_w {
                        sum_depth += flank - profile[i];
                        i += 1;
                    }
                    let span_len = (i - start) as f64 * step_len;
                    let avg_depth = sum_depth / (i - start).max(1) as f64;
                    if span_len >= 0.35 * channel_w && avg_depth >= 0.35 * channel_w {
                        *area_sum += avg_depth * span_len;
                        *cnt += 1;
                    }
                    continue;
                }
            }
            i += 1;
        }
    };

    let mut left_prof = vec![0.0f64; GRID];
    let mut right_prof = vec![0.0f64; GRID];
    let mut bot_prof = vec![0.0f64; GRID];
    let mut top_prof = vec![0.0f64; GRID];

    for gy in 0..GRID {
        let mut l_depth = 0.0;
        for gx in 0..(GRID / 2) {
            if cell[gy * GRID + gx] == 2 {
                l_depth = (gx + 1) as f64 * dx;
            }
        }
        left_prof[gy] = l_depth;
        let mut r_depth = 0.0;
        for gx in (GRID / 2..GRID).rev() {
            if cell[gy * GRID + gx] == 2 {
                r_depth = (GRID - gx) as f64 * dx;
            }
        }
        right_prof[gy] = r_depth;
    }
    for gx in 0..GRID {
        let mut b_depth = 0.0;
        for gy in 0..(GRID / 2) {
            if cell[gy * GRID + gx] == 2 {
                b_depth = (gy + 1) as f64 * dy;
            }
        }
        bot_prof[gx] = b_depth;
        let mut t_depth = 0.0;
        for gy in (GRID / 2..GRID).rev() {
            if cell[gy * GRID + gx] == 2 {
                t_depth = (GRID - gy) as f64 * dy;
            }
        }
        top_prof[gx] = t_depth;
    }

    scan_profile(&left_prof, dy, &mut notch_area_sum, &mut notch_count);
    scan_profile(&right_prof, dy, &mut notch_area_sum, &mut notch_count);
    scan_profile(&bot_prof, dx, &mut notch_area_sum, &mut notch_count);
    scan_profile(&top_prof, dx, &mut notch_area_sum, &mut notch_count);

    let notch_score = (1.0 - notch_area_sum / (l_total * 2.0 * channel_w)).clamp(0.0, 1.0);

    // 3) Alignment & pin-facing score
    let mut boundary_aligned = 0.0f64;
    let mut stack_aligned = 0.0f64;
    let mut pin_open_ok = 0usize;
    let mut pin_eval_cnt = 0usize;
    let core_cx = 0.5 * (cx0 + cx1);
    let core_cy = 0.5 * (cy0 + cy1);
    let b_band = (cw.min(ch) * 0.25).max(channel_w * 2.0);
    let inst_to_master: FxHashMap<&str, &str> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|mi| (mi.inst_name.as_str(), mi.master.as_str()))
        .collect();

    for (i, m) in placements.iter().enumerate() {
        let b = macro_body_rect(m);
        let d_edge = (b[0] - cx0)
            .min(cx1 - b[2])
            .min(b[1] - cy0)
            .min(cy1 - b[3])
            .max(0.0);
        if d_edge <= b_band {
            boundary_aligned += 1.0 - (d_edge / b_band).min(1.0) * 0.35;
        }
        // Check axis alignment with at least one peer macro
        let mut aligned_peer = false;
        for (j, o) in placements.iter().enumerate() {
            if i == j {
                continue;
            }
            let ob = macro_body_rect(o);
            if (b[0] - ob[0]).abs() < 1.0
                || (b[2] - ob[2]).abs() < 1.0
                || (b[1] - ob[1]).abs() < 1.0
                || (b[3] - ob[3]).abs() < 1.0
            {
                aligned_peer = true;
                break;
            }
        }
        if aligned_peer || placements.len() <= 1 {
            stack_aligned += 1.0;
        }

        // Pin-facing openness toward core interior
        if let Some(master) = inst_to_master
            .get(m.inst_name.as_str())
            .and_then(|mk| pack.macro_masters.get(*mk))
        {
            if !master.pins.is_empty() {
                pin_eval_cnt += 1;
                let mut px_sum = 0.0;
                let mut py_sum = 0.0;
                for p in &master.pins {
                    let (wx, wy) = transform_local_point(
                        p.rel_x_um,
                        p.rel_y_um,
                        master.width_um,
                        master.height_um,
                        &m.orient,
                        m.x,
                        m.y,
                    );
                    px_sum += wx;
                    py_sum += wy;
                }
                let avg_px = px_sum / master.pins.len() as f64;
                let avg_py = py_sum / master.pins.len() as f64;
                let mcx = 0.5 * (b[0] + b[2]);
                let mcy = 0.5 * (b[1] + b[3]);
                // Dot product between (pin_centroid - macro_center) and (core_center - macro_center)
                let dot = (avg_px - mcx) * (core_cx - mcx) + (avg_py - mcy) * (core_cy - mcy);
                if dot >= -1e-3 {
                    pin_open_ok += 1;
                }
            }
        }
    }

    let n_macros = placements.len().max(1) as f64;
    let boundary_ratio = (boundary_aligned / n_macros).clamp(0.0, 1.0);
    let stack_ratio = (stack_aligned / n_macros).clamp(0.0, 1.0);
    let pin_facing_pct = if pin_eval_cnt > 0 {
        100.0 * pin_open_ok as f64 / pin_eval_cnt as f64
    } else {
        100.0
    };
    let alignment_score =
        (0.45 * boundary_ratio + 0.35 * stack_ratio + 0.20 * (pin_facing_pct / 100.0)).clamp(0.0, 1.0);

    // Coarse 8x8 density variance
    let mut tile_occ = [0.0f64; 64];
    for gy in 0..GRID {
        for gx in 0..GRID {
            let ti = (gy / 8) * 8 + (gx / 8);
            if cell[gy * GRID + gx] == 2 {
                tile_occ[ti] += 1.0 / 64.0;
            }
        }
    }
    let mean_occ: f64 = tile_occ.iter().sum::<f64>() / 64.0;
    let density_variance = tile_occ
        .iter()
        .map(|v| (v - mean_occ).powi(2))
        .sum::<f64>()
        / 64.0;

    let composite = (0.25 * notch_score
        + 0.30 * whitespace_score
        + 0.25 * pocket_score
        + 0.20 * alignment_score)
        .clamp(0.0, 1.0);

    let scores = HumanLikenessScores {
        notch_score: round4(notch_score),
        whitespace_score: round4(whitespace_score),
        pocket_score: round4(pocket_score),
        alignment_score: round4(alignment_score),
        composite_score: round4(composite),
        notch_count,
        pocket_area_ratio: round4(pocket_area_ratio),
    };
    (scores, round4(core_open_pct), round4(density_variance), round4(pin_facing_pct))
}

pub fn compute_proxy_metrics(
    pack: &AutoPlacementInputPack,
    placements: &[MacroPlacementOut],
    sub_blocks: &[SubBlockPolygonOut],
    cluster_centroids: Option<&FxHashMap<String, (f64, f64)>>,
    core_open_pct: f64,
    density_variance: f64,
    pin_facing_pct: f64,
) -> ProxyMetrics {
    let core_poly = pack.canvas.effective_core_polygon();
    let core_area = polygon_area(&core_poly).max(1.0);
    let macro_area: f64 = placements.iter().map(|m| m.width_um * m.height_um).sum();
    let [cx0, cy0, cx1, cy1] = pack.canvas.effective_core_bbox();
    let default_center = (0.5 * (cx0 + cx1), 0.5 * (cy0 + cy1));

    let mut pos: FxHashMap<String, (f64, f64)> = FxHashMap::default();
    for m in placements {
        let c = (m.x + 0.5 * m.width_um, m.y + 0.5 * m.height_um);
        pos.insert(m.inst_name.clone(), c);
        pos.insert(format!("macro:{}", m.inst_name), c);
    }
    // Boundary ports (both individual and bus-averaged)
    let mut bus_acc: FxHashMap<String, (f64, f64, usize)> = FxHashMap::default();
    for p in &pack.boundary_pins {
        pos.insert(format!("port:{}", p.name), (p.x_um, p.y_um));
        let bus = if p.bus_name.is_empty() {
            p.name.clone()
        } else {
            p.bus_name.clone()
        };
        let e = bus_acc.entry(bus).or_insert((0.0, 0.0, 0));
        e.0 += p.x_um;
        e.1 += p.y_um;
        e.2 += 1;
    }
    for (bus, (sx, sy, cnt)) in bus_acc {
        let c = (sx / cnt as f64, sy / cnt as f64);
        pos.insert(format!("port:{bus}"), c);
    }
    if let Some(cc) = cluster_centroids {
        for (k, &pt) in cc {
            pos.insert(k.clone(), pt);
        }
    }

    let mut hpwl = 0.0f64;
    let mut weighted_hpwl = 0.0f64;

    for he in &pack.hypergraph_summary.hyperedges {
        let mut x0 = f64::INFINITY;
        let mut x1 = f64::NEG_INFINITY;
        let mut y0 = f64::INFINITY;
        let mut y1 = f64::NEG_INFINITY;
        let mut cnt = 0usize;
        for node in &he.nodes {
            if let Some(&(px, py)) = pos.get(node) {
                x0 = x0.min(px);
                x1 = x1.max(px);
                y0 = y0.min(py);
                y1 = y1.max(py);
                cnt += 1;
            }
        }
        if cnt >= 2 {
            let span = (x1 - x0) + (y1 - y0);
            hpwl += span;
            let tw = he.timing_weight.max(1.0);
            weighted_hpwl += span * he.weight.max(0.1) * tw;
        }
    }

    for vl in &pack.hypergraph_summary.virtual_connections {
        if let (Some(&(ax, ay)), Some(&(bx, by))) = (pos.get(&vl.src), pos.get(&vl.dst)) {
            let d = (ax - bx).abs() + (ay - by).abs();
            hpwl += d;
            weighted_hpwl += d * vl.weight.max(0.05);
        }
    }

    // Manhattan bus WL across TOP sub-blocks
    let mut bus_wl = 0.0f64;
    let mut recycled_total = 0.0f64;
    if !sub_blocks.is_empty() {
        let mut sb_center: FxHashMap<&str, (f64, f64)> = FxHashMap::default();
        for sb in sub_blocks {
            recycled_total += sb.recycled_area_um2;
            sb_center.insert(
                sb.block_id.as_str(),
                (0.5 * (sb.bbox[0] + sb.bbox[2]), 0.5 * (sb.bbox[1] + sb.bbox[3])),
            );
        }
        for sb in sub_blocks {
            for bp in &sb.boundary_pins {
                let target = sb_center
                    .get(bp.peer_block.as_str())
                    .copied()
                    .unwrap_or(default_center);
                bus_wl += ((bp.x_um - target.0).abs() + (bp.y_um - target.1).abs())
                    * (bp.bit_width.max(1) as f64);
            }
        }
    }

    ProxyMetrics {
        hpwl_um: round4(hpwl),
        weighted_hpwl_um: round4(weighted_hpwl),
        macro_area_um2: round4(macro_area),
        core_area_um2: round4(core_area),
        core_open_pct,
        density_variance,
        manhattan_bus_wl_um: round4(bus_wl),
        recycled_area_pct: round4((100.0 * recycled_total / core_area).clamp(0.0, 100.0)),
        pin_facing_pct,
    }
}

pub fn evaluate_bundle(
    pack: &AutoPlacementInputPack,
    placements: &[MacroPlacementOut],
    sub_blocks: &[SubBlockPolygonOut],
    req: &PlacementRequest,
    cluster_centroids: Option<&FxHashMap<String, (f64, f64)>>,
) -> EvaluationBundle {
    let legality_check = check_legality(pack, placements, req);
    let (human_likeness_scores, core_open_pct, density_variance, pin_facing_pct) =
        compute_human_likeness_scores(pack, placements, req);
    let proxy_metrics = compute_proxy_metrics(
        pack,
        placements,
        sub_blocks,
        cluster_centroids,
        core_open_pct,
        density_variance,
        pin_facing_pct,
    );
    EvaluationBundle {
        legality_check,
        human_likeness_scores,
        proxy_metrics,
    }
}

/// Normalize macro placement entries (orient + oriented size) before checking/scoring.
pub fn normalize_placements(
    pack: &AutoPlacementInputPack,
    mut placements: Vec<MacroPlacementOut>,
    default_halo: f64,
) -> Vec<MacroPlacementOut> {
    let by_name: FxHashMap<&str, _> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|m| (m.inst_name.as_str(), m))
        .collect();
    for p in &mut placements {
        let def_o = normalize_def_orient(&p.orient);
        p.orient = def_o.to_string();
        p.openroad_orient = def_to_openroad_orient(def_o).to_string();
        if let Some(m) = by_name.get(p.inst_name.as_str()) {
            let (ow, oh) = oriented_size(m.width_um, m.height_um, def_o);
            p.width_um = round4(ow);
            p.height_um = round4(oh);
            if p.halo_um.iter().all(|&v| v <= 0.0) {
                if m.halo_um.iter().any(|&v| v > 0.0) {
                    p.halo_um = m.halo_um;
                } else {
                    p.halo_um = [default_halo; 4];
                }
            }
        }
    }
    placements
}

#[pyfunction]
#[pyo3(signature = (input_json, placements_json, request_json=None))]
pub fn evaluate_placement_metrics_rs(
    input_json: &str,
    placements_json: &str,
    request_json: Option<&str>,
) -> PyResult<String> {
    let pack: AutoPlacementInputPack = serde_json::from_str(input_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid input pack JSON: {e}")))?;
    let raw_placements: Vec<MacroPlacementOut> = serde_json::from_str(placements_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid placements JSON: {e}")))?;
    let req: PlacementRequest = match request_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s)
            .map_err(|e| PyValueError::new_err(format!("Invalid request JSON: {e}")))?,
        _ => PlacementRequest::default(),
    };
    let placements = normalize_placements(&pack, raw_placements, req.halo_um);
    let bundle = evaluate_bundle(&pack, &placements, &[], &req, None);
    serde_json::to_string(&bundle).map_err(|e| PyValueError::new_err(e.to_string()))
}
