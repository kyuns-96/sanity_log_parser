//! Clean-Slate & F/F-Unplaced Macro Placement Engine:
//! - Stage 1: Hier-RTLMP multi-level physical clustering (T_L -> T_P) + soft-cluster shaping + F/F hop virtual links
//! - Stage 2: Multi-threaded Rayon SA (TILOS 5-action schedule) + Re^2MaP Corner Packing Tree
//! - Stage 3: Temporary cluster-centroid pin orientation refinement (OpenROAD Issue #11279 pattern)
//! - Stage 4: MacroAgent 4-step regularity legalization + Halo/Channel + PDN Power-Strap grid snap + Legal Repair
use crate::auto_place_metrics::{evaluate_bundle, min_channel_um, normalize_placements};
use crate::auto_place_types::{
    def_to_openroad_orient, effective_hard_blockages, expand_rects_halo, macro_body_rects_local,
    normalize_def_orient, oriented_size, polygon_area, rect_inside_polygon, rects_overlap, round4,
    shift_rects, snap_to_step, transform_local_point, AutoPlacementInputPack, MacroInstanceSpec,
    MacroPlacementOut, PlacementCandidate, PlacementRequest, SplitMix64, ALL_DEF_ORIENTS,
};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;

const EPS: f64 = 0.02;

#[inline]
fn orient_index(orient: &str) -> usize {
    match normalize_def_orient(orient) {
        "N" => 0,
        "W" => 1,
        "S" => 2,
        "E" => 3,
        "FN" => 4,
        "FS" => 5,
        "FW" => 6,
        "FE" => 7,
        _ => 0,
    }
}

#[inline]
fn rects_inside_polygon_shifted(
    local_rects: &[[f64; 4]],
    dx: f64,
    dy: f64,
    poly: &[[f64; 2]],
    eps: f64,
) -> bool {
    local_rects
        .iter()
        .all(|&r| rect_inside_polygon([r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy], poly, eps))
}

#[inline]
fn rects_overlap_area_shifted(
    a: &[[f64; 4]],
    ax: f64,
    ay: f64,
    b: &[[f64; 4]],
    bx: f64,
    by: f64,
    eps: f64,
) -> f64 {
    let mut area = 0.0;
    for &ra in a {
        let a0 = ra[0] + ax;
        let a1 = ra[1] + ay;
        let a2 = ra[2] + ax;
        let a3 = ra[3] + ay;
        for &rb in b {
            let b0 = rb[0] + bx;
            let b1 = rb[1] + by;
            let b2 = rb[2] + bx;
            let b3 = rb[3] + by;
            if a0 < b2 - eps && a2 > b0 + eps && a1 < b3 - eps && a3 > b1 + eps {
                area += (a2.min(b2) - a0.max(b0)).max(0.0) * (a3.min(b3) - a1.max(b1)).max(0.0);
            }
        }
    }
    area
}

#[derive(Debug, Clone)]
struct PhysicalCluster {
    id: String,
    hier_name: String,
    std_cell_count: u64,
    std_area_inflated: f64,
    macro_indices: Vec<usize>,
    /// Connection weights to other cluster/port/macro labels
    conn_sig: FxHashMap<String, f64>,
}

#[derive(Debug, Clone)]
struct MacroNode {
    idx: usize,
    spec: MacroInstanceSpec,
    master_w: f64,
    master_h: f64,
    halo: [f64; 4],
    locked: bool,
    fixed_x: f64,
    fixed_y: f64,
    fixed_orient: String,
    cluster_id: String,
    family_key: String,
    /// Connections to other macro indices: (other_idx, weight)
    macro_links: Vec<(usize, f64)>,
    /// Connections to fixed boundary ports: (x, y, weight)
    port_links: Vec<(f64, f64, f64)>,
    /// Connections to soft clusters: (cluster_id, weight)
    cluster_links: Vec<(String, f64)>,
    /// Optional preferred edge from guidance constraint
    preferred_edge: Option<String>,
    /// Optional fence bbox
    fence_bbox: Option<[f64; 4]>,
    /// True when this macro has a non-rectangular rectilinear polygon (e.g. 30~40-vertex Analog IP)
    is_poly: bool,
    /// Pre-decomposed local body sub-rectangles per orientation (indexed by `orient_index`)
    local_body_by_orient: [Vec<[f64; 4]>; 8],
    /// Pre-expanded local halo sub-rectangles per orientation (indexed by `orient_index`)
    local_halo_by_orient: [Vec<[f64; 4]>; 8],
    /// Exact silicon body area (sum of decomposed sub-rectangles)
    actual_area: f64,
    /// Preserved original placement coordinates (helps exact-fit polygon macros re-seat cleanly)
    orig_xy: Option<(f64, f64)>,
    /// Original DEF orientation
    orig_orient: &'static str,
}

#[derive(Debug, Clone)]
struct WorkingState {
    x: Vec<f64>,
    y: Vec<f64>,
    orient: Vec<&'static str>,
}

impl WorkingState {
    fn sizes(&self, nodes: &[MacroNode], i: usize) -> (f64, f64) {
        oriented_size(nodes[i].master_w, nodes[i].master_h, self.orient[i])
    }
    fn body_rect(&self, nodes: &[MacroNode], i: usize) -> [f64; 4] {
        let (ow, oh) = self.sizes(nodes, i);
        [self.x[i], self.y[i], self.x[i] + ow, self.y[i] + oh]
    }
    fn halo_rect(&self, nodes: &[MacroNode], i: usize) -> [f64; 4] {
        let (ow, oh) = self.sizes(nodes, i);
        let h = nodes[i].halo;
        [
            self.x[i] - h[0],
            self.y[i] - h[1],
            self.x[i] + ow + h[2],
            self.y[i] + oh + h[3],
        ]
    }
    #[inline]
    fn local_body<'a>(&self, nodes: &'a [MacroNode], i: usize) -> &'a [[f64; 4]] {
        &nodes[i].local_body_by_orient[orient_index(self.orient[i])]
    }
    #[inline]
    fn local_halo<'a>(&self, nodes: &'a [MacroNode], i: usize) -> &'a [[f64; 4]] {
        &nodes[i].local_halo_by_orient[orient_index(self.orient[i])]
    }
    fn halo_rects(&self, nodes: &[MacroNode], i: usize) -> Vec<[f64; 4]> {
        shift_rects(self.local_halo(nodes, i), self.x[i], self.y[i])
    }
}

// ---------------------------------------------------------------------------
// Stage 1: Hier-RTLMP Multi-level Physical Clustering (T_L -> T_P)
// ---------------------------------------------------------------------------

fn build_hier_rtlmp_clusters(
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
) -> (Vec<PhysicalCluster>, FxHashMap<String, String>) {
    let util = req.target_util.clamp(0.25, 0.95);
    let dead = req.target_dead_space.clamp(0.0, 0.50);
    let inflate = (1.0 + dead) / util;

    let macro_idx_by_name: FxHashMap<&str, usize> = pack
        .hypergraph_summary
        .macros
        .iter()
        .enumerate()
        .map(|(i, m)| (m.inst_name.as_str(), i))
        .collect();

    // Initialize T_P from logical hierarchy T_L (soft clusters)
    let mut clusters: Vec<PhysicalCluster> = pack
        .hypergraph_summary
        .soft_clusters
        .iter()
        .map(|sc| {
            let mut m_idxs: Vec<usize> = sc
                .member_macros
                .iter()
                .filter_map(|n| macro_idx_by_name.get(n.as_str()).copied())
                .collect();
            m_idxs.sort_unstable();
            m_idxs.dedup();
            PhysicalCluster {
                id: sc.id.clone(),
                hier_name: sc.hier_name.clone(),
                std_cell_count: sc.std_cell_count,
                std_area_inflated: sc.total_std_area_um2 * inflate,
                macro_indices: m_idxs,
                conn_sig: FxHashMap::default(),
            }
        })
        .collect();

    // Ensure every macro belongs to at least one physical cluster
    let mut covered_macros: FxHashSet<usize> = clusters
        .iter()
        .flat_map(|c| c.macro_indices.iter().copied())
        .collect();
    let mut extra_by_hier: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, m) in pack.hypergraph_summary.macros.iter().enumerate() {
        if !covered_macros.contains(&i) {
            let h = if m.hier_group.is_empty() {
                "(top)".to_string()
            } else {
                m.hier_group.clone()
            };
            extra_by_hier.entry(h).or_default().push(i);
            covered_macros.insert(i);
        }
    }
    for (h, idxs) in extra_by_hier {
        clusters.push(PhysicalCluster {
            id: format!("sc:{h}"),
            hier_name: h,
            std_cell_count: 0,
            std_area_inflated: 0.0,
            macro_indices: idxs,
            conn_sig: FxHashMap::default(),
        });
    }

    // Build connection signatures from hyperedges + F/F-hop virtual links
    let mut cid_by_label: FxHashMap<String, usize> = FxHashMap::default();
    for (ci, c) in clusters.iter().enumerate() {
        cid_by_label.insert(c.id.clone(), ci);
        cid_by_label.insert(c.hier_name.clone(), ci);
        for &mi in &c.macro_indices {
            let mn = &pack.hypergraph_summary.macros[mi].inst_name;
            cid_by_label.insert(mn.clone(), ci);
            cid_by_label.insert(format!("macro:{mn}"), ci);
        }
    }

    for he in &pack.hypergraph_summary.hyperedges {
        let w = he.weight.max(0.1) * he.timing_weight.max(1.0);
        let cids: Vec<usize> = he
            .nodes
            .iter()
            .filter_map(|n| cid_by_label.get(n).copied())
            .collect();
        for &a in &cids {
            for node in &he.nodes {
                *clusters[a].conn_sig.entry(node.clone()).or_default() += w;
            }
        }
    }
    for vl in &pack.hypergraph_summary.virtual_connections {
        if vl.min_hops > req.num_hop_thr {
            continue;
        }
        if let Some(&ci) = cid_by_label.get(&vl.src) {
            *clusters[ci].conn_sig.entry(vl.dst.clone()).or_default() += vl.weight;
        }
        if let Some(&ci) = cid_by_label.get(&vl.dst) {
            *clusters[ci].conn_sig.entry(vl.src.clone()).or_default() += vl.weight;
        }
    }

    let total_inst = clusters.iter().map(|c| c.std_cell_count).sum::<u64>().max(1);
    let total_macros = pack.hypergraph_summary.macros.len().max(1);
    let num_levels = req.num_levels.clamp(1, 3);
    let level_ratio = req.level_ratio.clamp(2.0, 20.0);

    // Multi-level dissolve oversized & merge undersized peer clusters (Hier-RTLMP)
    for level_id in 1..=num_levels {
        let denom = level_ratio.powi(level_id as i32);
        let max_num_inst = ((total_inst as f64) / denom).ceil().max(50.0) as u64;
        let min_num_inst = (max_num_inst / 2).max(1);
        let max_num_macro = ((total_macros as f64) / level_ratio.powi((level_id - 1) as i32))
            .ceil()
            .max(6.0) as usize;
        let min_num_macro = (max_num_macro / 2).max(1);

        // 1) Dissolve oversized clusters
        let mut next_clusters: Vec<PhysicalCluster> = Vec::with_capacity(clusters.len());
        for c in clusters {
            if c.macro_indices.len() > max_num_macro && c.macro_indices.len() >= 2 {
                // Split by master/bist family chunks
                let mut by_sub: BTreeMap<String, Vec<usize>> = BTreeMap::new();
                for &mi in &c.macro_indices {
                    let m = &pack.hypergraph_summary.macros[mi];
                    let key = m
                        .bist_group
                        .clone()
                        .unwrap_or_else(|| m.master.clone());
                    by_sub.entry(key).or_default().push(mi);
                }
                let parts = by_sub.len().max(1) as f64;
                for (sub_idx, (sub_k, idxs)) in by_sub.into_iter().enumerate() {
                    next_clusters.push(PhysicalCluster {
                        id: format!("{}#d{}_{}", c.id, level_id, sub_idx),
                        hier_name: format!("{}/{}", c.hier_name, sub_k),
                        std_cell_count: (c.std_cell_count as f64 / parts).round() as u64,
                        std_area_inflated: c.std_area_inflated / parts,
                        macro_indices: idxs,
                        conn_sig: c.conn_sig.clone(),
                    });
                }
            } else {
                next_clusters.push(c);
            }
        }
        clusters = next_clusters;

        // 2) Merge undersized peer clusters with strongest connection signature similarity
        if clusters.len() > 2 {
            let mut merged_into: Vec<Option<usize>> = vec![None; clusters.len()];
            for i in 0..clusters.len() {
                if merged_into[i].is_some() {
                    continue;
                }
                let is_small = clusters[i].std_cell_count < min_num_inst
                    && clusters[i].macro_indices.len() < min_num_macro;
                if !is_small {
                    continue;
                }
                let mut best_j: Option<usize> = None;
                let mut best_sim = 0.0f64;
                for j in 0..clusters.len() {
                    if i == j || merged_into[j].is_some() {
                        continue;
                    }
                    if clusters[i].macro_indices.len() + clusters[j].macro_indices.len() > max_num_macro {
                        continue;
                    }
                    // Cosine similarity on connection signatures
                    let mut dot = 0.0;
                    let mut na = 0.0;
                    let mut nb = 0.0;
                    for (k, &va) in &clusters[i].conn_sig {
                        na += va * va;
                        if let Some(&vb) = clusters[j].conn_sig.get(k) {
                            dot += va * vb;
                        }
                    }
                    for &vb in clusters[j].conn_sig.values() {
                        nb += vb * vb;
                    }
                    let sim = if na > 0.0 && nb > 0.0 {
                        dot / (na.sqrt() * nb.sqrt())
                    } else if clusters[i].hier_name.split('/').next()
                        == clusters[j].hier_name.split('/').next()
                    {
                        0.25
                    } else {
                        0.0
                    };
                    if sim > best_sim {
                        best_sim = sim;
                        best_j = Some(j);
                    }
                }
                if let Some(j) = best_j {
                    if best_sim >= 0.2 {
                        merged_into[i] = Some(j);
                    }
                }
            }
            for i in 0..clusters.len() {
                if let Some(mut dst) = merged_into[i] {
                    while let Some(next) = merged_into[dst] {
                        if next == i || next == dst {
                            break;
                        }
                        dst = next;
                    }
                    if dst != i {
                        let moved_cnt = clusters[i].std_cell_count;
                        let moved_area = clusters[i].std_area_inflated;
                        let moved_macros = std::mem::take(&mut clusters[i].macro_indices);
                        let moved_sig = std::mem::take(&mut clusters[i].conn_sig);
                        clusters[dst].std_cell_count += moved_cnt;
                        clusters[dst].std_area_inflated += moved_area;
                        clusters[dst].macro_indices.extend(moved_macros);
                        for (k, v) in moved_sig {
                            *clusters[dst].conn_sig.entry(k).or_default() += v;
                        }
                    }
                }
            }
            clusters = clusters
                .into_iter()
                .enumerate()
                .filter(|(i, _)| merged_into[*i].is_none())
                .map(|(_, c)| c)
                .collect();
        }
    }

    let mut macro_to_cluster: FxHashMap<String, String> = FxHashMap::default();
    for c in &clusters {
        for &mi in &c.macro_indices {
            macro_to_cluster.insert(
                pack.hypergraph_summary.macros[mi].inst_name.clone(),
                c.id.clone(),
            );
        }
    }
    (clusters, macro_to_cluster)
}

fn build_macro_nodes(
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
    macro_to_cluster: &FxHashMap<String, String>,
) -> Vec<MacroNode> {
    let locked_map: FxHashMap<&str, _> = req
        .locked_macros
        .iter()
        .map(|l| (l.inst_name.as_str(), l))
        .collect();
    let idx_by_name: FxHashMap<&str, usize> = pack
        .hypergraph_summary
        .macros
        .iter()
        .enumerate()
        .map(|(i, m)| (m.inst_name.as_str(), i))
        .collect();

    // Average boundary port coordinates by bus & exact pin name
    let mut port_pos: FxHashMap<String, (f64, f64)> = FxHashMap::default();
    let mut bus_acc: FxHashMap<String, (f64, f64, usize)> = FxHashMap::default();
    for p in &pack.boundary_pins {
        port_pos.insert(format!("port:{}", p.name), (p.x_um, p.y_um));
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
        port_pos.insert(format!("port:{bus}"), (sx / cnt as f64, sy / cnt as f64));
    }

    let default_halo = req.halo_um.clamp(0.0, 20.0);
    let mut nodes: Vec<MacroNode> = pack
        .hypergraph_summary
        .macros
        .iter()
        .enumerate()
        .map(|(idx, m)| {
            let locked_ov = locked_map.get(m.inst_name.as_str()).copied();
            let is_locked = locked_ov.is_some() || (m.locked && m.llx.is_some() && m.lly.is_some());
            let fixed_orient = locked_ov
                .map(|l| normalize_def_orient(&l.orient).to_string())
                .unwrap_or_else(|| normalize_def_orient(&m.orient).to_string());
            let fixed_x = locked_ov.map(|l| l.llx).or(m.llx).unwrap_or(0.0);
            let fixed_y = locked_ov.map(|l| l.lly).or(m.lly).unwrap_or(0.0);
            let halo = locked_ov
                .and_then(|l| l.halo_um)
                .unwrap_or_else(|| {
                    if is_locked || m.halo_um.iter().any(|&v| v > 0.0) {
                        m.halo_um
                    } else {
                        [default_halo; 4]
                    }
                });
            let (mw, mh) = pack
                .macro_masters
                .get(&m.master)
                .map(|mm| (mm.width_um, mm.height_um))
                .unwrap_or((m.width_um, m.height_um));
            let cluster_id = macro_to_cluster
                .get(&m.inst_name)
                .cloned()
                .unwrap_or_else(|| format!("sc:{}", m.hier_group));
            let family_key = format!(
                "{}|{}|{}",
                m.bist_group.as_deref().unwrap_or(""),
                m.hier_group,
                m.master
            );
            let eff_mw = mw.max(0.5);
            let eff_mh = mh.max(0.5);
            let orig_orient = normalize_def_orient(&m.orient);
            let orig_xy = match (m.orig_llx.or(m.llx), m.orig_lly.or(m.lly)) {
                (Some(ox), Some(oy)) => Some((ox, oy)),
                _ => None,
            };
            let local_body_by_orient: [Vec<[f64; 4]>; 8] = std::array::from_fn(|oi| {
                macro_body_rects_local(&m.polygon, eff_mw, eff_mh, ALL_DEF_ORIENTS[oi])
            });
            let local_halo_by_orient: [Vec<[f64; 4]>; 8] = std::array::from_fn(|oi| {
                expand_rects_halo(&local_body_by_orient[oi], halo)
            });
            let actual_area: f64 = local_body_by_orient[0]
                .iter()
                .map(|r| (r[2] - r[0]).max(0.0) * (r[3] - r[1]).max(0.0))
                .sum::<f64>()
                .max(0.25);
            let is_poly = m.polygon.len() >= 3
                && (local_body_by_orient[0].len() > 1
                    || (actual_area - eff_mw * eff_mh).abs() > 1.0);
            MacroNode {
                idx,
                spec: m.clone(),
                master_w: eff_mw,
                master_h: eff_mh,
                halo,
                locked: is_locked,
                fixed_x,
                fixed_y,
                fixed_orient,
                cluster_id,
                family_key,
                macro_links: Vec::new(),
                port_links: Vec::new(),
                cluster_links: Vec::new(),
                preferred_edge: None,
                fence_bbox: None,
                is_poly,
                local_body_by_orient,
                local_halo_by_orient,
                actual_area,
                orig_xy,
                orig_orient,
            }
        })
        .collect();

    // Apply guidance constraints & fence regions
    for g in &req.guidance_constraints {
        if g.kind.eq_ignore_ascii_case("boundary_affinity") {
            if let Some(ref edge) = g.edge {
                for t in &g.targets {
                    for n in &mut nodes {
                        if n.spec.inst_name == *t
                            || n.spec.hier_group.starts_with(t.as_str())
                            || n.cluster_id == *t
                        {
                            n.preferred_edge = Some(edge.to_ascii_lowercase());
                        }
                    }
                }
            }
        }
    }
    for fence in &req.fence_regions {
        for t in &fence.members {
            for n in &mut nodes {
                if n.spec.inst_name == *t || n.spec.hier_group.starts_with(t.as_str()) {
                    n.fence_bbox = Some(fence.bbox);
                }
            }
        }
    }

    // Aggregate direct hyperedges & F/F-hop virtual connections
    let mut pair_weights: Vec<FxHashMap<usize, f64>> = vec![FxHashMap::default(); nodes.len()];
    let mut port_weights: Vec<FxHashMap<String, f64>> = vec![FxHashMap::default(); nodes.len()];
    let mut clus_weights: Vec<FxHashMap<String, f64>> = vec![FxHashMap::default(); nodes.len()];

    let resolve_macro = |label: &str| -> Option<usize> {
        idx_by_name
            .get(label)
            .or_else(|| label.strip_prefix("macro:").and_then(|s| idx_by_name.get(s)))
            .copied()
    };

    for he in &pack.hypergraph_summary.hyperedges {
        let w = he.weight.max(0.1) * he.timing_weight.max(1.0);
        let mut m_members: Vec<usize> = Vec::new();
        let mut p_members: Vec<String> = Vec::new();
        let mut c_members: Vec<String> = Vec::new();
        for n in &he.nodes {
            if let Some(mi) = resolve_macro(n) {
                m_members.push(mi);
            } else if port_pos.contains_key(n) {
                p_members.push(n.clone());
            } else if n.starts_with("sc:") {
                c_members.push(n.clone());
            }
        }
        for &a in &m_members {
            for &b in &m_members {
                if a != b {
                    *pair_weights[a].entry(b).or_default() += w;
                }
            }
            for p in &p_members {
                *port_weights[a].entry(p.clone()).or_default() += w;
            }
            for c in &c_members {
                *clus_weights[a].entry(c.clone()).or_default() += w;
            }
        }
    }

    for vl in &pack.hypergraph_summary.virtual_connections {
        if vl.min_hops > req.num_hop_thr || vl.weight <= 0.0 {
            continue;
        }
        let w = vl.weight * 1.5; // F/F-hop virtual connection drives clean-slate dataflow
        let a_m = resolve_macro(&vl.src);
        let b_m = resolve_macro(&vl.dst);
        match (a_m, b_m) {
            (Some(a), Some(b)) if a != b => {
                *pair_weights[a].entry(b).or_default() += w;
                *pair_weights[b].entry(a).or_default() += w;
            }
            (Some(a), None) => {
                if port_pos.contains_key(&vl.dst) {
                    *port_weights[a].entry(vl.dst.clone()).or_default() += w;
                } else if vl.dst.starts_with("sc:") {
                    *clus_weights[a].entry(vl.dst.clone()).or_default() += w;
                }
            }
            (None, Some(b)) => {
                if port_pos.contains_key(&vl.src) {
                    *port_weights[b].entry(vl.src.clone()).or_default() += w;
                } else if vl.src.starts_with("sc:") {
                    *clus_weights[b].entry(vl.src.clone()).or_default() += w;
                }
            }
            _ => {}
        }
    }

    for i in 0..nodes.len() {
        let mut ml: Vec<(usize, f64)> = pair_weights[i].drain().collect();
        ml.sort_unstable_by_key(|e| e.0);
        nodes[i].macro_links = ml;
        let mut pl: Vec<(f64, f64, f64)> = port_weights[i]
            .drain()
            .filter_map(|(k, w)| port_pos.get(&k).map(|&(x, y)| (x, y, w)))
            .collect();
        pl.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
        nodes[i].port_links = pl;
        let mut cl: Vec<(String, f64)> = clus_weights[i].drain().collect();
        cl.sort_by(|a, b| a.0.cmp(&b.0));
        nodes[i].cluster_links = cl;
    }

    nodes
}

// ---------------------------------------------------------------------------
// Legal Slot Finder & Initializers (Spiral, Greedy, Re^2MaP Corner Packing Tree)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn position_legal_against(
    local_body: &[[f64; 4]],
    local_halo: &[[f64; 4]],
    x: f64,
    y: f64,
    core_poly: &[[f64; 2]],
    hard_blockages: &[[f64; 4]],
    placed_halos: &[[f64; 4]],
    fence: Option<[f64; 4]>,
) -> bool {
    for &rb in local_body {
        let b = [rb[0] + x, rb[1] + y, rb[2] + x, rb[3] + y];
        if !rect_inside_polygon(b, core_poly, EPS) {
            return false;
        }
        if let Some(f) = fence {
            if b[0] < f[0] - EPS || b[1] < f[1] - EPS || b[2] > f[2] + EPS || b[3] > f[3] + EPS {
                return false;
            }
        }
        for &blk in hard_blockages {
            if rects_overlap(b, blk, EPS) {
                return false;
            }
        }
    }
    for &rh in local_halo {
        let h = [rh[0] + x, rh[1] + y, rh[2] + x, rh[3] + y];
        for &ph in placed_halos {
            if rects_overlap(h, ph, EPS) {
                return false;
            }
        }
    }
    true
}

/// Deterministic nearest legal placement search around `(target_x, target_y)`,
/// falling back to boundary-ring & grid sweep so legal placement is always found whenever space exists.
#[allow(clippy::too_many_arguments)]
fn find_legal_position(
    target_x: f64,
    target_y: f64,
    ow: f64,
    oh: f64,
    halo: [f64; 4],
    local_body: &[[f64; 4]],
    local_halo: &[[f64; 4]],
    orig_xy: Option<(f64, f64)>,
    is_poly: bool,
    core_bbox: [f64; 4],
    core_poly: &[[f64; 2]],
    hard_blockages: &[[f64; 4]],
    placed_halos: &[[f64; 4]],
    fence: Option<[f64; 4]>,
    step_x: f64,
    step_y: f64,
) -> Option<(f64, f64)> {
    let min_x = core_bbox[0];
    let max_x = (core_bbox[2] - ow).max(min_x);
    let min_y = core_bbox[1];
    let max_y = (core_bbox[3] - oh).max(min_y);

    let test = |cx: f64, cy: f64, use_fence: bool| -> Option<(f64, f64)> {
        let x = cx.clamp(min_x, max_x);
        let y = cy.clamp(min_y, max_y);
        if position_legal_against(
            local_body,
            local_halo,
            x,
            y,
            core_poly,
            hard_blockages,
            placed_halos,
            if use_fence { fence } else { None },
        ) {
            Some((round4(x), round4(y)))
        } else {
            None
        }
    };

    if let Some(p) = test(target_x, target_y, true) {
        return Some(p);
    }
    if is_poly {
        if let Some((ox, oy)) = orig_xy {
            if let Some(p) = test(ox, oy, true).or_else(|| test(ox, oy, false)) {
                return Some(p);
            }
        }
    }

    // 1) Candidate coordinates derived from core walls, polygon vertices & existing obstacle edges
    let mut xs: Vec<f64> = vec![min_x, max_x, target_x.clamp(min_x, max_x)];
    let mut ys: Vec<f64> = vec![min_y, max_y, target_y.clamp(min_y, max_y)];
    if let Some((ox, oy)) = orig_xy {
        xs.push(ox.clamp(min_x, max_x));
        ys.push(oy.clamp(min_y, max_y));
    }
    for &[vx, vy] in core_poly {
        xs.push(vx.clamp(min_x, max_x));
        xs.push((vx - ow).clamp(min_x, max_x));
        ys.push(vy.clamp(min_y, max_y));
        ys.push((vy - oh).clamp(min_y, max_y));
        if is_poly {
            for &rb in local_body {
                xs.push((vx - rb[0]).clamp(min_x, max_x));
                xs.push((vx - rb[2]).clamp(min_x, max_x));
                ys.push((vy - rb[1]).clamp(min_y, max_y));
                ys.push((vy - rb[3]).clamp(min_y, max_y));
            }
        }
    }
    for &ph in placed_halos {
        // Include exact-fit (0 margin) AND +0.02 margin coords so tight cavities succeed cleanly
        xs.push((ph[2] + halo[0]).clamp(min_x, max_x));
        xs.push((ph[2] + halo[0] + 0.02).clamp(min_x, max_x));
        xs.push((ph[0] - ow - halo[2]).clamp(min_x, max_x));
        xs.push((ph[0] - ow - halo[2] - 0.02).clamp(min_x, max_x));
        xs.push((ph[0] + halo[0]).clamp(min_x, max_x));
        xs.push((ph[2] - ow - halo[2]).clamp(min_x, max_x));
        ys.push((ph[3] + halo[1]).clamp(min_y, max_y));
        ys.push((ph[3] + halo[1] + 0.02).clamp(min_y, max_y));
        ys.push((ph[1] - oh - halo[3]).clamp(min_y, max_y));
        ys.push((ph[1] - oh - halo[3] - 0.02).clamp(min_y, max_y));
        ys.push((ph[1] + halo[1]).clamp(min_y, max_y));
        ys.push((ph[3] - oh - halo[3]).clamp(min_y, max_y));
    }
    for &b in hard_blockages {
        xs.push(b[2].clamp(min_x, max_x));
        xs.push((b[2] + 0.02).clamp(min_x, max_x));
        xs.push((b[0] - ow).clamp(min_x, max_x));
        xs.push((b[0] - ow - 0.02).clamp(min_x, max_x));
        ys.push(b[3].clamp(min_y, max_y));
        ys.push((b[3] + 0.02).clamp(min_y, max_y));
        ys.push((b[1] - oh).clamp(min_y, max_y));
        ys.push((b[1] - oh - 0.02).clamp(min_y, max_y));
    }
    // Always add coarse grid samples across core (never starved by large macro counts)
    let sx = step_x.max((core_bbox[2] - core_bbox[0]) / 24.0).max(1.0);
    let sy = step_y.max((core_bbox[3] - core_bbox[1]) / 24.0).max(1.0);
    let mut gx = min_x;
    let mut g_cnt = 0usize;
    while gx <= max_x + 1e-6 && g_cnt < 32 {
        xs.push(gx);
        gx += sx;
        g_cnt += 1;
    }
    let mut gy = min_y;
    g_cnt = 0;
    while gy <= max_y + 1e-6 && g_cnt < 32 {
        ys.push(gy);
        gy += sy;
        g_cnt += 1;
    }
    xs.sort_by(|a, b| a.total_cmp(b));
    xs.dedup_by(|a, b| (*a - *b).abs() < 0.25);
    ys.sort_by(|a, b| a.total_cmp(b));
    ys.dedup_by(|a, b| (*a - *b).abs() < 0.25);
    if xs.len() > 320 {
        let stride = (xs.len() + 319) / 320;
        let last = *xs.last().unwrap();
        xs = xs
            .into_iter()
            .enumerate()
            .filter(|(i, _)| i % stride == 0)
            .map(|(_, v)| v)
            .collect();
        if (*xs.last().unwrap() - last).abs() > 0.25 {
            xs.push(last);
        }
    }
    if ys.len() > 320 {
        let stride = (ys.len() + 319) / 320;
        let last = *ys.last().unwrap();
        ys = ys
            .into_iter()
            .enumerate()
            .filter(|(i, _)| i % stride == 0)
            .map(|(_, v)| v)
            .collect();
        if (*ys.last().unwrap() - last).abs() > 0.25 {
            ys.push(last);
        }
    }

    for use_fence in [true, false] {
        let mut best: Option<(f64, f64, f64)> = None;
        for &x in &xs {
            for &y in &ys {
                let d = (x - target_x).abs() + (y - target_y).abs();
                if best.map_or(false, |b| d >= b.2) {
                    continue;
                }
                if let Some((lx, ly)) = test(x, y, use_fence) {
                    best = Some((lx, ly, d));
                }
            }
        }
        if let Some((lx, ly, _)) = best {
            return Some((lx, ly));
        }
        if fence.is_none() {
            break;
        }
    }
    None
}

fn initialize_state(
    nodes: &[MacroNode],
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
    strategy: &str,
    rng: &mut SplitMix64,
) -> WorkingState {
    let n = nodes.len();
    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(pack, req)
        .into_iter()
        .map(|(_, bbox)| bbox)
        .collect();
    let mut x = vec![core_bbox[0]; n];
    let mut y = vec![core_bbox[1]; n];
    let mut orient: Vec<&'static str> = nodes
        .iter()
        .map(|nd| if nd.is_poly { nd.orig_orient } else { "N" })
        .collect();
    let mut placed_halos: Vec<[f64; 4]> = Vec::with_capacity(n * 2);

    // 1) Locked macros first (push ALL rectilinear halo sub-rects so concave cavities remain open!)
    for node in nodes {
        if node.locked {
            let o = normalize_def_orient(&node.fixed_orient);
            let oi = orient_index(o);
            x[node.idx] = node.fixed_x;
            y[node.idx] = node.fixed_y;
            orient[node.idx] = o;
            placed_halos.extend(shift_rects(
                &node.local_halo_by_orient[oi],
                node.fixed_x,
                node.fixed_y,
            ));
        }
    }

    // Order free macros: complex polygon macros FIRST, then family group & actual area descending
    let mut free_order: Vec<usize> = nodes.iter().filter(|m| !m.locked).map(|m| m.idx).collect();
    free_order.sort_by(|&a, &b| {
        nodes[b]
            .is_poly
            .cmp(&nodes[a].is_poly)
            .then_with(|| nodes[a].family_key.cmp(&nodes[b].family_key))
            .then_with(|| nodes[b].actual_area.total_cmp(&nodes[a].actual_area))
    });

    let cw = (core_bbox[2] - core_bbox[0]).max(1.0);
    let ch = (core_bbox[3] - core_bbox[1]).max(1.0);
    let step_x = pack.pdn_spec.snap_pitch_x_um.unwrap_or(cw / 24.0).max(2.0);
    let step_y = pack.pdn_spec.snap_pitch_y_um.unwrap_or(ch / 24.0).max(2.0);

    // Assign initial targets along Spiral / Greedy / Re^2MaP Corner Packing Tree
    let total_free = free_order.len().max(1);
    for (rank, &mi) in free_order.iter().enumerate() {
        let node = &nodes[mi];
        let o = orient[mi];
        let oi = orient_index(o);
        let (ow, oh) = oriented_size(node.master_w, node.master_h, o);
        let (tx, ty) = if node.is_poly {
            node.orig_xy.unwrap_or((core_bbox[0], core_bbox[1]))
        } else if let Some(ref edge) = node.preferred_edge {
            let frac = (rank as f64 + 0.5) / total_free as f64;
            match edge.as_str() {
                "left" => (core_bbox[0], core_bbox[1] + frac * (ch - oh).max(0.0)),
                "right" => (core_bbox[2] - ow, core_bbox[1] + frac * (ch - oh).max(0.0)),
                "top" => (core_bbox[0] + frac * (cw - ow).max(0.0), core_bbox[3] - oh),
                _ => (core_bbox[0] + frac * (cw - ow).max(0.0), core_bbox[1]),
            }
        } else if !node.port_links.is_empty() && strategy != "greedy" {
            // Pull strongly toward linked boundary I/O centroid projected onto nearest core wall
            let mut sx = 0.0;
            let mut sy = 0.0;
            let mut sw = 0.0;
            for &(px, py, w) in &node.port_links {
                sx += px * w;
                sy += py * w;
                sw += w;
            }
            let ax = sx / sw.max(1e-6);
            let ay = sy / sw.max(1e-6);
            let d_l = (ax - core_bbox[0]).abs();
            let d_r = (core_bbox[2] - ax).abs();
            let d_b = (ay - core_bbox[1]).abs();
            let d_t = (core_bbox[3] - ay).abs();
            let min_d = d_l.min(d_r).min(d_b).min(d_t);
            if (min_d - d_l).abs() < 1e-6 {
                (core_bbox[0], (ay - 0.5 * oh).clamp(core_bbox[1], core_bbox[3] - oh))
            } else if (min_d - d_r).abs() < 1e-6 {
                (core_bbox[2] - ow, (ay - 0.5 * oh).clamp(core_bbox[1], core_bbox[3] - oh))
            } else if (min_d - d_b).abs() < 1e-6 {
                ((ax - 0.5 * ow).clamp(core_bbox[0], core_bbox[2] - ow), core_bbox[1])
            } else {
                ((ax - 0.5 * ow).clamp(core_bbox[0], core_bbox[2] - ow), core_bbox[3] - oh)
            }
        } else if strategy == "corner_packing_tree" {
            // Re^2MaP Corner Packing Tree: distribute families into the 4 corners
            let corner = (rank * 4 / total_free).min(3);
            match corner {
                0 => (core_bbox[0], core_bbox[1]),
                1 => (core_bbox[2] - ow, core_bbox[1]),
                2 => (core_bbox[2] - ow, core_bbox[3] - oh),
                _ => (core_bbox[0], core_bbox[3] - oh),
            }
        } else if strategy == "greedy" {
            (core_bbox[0], core_bbox[1])
        } else {
            // TILOS Spiral placement wrapping around core perimeter
            let perim = 2.0 * (cw + ch);
            let s = ((rank as f64 + 0.15 * rng.next_f64()) / total_free as f64) * perim;
            if s < cw {
                (core_bbox[0] + s, core_bbox[1])
            } else if s < cw + ch {
                (core_bbox[2] - ow, core_bbox[1] + (s - cw))
            } else if s < 2.0 * cw + ch {
                (core_bbox[2] - ow - (s - cw - ch), core_bbox[3] - oh)
            } else {
                (core_bbox[0], core_bbox[3] - oh - (s - 2.0 * cw - ch))
            }
        };

        let mut placed_opt = find_legal_position(
            tx,
            ty,
            ow,
            oh,
            node.halo,
            &node.local_body_by_orient[oi],
            &node.local_halo_by_orient[oi],
            node.orig_xy,
            node.is_poly,
            core_bbox,
            &core_poly,
            &hard_blockages,
            &placed_halos,
            node.fence_bbox,
            step_x,
            step_y,
        );
        let mut chosen_oi = oi;
        if placed_opt.is_none() && node.is_poly {
            for (alt_oi, &alt_o) in ALL_DEF_ORIENTS.iter().enumerate() {
                if alt_oi == oi {
                    continue;
                }
                let (aw, ah) = oriented_size(node.master_w, node.master_h, alt_o);
                if let Some(p) = find_legal_position(
                    tx,
                    ty,
                    aw,
                    ah,
                    node.halo,
                    &node.local_body_by_orient[alt_oi],
                    &node.local_halo_by_orient[alt_oi],
                    node.orig_xy,
                    true,
                    core_bbox,
                    &core_poly,
                    &hard_blockages,
                    &placed_halos,
                    node.fence_bbox,
                    step_x,
                    step_y,
                ) {
                    orient[mi] = alt_o;
                    chosen_oi = alt_oi;
                    placed_opt = Some(p);
                    break;
                }
            }
        }
        let (lx, ly) = placed_opt.unwrap_or((
            tx.clamp(core_bbox[0], (core_bbox[2] - ow).max(core_bbox[0])),
            ty.clamp(core_bbox[1], (core_bbox[3] - oh).max(core_bbox[1])),
        ));
        x[mi] = lx;
        y[mi] = ly;
        placed_halos.extend(shift_rects(&node.local_halo_by_orient[chosen_oi], lx, ly));
    }

    WorkingState { x, y, orient }
}

// ---------------------------------------------------------------------------
// Stage 2: Fast Incremental SA Cost & TILOS 5-Action Schedule
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct ProfileWeights {
    w_wl: f64,
    w_density: f64,
    w_cong: f64,
    w_boundary: f64,
    w_notch: f64,
    w_family: f64,
}

fn fast_sa_cost(
    state: &WorkingState,
    nodes: &[MacroNode],
    core_bbox: [f64; 4],
    core_poly: &[[f64; 2]],
    hard_blockages: &[[f64; 4]],
    pw: ProfileWeights,
) -> f64 {
    let cw = (core_bbox[2] - core_bbox[0]).max(1.0);
    let ch = (core_bbox[3] - core_bbox[1]).max(1.0);
    let diag = (cw + ch).max(1.0);
    let n = nodes.len();

    let mut wl = 0.0f64;
    let mut overlap_pen = 0.0f64;
    let mut oob_pen = 0.0f64;
    let mut boundary_pen = 0.0f64;
    let mut family_pen = 0.0f64;

    // 4x4 coarse density / congestion grid
    let mut tile = [0.0f64; 16];
    let tile_area = (cw * ch / 16.0).max(1.0);

    for i in 0..n {
        let xi = state.x[i];
        let yi = state.y[i];
        let b = state.body_rect(nodes, i);
        let h = state.halo_rect(nodes, i);
        let local_b = state.local_body(nodes, i);
        let local_h = state.local_halo(nodes, i);
        let cx = 0.5 * (b[0] + b[2]);
        let cy = 0.5 * (b[1] + b[3]);

        // Exact rectilinear containment & blockage penalty
        if !rects_inside_polygon_shifted(local_b, xi, yi, core_poly, EPS) {
            let ex = (core_bbox[0] - b[0]).max(0.0) + (b[2] - core_bbox[2]).max(0.0);
            let ey = (core_bbox[1] - b[1]).max(0.0) + (b[3] - core_bbox[3]).max(0.0);
            oob_pen += 50.0 + (ex + ey) / diag * 20.0;
        }
        if let Some(f) = nodes[i].fence_bbox {
            let ex = (f[0] - b[0]).max(0.0) + (b[2] - f[2]).max(0.0);
            let ey = (f[1] - b[1]).max(0.0) + (b[3] - f[3]).max(0.0);
            if ex + ey > EPS {
                oob_pen += 5.0 * (ex + ey) / diag;
            }
        }
        for &blk in hard_blockages {
            if rects_overlap(b, blk, EPS) {
                let ov_area = rects_overlap_area_shifted(local_b, xi, yi, &[blk], 0.0, 0.0, EPS);
                if ov_area > 0.0 {
                    overlap_pen += 40.0 + ov_area / (cw * ch).max(1.0) * 100.0;
                }
            }
        }

        // Exact rectilinear pairwise macro halo overlap & family compactness
        for j in (i + 1)..n {
            let hb = state.halo_rect(nodes, j);
            if rects_overlap(h, hb, EPS) {
                let ov_area = rects_overlap_area_shifted(
                    local_h,
                    xi,
                    yi,
                    state.local_halo(nodes, j),
                    state.x[j],
                    state.y[j],
                    EPS,
                );
                if ov_area > 0.0 {
                    overlap_pen += 30.0 + ov_area / (cw * ch).max(1.0) * 120.0;
                }
            }
            if nodes[i].family_key == nodes[j].family_key {
                let bj = state.body_rect(nodes, j);
                let jx = 0.5 * (bj[0] + bj[2]);
                let jy = 0.5 * (bj[1] + bj[3]);
                family_pen += ((cx - jx).abs() + (cy - jy).abs()) / diag;
            }
        }

        // Wirelength to linked macros & boundary I/O ports
        for &(other, w) in &nodes[i].macro_links {
            if other > i {
                let bo = state.body_rect(nodes, other);
                let ox = 0.5 * (bo[0] + bo[2]);
                let oy = 0.5 * (bo[1] + bo[3]);
                wl += w * ((cx - ox).abs() + (cy - oy).abs()) / diag;
            }
        }
        for &(px, py, w) in &nodes[i].port_links {
            wl += w * ((cx - px).abs() + (cy - py).abs()) / diag;
        }

        // Boundary affinity & notch penalty (encourages macros to hug walls cleanly)
        let d_edge = (b[0] - core_bbox[0])
            .min(core_bbox[2] - b[2])
            .min(b[1] - core_bbox[1])
            .min(core_bbox[3] - b[3])
            .max(0.0);
        boundary_pen += d_edge / diag;
        if let Some(ref edge) = nodes[i].preferred_edge {
            let pref_d = match edge.as_str() {
                "left" => (b[0] - core_bbox[0]).abs(),
                "right" => (core_bbox[2] - b[2]).abs(),
                "top" => (core_bbox[3] - b[3]).abs(),
                _ => (b[1] - core_bbox[1]).abs(),
            };
            boundary_pen += 2.5 * pref_d / diag;
        }

        for &rb in local_b {
            let scx = xi + 0.5 * (rb[0] + rb[2]);
            let scy = yi + 0.5 * (rb[1] + rb[3]);
            let gx = (((scx - core_bbox[0]) / cw * 4.0).floor() as isize).clamp(0, 3) as usize;
            let gy = (((scy - core_bbox[1]) / ch * 4.0).floor() as isize).clamp(0, 3) as usize;
            tile[gy * 4 + gx] += ((rb[2] - rb[0]) * (rb[3] - rb[1])) / tile_area;
        }
    }

    // Density & center-congestion penalty (preserve open center for std cells)
    let mean_t: f64 = tile.iter().sum::<f64>() / 16.0;
    let den_var: f64 = tile.iter().map(|v| (v - mean_t).powi(2)).sum::<f64>() / 16.0;
    let center_occ = (tile[5] + tile[6] + tile[9] + tile[10]) * 0.25;
    let norm_n = n.max(1) as f64;

    pw.w_wl * (wl / norm_n)
        + pw.w_density * den_var
        + pw.w_cong * center_occ
        + pw.w_boundary * (boundary_pen / norm_n)
        + pw.w_notch * (center_occ * 0.6 + boundary_pen / norm_n * 0.4)
        + pw.w_family * (family_pen / (norm_n * norm_n).max(1.0))
        + oob_pen
        + overlap_pen
}

fn run_tilos_sa(
    mut state: WorkingState,
    nodes: &[MacroNode],
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
    pw: ProfileWeights,
    rng: &mut SplitMix64,
) -> (WorkingState, usize) {
    let free: Vec<usize> = nodes.iter().filter(|m| !m.locked).map(|m| m.idx).collect();
    if free.is_empty() {
        return (state, 0);
    }
    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(pack, req)
        .into_iter()
        .map(|(_, bbox)| bbox)
        .collect();
    let cw = (core_bbox[2] - core_bbox[0]).max(1.0);
    let ch = (core_bbox[3] - core_bbox[1]).max(1.0);

    // Cap total evaluations so 4-core CPU stays snappy even for large macro counts
    let steps = req.sa_iters.clamp(200, 20000);
    let per_step = (2 * free.len()).clamp(2, 24);
    let total_evals = (steps * per_step).min(24_000);
    let eff_steps = (total_evals / per_step).max(40);

    let t_max = req.max_temperature.max(1e-6);
    let t_min = req.min_temperature.min(t_max * 0.1).max(1e-9);
    let log_ratio = (t_min / t_max).ln();

    let mut cur_cost = fast_sa_cost(&state, nodes, core_bbox, &core_poly, &hard_blockages, pw);
    let mut best_state = state.clone();
    let mut best_cost = cur_cost;
    let mut eval_count = 0usize;

    for step in 0..eff_steps {
        let frac = step as f64 / eff_steps.max(1) as f64;
        // TILOS cooling schedule: t = t_max * exp(log(t_min / t_max) * step / steps)
        let temp = (t_max * (log_ratio * frac).exp()).max(t_min);
        let shift_scale = (0.35 * (1.0 - 0.75 * frac)).max(0.03);

        for _ in 0..per_step {
            eval_count += 1;
            let action = rng.gen_range(5); // 0=swap, 1=shift, 2=mirror, 3=move, 4=shuffle (equal 0.2 prob)
            let saved_x = state.x.clone();
            let saved_y = state.y.clone();
            let saved_o = state.orient.clone();

            match action {
                0 if free.len() >= 2 => {
                    // swap
                    let a = free[rng.gen_range(free.len())];
                    let b = free[rng.gen_range(free.len())];
                    if a != b {
                        state.x.swap(a, b);
                        state.y.swap(a, b);
                    }
                }
                1 => {
                    // shift
                    let a = free[rng.gen_range(free.len())];
                    let (ow, oh) = state.sizes(nodes, a);
                    let dx = (rng.next_f64() * 2.0 - 1.0) * cw * shift_scale;
                    let dy = (rng.next_f64() * 2.0 - 1.0) * ch * shift_scale;
                    state.x[a] = (state.x[a] + dx).clamp(core_bbox[0], (core_bbox[2] - ow).max(core_bbox[0]));
                    state.y[a] = (state.y[a] + dy).clamp(core_bbox[1], (core_bbox[3] - oh).max(core_bbox[1]));
                }
                2 => {
                    // mirror (horizontal/vertical flip across core center + orient flip)
                    let a = free[rng.gen_range(free.len())];
                    if !nodes[a].is_poly {
                        let (ow, oh) = state.sizes(nodes, a);
                        if rng.gen_range(2) == 0 {
                            state.x[a] = (core_bbox[0] + core_bbox[2] - state.x[a] - ow)
                                .clamp(core_bbox[0], (core_bbox[2] - ow).max(core_bbox[0]));
                            state.orient[a] = match state.orient[a] {
                                "N" => "FN",
                                "FN" => "N",
                                "S" => "FS",
                                "FS" => "S",
                                other => other,
                            };
                        } else {
                            state.y[a] = (core_bbox[1] + core_bbox[3] - state.y[a] - oh)
                                .clamp(core_bbox[1], (core_bbox[3] - oh).max(core_bbox[1]));
                            state.orient[a] = match state.orient[a] {
                                "N" => "FS",
                                "FS" => "N",
                                "S" => "FN",
                                "FN" => "S",
                                other => other,
                            };
                        }
                    }
                }
                3 => {
                    // move to a wall/corner slot or linked port wall
                    let a = free[rng.gen_range(free.len())];
                    let (ow, oh) = state.sizes(nodes, a);
                    let wall = rng.gen_range(4);
                    match wall {
                        0 => {
                            state.x[a] = core_bbox[0];
                            state.y[a] = core_bbox[1] + rng.next_f64() * (ch - oh).max(0.0);
                        }
                        1 => {
                            state.x[a] = (core_bbox[2] - ow).max(core_bbox[0]);
                            state.y[a] = core_bbox[1] + rng.next_f64() * (ch - oh).max(0.0);
                        }
                        2 => {
                            state.x[a] = core_bbox[0] + rng.next_f64() * (cw - ow).max(0.0);
                            state.y[a] = core_bbox[1];
                        }
                        _ => {
                            state.x[a] = core_bbox[0] + rng.next_f64() * (cw - ow).max(0.0);
                            state.y[a] = (core_bbox[3] - oh).max(core_bbox[1]);
                        }
                    }
                }
                _ => {
                    // shuffle 3 free macros cyclically
                    if free.len() >= 3 {
                        let i0 = free[rng.gen_range(free.len())];
                        let i1 = free[rng.gen_range(free.len())];
                        let i2 = free[rng.gen_range(free.len())];
                        let (tx, ty) = (state.x[i0], state.y[i0]);
                        state.x[i0] = state.x[i1];
                        state.y[i0] = state.y[i1];
                        state.x[i1] = state.x[i2];
                        state.y[i1] = state.y[i2];
                        state.x[i2] = tx;
                        state.y[i2] = ty;
                    }
                }
            }

            let new_cost = fast_sa_cost(&state, nodes, core_bbox, &core_poly, &hard_blockages, pw);
            let delta = new_cost - cur_cost;
            let accept = delta <= 0.0 || ((-delta / (temp * 1000.0).max(1e-9)).exp() > rng.next_f64());
            if accept {
                cur_cost = new_cost;
                if new_cost < best_cost {
                    best_cost = new_cost;
                    best_state = state.clone();
                }
            } else {
                state.x = saved_x;
                state.y = saved_y;
                state.orient = saved_o;
            }
        }
    }

    (best_state, eval_count)
}

// ---------------------------------------------------------------------------
// Stage 3: Temporary Cluster-Centroid Pin Orientation Refinement
// (OpenROAD Issue #11279: generateTemporaryStdCellsPlacement -> orient -> restoreStdCellsPlacement)
// ---------------------------------------------------------------------------

fn generate_temporary_std_cells_placement(
    clusters: &[PhysicalCluster],
    state: &WorkingState,
    nodes: &[MacroNode],
    pack: &AutoPlacementInputPack,
) -> FxHashMap<String, (f64, f64)> {
    let [cx0, cy0, cx1, cy1] = pack.canvas.effective_core_bbox();
    let core_c = (0.5 * (cx0 + cx1), 0.5 * (cy0 + cy1));
    let mut temp_std_centroids: FxHashMap<String, (f64, f64)> = FxHashMap::default();

    let mut port_pos: FxHashMap<String, (f64, f64)> = FxHashMap::default();
    for p in &pack.boundary_pins {
        let bus = if p.bus_name.is_empty() {
            p.name.clone()
        } else {
            p.bus_name.clone()
        };
        port_pos.insert(format!("port:{bus}"), (p.x_um, p.y_um));
    }

    for c in clusters {
        let mut sx = core_c.0 * 0.5;
        let mut sy = core_c.1 * 0.5;
        let mut sw = 0.5;
        for &mi in &c.macro_indices {
            let b = state.body_rect(nodes, mi);
            sx += 0.5 * (b[0] + b[2]) * 1.0;
            sy += 0.5 * (b[1] + b[3]) * 1.0;
            sw += 1.0;
        }
        for (lbl, &w) in &c.conn_sig {
            if let Some(&(px, py)) = port_pos.get(lbl) {
                sx += px * w;
                sy += py * w;
                sw += w;
            }
        }
        // Pull centroid into inner core (where standard cells will actually reside)
        let tx = (sx / sw).clamp(cx0 + 0.15 * (cx1 - cx0), cx1 - 0.15 * (cx1 - cx0));
        let ty = (sy / sw).clamp(cy0 + 0.15 * (cy1 - cy0), cy1 - 0.15 * (cy1 - cy0));
        temp_std_centroids.insert(c.id.clone(), (round4(tx), round4(ty)));
    }
    temp_std_centroids
}

fn restore_std_cells_placement(temp_std_centroids: &mut FxHashMap<String, (f64, f64)>) {
    temp_std_centroids.clear();
}

fn refine_pin_orientations_8way(
    state: &mut WorkingState,
    nodes: &[MacroNode],
    clusters: &[PhysicalCluster],
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
) -> FxHashMap<String, (f64, f64)> {
    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let core_cx = 0.5 * (core_bbox[0] + core_bbox[2]);
    let core_cy = 0.5 * (core_bbox[1] + core_bbox[3]);
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(pack, req)
        .into_iter()
        .map(|(_, bbox)| bbox)
        .collect();

    // 1) Assign temporary soft-cluster centroids (OpenROAD Issue #11279 pattern)
    let mut temp_centroids = generate_temporary_std_cells_placement(clusters, state, nodes, pack);

    // 2) Evaluate all 8 orientations per free macro
    for i in 0..nodes.len() {
        if nodes[i].locked {
            continue;
        }
        let master = match pack.macro_masters.get(&nodes[i].spec.master) {
            Some(m) if !m.pins.is_empty() => m,
            _ => continue,
        };
        let other_halos: Vec<[f64; 4]> = (0..nodes.len())
            .filter(|&j| j != i)
            .flat_map(|j| state.halo_rects(nodes, j))
            .collect();
        let cur_b = state.body_rect(nodes, i);
        let cur_cx = 0.5 * (cur_b[0] + cur_b[2]);
        let cur_cy = 0.5 * (cur_b[1] + cur_b[3]);

        // Weighted target centroid (connected macros + boundary ports + temporary soft cluster centroids)
        let mut tx = core_cx * 0.5;
        let mut ty = core_cy * 0.5;
        let mut tw = 0.5;
        for &(j, w) in &nodes[i].macro_links {
            let bj = state.body_rect(nodes, j);
            tx += 0.5 * (bj[0] + bj[2]) * w;
            ty += 0.5 * (bj[1] + bj[3]) * w;
            tw += w;
        }
        for &(px, py, w) in &nodes[i].port_links {
            tx += px * w;
            ty += py * w;
            tw += w;
        }
        for (cid, w) in &nodes[i].cluster_links {
            if let Some(&(sx, sy)) = temp_centroids.get(cid) {
                tx += sx * w;
                ty += sy * w;
                tw += w;
            }
        }
        if let Some(&(sx, sy)) = temp_centroids.get(&nodes[i].cluster_id) {
            tx += sx * 1.5;
            ty += sy * 1.5;
            tw += 1.5;
        }
        let target = (tx / tw, ty / tw);

        let mut best_orient = state.orient[i];
        let mut best_xy = (state.x[i], state.y[i]);
        let mut best_score = f64::INFINITY;

        for (cand_oi, &cand_o) in ALL_DEF_ORIENTS.iter().enumerate() {
            let (ow, oh) = oriented_size(nodes[i].master_w, nodes[i].master_h, cand_o);
            let cand_x = (cur_cx - 0.5 * ow).clamp(core_bbox[0], (core_bbox[2] - ow).max(core_bbox[0]));
            let cand_y = (cur_cy - 0.5 * oh).clamp(core_bbox[1], (core_bbox[3] - oh).max(core_bbox[1]));
            let ok = position_legal_against(
                &nodes[i].local_body_by_orient[cand_oi],
                &nodes[i].local_halo_by_orient[cand_oi],
                cand_x,
                cand_y,
                &core_poly,
                &hard_blockages,
                &other_halos,
                nodes[i].fence_bbox,
            );
            // For asymmetric polygon macros, NEVER allow an illegal orientation flip (even same-aspect)!
            // For rectangular macros, keep same-aspect orientations eligible if 90-deg collides slightly.
            if !ok && (nodes[i].is_poly || (ow - (cur_b[2] - cur_b[0])).abs() > 0.1) {
                continue;
            }
            let mut pin_wl = 0.0;
            let mut p_cx = 0.0;
            let mut p_cy = 0.0;
            for pin in &master.pins {
                let (wx, wy) = transform_local_point(
                    pin.rel_x_um,
                    pin.rel_y_um,
                    master.width_um,
                    master.height_um,
                    cand_o,
                    cand_x,
                    cand_y,
                );
                pin_wl += (wx - target.0).abs() + (wy - target.1).abs();
                p_cx += wx;
                p_cy += wy;
            }
            let avg_wl = pin_wl / master.pins.len() as f64;
            p_cx /= master.pins.len() as f64;
            p_cy /= master.pins.len() as f64;
            let mcx = cand_x + 0.5 * ow;
            let mcy = cand_y + 0.5 * oh;
            // Reward pin edge facing open core center (MAGE Pin-aware orientation)
            let dot = (p_cx - mcx) * (core_cx - mcx) + (p_cy - mcy) * (core_cy - mcy);
            let open_bonus = if dot >= 0.0 { -0.15 * (ow + oh) } else { 0.25 * (ow + oh) };
            let score = avg_wl + open_bonus;
            if score < best_score {
                best_score = score;
                best_orient = cand_o;
                best_xy = (round4(cand_x), round4(cand_y));
            }
        }
        state.orient[i] = best_orient;
        state.x[i] = best_xy.0;
        state.y[i] = best_xy.1;
    }

    // Snapshot for optional proxy evaluation, then immediately restore std-cell state to UNPLACED
    let eval_snapshot = temp_centroids.clone();
    restore_std_cells_placement(&mut temp_centroids);
    debug_assert!(temp_centroids.is_empty());
    eval_snapshot
}

// ---------------------------------------------------------------------------
// Stage 4: MacroAgent Regularity Legalizer + Halo/Channel + PDN Snap + Hard Legality Guarantee
// ---------------------------------------------------------------------------

fn legalize_and_snap_state(
    state: &mut WorkingState,
    nodes: &[MacroNode],
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
) -> Vec<bool> {
    let n = nodes.len();
    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(pack, req)
        .into_iter()
        .map(|(_, bbox)| bbox)
        .collect();
    let ch_min = min_channel_um(pack, req);
    let mfg = pack.tech_spec.manufacturing_grid_um.max(0.005);
    let mut pdn_snapped = vec![false; n];

    // 4a) MacroAgent contour & same-family rail snapping (reduces jagged notches; skip complex polygon macros)
    let mut family_buckets: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for m in nodes {
        if !m.locked && !m.is_poly {
            family_buckets
                .entry(m.family_key.clone())
                .or_default()
                .push(m.idx);
        }
    }
    for (_, idxs) in &family_buckets {
        if idxs.len() < 2 {
            continue;
        }
        // Align macros near the same wall onto a clean shared rail
        let mut near_left = Vec::new();
        let mut near_right = Vec::new();
        let mut near_bot = Vec::new();
        let mut near_top = Vec::new();
        let band = ch_min * 2.0;
        for &i in idxs {
            let b = state.body_rect(nodes, i);
            let dl = (b[0] - core_bbox[0]).abs();
            let dr = (core_bbox[2] - b[2]).abs();
            let db = (b[1] - core_bbox[1]).abs();
            let dt = (core_bbox[3] - b[3]).abs();
            let m = dl.min(dr).min(db).min(dt);
            if m <= band {
                if (m - dl).abs() < 1e-6 {
                    near_left.push(i);
                } else if (m - dr).abs() < 1e-6 {
                    near_right.push(i);
                } else if (m - db).abs() < 1e-6 {
                    near_bot.push(i);
                } else {
                    near_top.push(i);
                }
            }
        }
        for &i in &near_left {
            let (ow, oh) = state.sizes(nodes, i);
            let cand = [core_bbox[0], state.y[i], core_bbox[0] + ow, state.y[i] + oh];
            if rect_inside_polygon(cand, &core_poly, EPS) {
                state.x[i] = core_bbox[0];
            }
        }
        for &i in &near_right {
            let (ow, oh) = state.sizes(nodes, i);
            let nx = (core_bbox[2] - ow).max(core_bbox[0]);
            let cand = [nx, state.y[i], nx + ow, state.y[i] + oh];
            if rect_inside_polygon(cand, &core_poly, EPS) {
                state.x[i] = nx;
            }
        }
        for &i in &near_bot {
            let (ow, oh) = state.sizes(nodes, i);
            let cand = [state.x[i], core_bbox[1], state.x[i] + ow, core_bbox[1] + oh];
            if rect_inside_polygon(cand, &core_poly, EPS) {
                state.y[i] = core_bbox[1];
            }
        }
        for &i in &near_top {
            let (ow, oh) = state.sizes(nodes, i);
            let ny = (core_bbox[3] - oh).max(core_bbox[1]);
            let cand = [state.x[i], ny, state.x[i] + ow, ny + oh];
            if rect_inside_polygon(cand, &core_poly, EPS) {
                state.y[i] = ny;
            }
        }
    }

    // 4b) Deterministic legal placement pass (locked first, then complex polygon macros, then area descending)
    let mut placed_halos: Vec<[f64; 4]> = Vec::with_capacity(n * 2);
    for m in nodes {
        if m.locked {
            placed_halos.extend(state.halo_rects(nodes, m.idx));
        }
    }

    let mut free_order: Vec<usize> = nodes.iter().filter(|m| !m.locked).map(|m| m.idx).collect();
    free_order.sort_by(|&a, &b| {
        nodes[b]
            .is_poly
            .cmp(&nodes[a].is_poly)
            .then_with(|| nodes[b].actual_area.total_cmp(&nodes[a].actual_area))
            .then_with(|| nodes[a].spec.inst_name.cmp(&nodes[b].spec.inst_name))
    });

    let px_opt = if req.pdn_snap {
        pack.pdn_spec.snap_pitch_x_um.filter(|&v| v > 1e-6)
    } else {
        None
    };
    let py_opt = if req.pdn_snap {
        pack.pdn_spec.snap_pitch_y_um.filter(|&v| v > 1e-6)
    } else {
        None
    };
    let ox = pack.pdn_spec.snap_offset_x_um;
    let oy = pack.pdn_spec.snap_offset_y_um;
    let step_x = px_opt.unwrap_or(2.0);
    let step_y = py_opt.unwrap_or(2.0);

    let mut all_free_placed = true;
    for &mi in &free_order {
        let node = &nodes[mi];
        let oi = orient_index(state.orient[mi]);
        let local_b = &node.local_body_by_orient[oi];
        let local_h = &node.local_halo_by_orient[oi];
        let (ow, oh) = state.sizes(nodes, mi);
        let target_x = state.x[mi];
        let target_y = state.y[mi];

        // Try PDN-snapped neighborhood around target first (for non-poly, or if poly fits on PDN)
        let mut chosen: Option<(f64, f64, bool)> = None;
        if (px_opt.is_some() || py_opt.is_some()) && !node.is_poly {
            let base_x = px_opt.map_or(target_x, |p| snap_to_step(target_x, ox, p));
            let base_y = py_opt.map_or(target_y, |p| snap_to_step(target_y, oy, p));
            let mut best_d = f64::INFINITY;
            for kx in -3..=3 {
                for ky in -3..=3 {
                    let cx = base_x + kx as f64 * px_opt.unwrap_or(0.0);
                    let cy = base_y + ky as f64 * py_opt.unwrap_or(0.0);
                    if position_legal_against(
                        local_b,
                        local_h,
                        cx,
                        cy,
                        &core_poly,
                        &hard_blockages,
                        &placed_halos,
                        node.fence_bbox,
                    ) {
                        let d = (cx - target_x).abs() + (cy - target_y).abs();
                        if d < best_d {
                            best_d = d;
                            chosen = Some((round4(cx), round4(cy), true));
                        }
                    }
                }
            }
        }

        if chosen.is_none() {
            if let Some((lx, ly)) = find_legal_position(
                target_x,
                target_y,
                ow,
                oh,
                node.halo,
                local_b,
                local_h,
                node.orig_xy,
                node.is_poly,
                core_bbox,
                &core_poly,
                &hard_blockages,
                &placed_halos,
                node.fence_bbox,
                step_x,
                step_y,
            ) {
                // Attempt micro-snap to PDN or manufacturing grid if strictly legal
                let sx = px_opt.map_or(snap_to_step(lx, 0.0, mfg), |p| snap_to_step(lx, ox, p));
                let sy = py_opt.map_or(snap_to_step(ly, 0.0, mfg), |p| snap_to_step(ly, oy, p));
                if (px_opt.is_some() || py_opt.is_some())
                    && position_legal_against(
                        local_b,
                        local_h,
                        sx,
                        sy,
                        &core_poly,
                        &hard_blockages,
                        &placed_halos,
                        None,
                    )
                {
                    chosen = Some((round4(sx), round4(sy), true));
                } else {
                    chosen = Some((round4(lx), round4(ly), false));
                }
            }
        }

        // Last-resort orientation retry if current orientation couldn't fit
        if chosen.is_none() && node.is_poly {
            // Try original orientation first, then remaining 7 orientations
            let mut try_orients = vec![node.orig_orient];
            for &o in &ALL_DEF_ORIENTS {
                if o != node.orig_orient && o != state.orient[mi] {
                    try_orients.push(o);
                }
            }
            for alt_o in try_orients {
                if alt_o == state.orient[mi] {
                    continue;
                }
                let alt_oi = orient_index(alt_o);
                let (aw, ah) = oriented_size(node.master_w, node.master_h, alt_o);
                if let Some((lx, ly)) = find_legal_position(
                    target_x,
                    target_y,
                    aw,
                    ah,
                    node.halo,
                    &node.local_body_by_orient[alt_oi],
                    &node.local_halo_by_orient[alt_oi],
                    node.orig_xy,
                    true,
                    core_bbox,
                    &core_poly,
                    &hard_blockages,
                    &placed_halos,
                    None,
                    step_x,
                    step_y,
                ) {
                    state.orient[mi] = alt_o;
                    chosen = Some((round4(lx), round4(ly), false));
                    break;
                }
            }
        } else if chosen.is_none() && (ow - oh).abs() > 0.1 {
            let alt_o = if matches!(state.orient[mi], "N" | "S" | "FN" | "FS") {
                "W"
            } else {
                "N"
            };
            let alt_oi = orient_index(alt_o);
            let (aw, ah) = oriented_size(node.master_w, node.master_h, alt_o);
            if let Some((lx, ly)) = find_legal_position(
                target_x,
                target_y,
                aw,
                ah,
                node.halo,
                &node.local_body_by_orient[alt_oi],
                &node.local_halo_by_orient[alt_oi],
                None,
                false,
                core_bbox,
                &core_poly,
                &hard_blockages,
                &placed_halos,
                None,
                step_x,
                step_y,
            ) {
                state.orient[mi] = alt_o;
                chosen = Some((round4(lx), round4(ly), false));
            }
        }

        if let Some((lx, ly, snapped)) = chosen {
            state.x[mi] = lx;
            state.y[mi] = ly;
            pdn_snapped[mi] = snapped;
        } else {
            all_free_placed = false;
        }
        placed_halos.extend(state.halo_rects(nodes, mi));
    }

    // 4c) Deterministic Full-Die MaxRects Repack Fallback whenever 4b could not legally place
    // every single free macro inside core_poly without overlap. Preserves all locked macros.
    if !all_free_placed && !free_order.is_empty() {
        if let Some(repacked_snapped) = repack_all_free_macros_legally(
            state,
            nodes,
            core_bbox,
            &core_poly,
            &hard_blockages,
            px_opt,
            py_opt,
            ox,
            oy,
            step_x,
            step_y,
        ) {
            return repacked_snapped;
        }
    }

    pdn_snapped
}

fn decompose_polygon_to_free_rects(core_poly: &[[f64; 2]], core_bbox: [f64; 4]) -> Vec<[f64; 4]> {
    let rect_area = (core_bbox[2] - core_bbox[0]) * (core_bbox[3] - core_bbox[1]);
    if core_poly.len() <= 4 && (rect_area - polygon_area(core_poly)).abs() <= 1e-1 {
        return vec![core_bbox];
    }
    let mut ys: Vec<f64> = core_poly.iter().map(|p| round4(p[1])).collect();
    ys.sort_by(|a, b| a.total_cmp(b));
    ys.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
    if ys.len() < 2 {
        return vec![core_bbox];
    }
    let n = core_poly.len();
    let mut slabs: Vec<(f64, f64, Vec<[f64; 2]>)> = Vec::new();
    for w in ys.windows(2) {
        let (y0, y1) = (w[0], w[1]);
        if y1 - y0 <= 1e-3 {
            continue;
        }
        let ym = 0.5 * (y0 + y1);
        let mut hits: Vec<f64> = Vec::new();
        for i in 0..n {
            let a = core_poly[i];
            let b = core_poly[(i + 1) % n];
            if (a[1] <= ym && ym < b[1]) || (b[1] <= ym && ym < a[1]) {
                let x = a[0] + ((ym - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
                hits.push(round4(x));
            }
        }
        hits.sort_by(|a, b| a.total_cmp(b));
        let mut runs: Vec<[f64; 2]> = Vec::new();
        for pair in hits.chunks_exact(2) {
            if pair[1] - pair[0] > 0.1 {
                runs.push([pair[0], pair[1]]);
            }
        }
        if !runs.is_empty() {
            slabs.push((y0, y1, runs));
        }
    }
    let mut rects: Vec<[f64; 4]> = Vec::new();
    for i in 0..slabs.len() {
        let y_lo = slabs[i].0;
        for &[xa, xb] in &slabs[i].2 {
            let mut cur_l = xa;
            let mut cur_r = xb;
            for slab in &slabs[i..] {
                let mut best_ov: Option<[f64; 2]> = None;
                let mut best_w = 0.0;
                for &[rx0, rx1] in &slab.2 {
                    let ol = cur_l.max(rx0);
                    let or_ = cur_r.min(rx1);
                    if or_ - ol > best_w {
                        best_w = or_ - ol;
                        best_ov = Some([ol, or_]);
                    }
                }
                if let Some([ol, or_]) = best_ov {
                    if best_w <= 0.1 {
                        break;
                    }
                    cur_l = ol;
                    cur_r = or_;
                    rects.push([cur_l, y_lo, cur_r, slab.1]);
                } else {
                    break;
                }
            }
        }
    }
    if rects.is_empty() {
        return vec![core_bbox];
    }
    prune_free_rects(&mut rects);
    rects
}

fn prune_free_rects(rects: &mut Vec<[f64; 4]>) {
    let mut keep = vec![true; rects.len()];
    for i in 0..rects.len() {
        if !keep[i] {
            continue;
        }
        let a = rects[i];
        if a[2] - a[0] < 0.1 || a[3] - a[1] < 0.1 {
            keep[i] = false;
            continue;
        }
        for j in 0..rects.len() {
            if i == j || !keep[j] {
                continue;
            }
            let b = rects[j];
            if a[0] >= b[0] - 0.01
                && a[1] >= b[1] - 0.01
                && a[2] <= b[2] + 0.01
                && a[3] <= b[3] + 0.01
            {
                keep[i] = false;
                break;
            }
        }
    }
    let mut idx = 0usize;
    rects.retain(|_| {
        let k = keep[idx];
        idx += 1;
        k
    });
    if rects.len() > 512 {
        rects.sort_by(|a, b| {
            let aa = (a[2] - a[0]) * (a[3] - a[1]);
            let ba = (b[2] - b[0]) * (b[3] - b[1]);
            ba.total_cmp(&aa)
        });
        rects.truncate(512);
    }
}

fn subtract_from_free_rects(free_rects: &mut Vec<[f64; 4]>, cut: [f64; 4]) {
    let mut next: Vec<[f64; 4]> = Vec::with_capacity(free_rects.len() + 8);
    for &r in free_rects.iter() {
        if !rects_overlap(r, cut, 0.005) {
            next.push(r);
            continue;
        }
        if cut[0] > r[0] + 0.1 {
            next.push([r[0], r[1], cut[0], r[3]]);
        }
        if cut[2] < r[2] - 0.1 {
            next.push([cut[2], r[1], r[2], r[3]]);
        }
        if cut[1] > r[1] + 0.1 {
            next.push([r[0], r[1], r[2], cut[1]]);
        }
        if cut[3] < r[3] - 0.1 {
            next.push([r[0], cut[3], r[2], r[3]]);
        }
    }
    prune_free_rects(&mut next);
    *free_rects = next;
}

#[allow(clippy::too_many_arguments)]
fn repack_all_free_macros_legally(
    state: &mut WorkingState,
    nodes: &[MacroNode],
    core_bbox: [f64; 4],
    core_poly: &[[f64; 2]],
    hard_blockages: &[[f64; 4]],
    px_opt: Option<f64>,
    py_opt: Option<f64>,
    ox: f64,
    oy: f64,
    step_x: f64,
    step_y: f64,
) -> Option<Vec<bool>> {
    let n = nodes.len();
    let free_indices: Vec<usize> = nodes.iter().filter(|m| !m.locked).map(|m| m.idx).collect();
    if free_indices.is_empty() {
        return None;
    }
    let diag = ((core_bbox[2] - core_bbox[0]) + (core_bbox[3] - core_bbox[1])).max(1.0);
    let base_free = {
        let mut fr = decompose_polygon_to_free_rects(core_poly, core_bbox);
        for m in nodes {
            if m.locked {
                let oi = orient_index(&m.fixed_orient);
                for hr in shift_rects(&m.local_halo_by_orient[oi], m.fixed_x, m.fixed_y) {
                    subtract_from_free_rects(&mut fr, hr);
                }
            }
        }
        for &blk in hard_blockages {
            subtract_from_free_rects(&mut fr, blk);
        }
        fr
    };

    for attempt in 0..6 {
        let bottom_left_mode = attempt % 2 == 1;
        let allow_rot90 = attempt >= 4;
        let mut order = free_indices.clone();
        match attempt / 2 {
            0 | 2 => order.sort_by(|&a, &b| {
                nodes[b]
                    .is_poly
                    .cmp(&nodes[a].is_poly)
                    .then_with(|| nodes[b].actual_area.total_cmp(&nodes[a].actual_area))
                    .then_with(|| nodes[a].spec.inst_name.cmp(&nodes[b].spec.inst_name))
            }),
            _ => order.sort_by(|&a, &b| {
                nodes[b]
                    .is_poly
                    .cmp(&nodes[a].is_poly)
                    .then_with(|| {
                        nodes[b]
                            .master_w
                            .max(nodes[b].master_h)
                            .total_cmp(&nodes[a].master_w.max(nodes[a].master_h))
                    })
                    .then_with(|| nodes[b].actual_area.total_cmp(&nodes[a].actual_area))
            }),
        }

        let mut cand_state = state.clone();
        let mut placed_halos: Vec<[f64; 4]> = Vec::with_capacity(n * 2);
        for m in nodes {
            if m.locked {
                let o = normalize_def_orient(&m.fixed_orient);
                let oi = orient_index(o);
                cand_state.x[m.idx] = m.fixed_x;
                cand_state.y[m.idx] = m.fixed_y;
                cand_state.orient[m.idx] = o;
                placed_halos.extend(shift_rects(
                    &m.local_halo_by_orient[oi],
                    m.fixed_x,
                    m.fixed_y,
                ));
            }
        }
        let mut free_rects = base_free.clone();
        let mut all_ok = true;

        for &mi in &order {
            let node = &nodes[mi];
            let orig_o = if node.is_poly {
                node.orig_orient
            } else {
                cand_state.orient[mi]
            };
            let tx = state.x[mi];
            let ty = state.y[mi];
            let alt_o = if matches!(orig_o, "N" | "S" | "FN" | "FS") {
                "W"
            } else {
                "N"
            };
            let orients_to_try: Vec<&'static str> = if node.is_poly {
                let mut v = vec![orig_o];
                if cand_state.orient[mi] != orig_o {
                    v.push(cand_state.orient[mi]);
                }
                for &o in &ALL_DEF_ORIENTS {
                    if !v.contains(&o) {
                        v.push(o);
                    }
                }
                v
            } else if allow_rot90 && (node.master_w - node.master_h).abs() > 0.1 {
                vec![orig_o, alt_o]
            } else {
                vec![orig_o]
            };

            let mut best_pick: Option<(f64, f64, &'static str, f64)> = None;
            for &try_o in &orients_to_try {
                let try_oi = orient_index(try_o);
                let local_b = &node.local_body_by_orient[try_oi];
                let local_h = &node.local_halo_by_orient[try_oi];
                let (ow, oh) = oriented_size(node.master_w, node.master_h, try_o);
                let h = node.halo;

                // Complex polygon macros (e.g. 30~40-vertex Analog IPs) span notched dies whose
                // individual freeRects are smaller than (ow, oh): test exact original & die-vertex alignments directly!
                if node.is_poly {
                    let mut poly_cands: Vec<(f64, f64)> = Vec::new();
                    if let Some((ox0, oy0)) = node.orig_xy {
                        poly_cands.push((ox0, oy0));
                    }
                    poly_cands.push((tx, ty));
                    for &(px, py) in &poly_cands {
                        if position_legal_against(
                            local_b,
                            local_h,
                            px,
                            py,
                            core_poly,
                            hard_blockages,
                            &placed_halos,
                            None,
                        ) {
                            best_pick = Some((round4(px), round4(py), try_o, 0.0));
                            break;
                        }
                    }
                    if best_pick.is_some() {
                        break;
                    }
                    if let Some((lx, ly)) = find_legal_position(
                        node.orig_xy.map_or(tx, |p| p.0),
                        node.orig_xy.map_or(ty, |p| p.1),
                        ow,
                        oh,
                        h,
                        local_b,
                        local_h,
                        node.orig_xy,
                        true,
                        core_bbox,
                        core_poly,
                        hard_blockages,
                        &placed_halos,
                        None,
                        step_x,
                        step_y,
                    ) {
                        best_pick = Some((lx, ly, try_o, 0.0));
                        break;
                    }
                    continue;
                }

                for &fr in &free_rects {
                    if fr[2] - fr[0] + 0.02 < ow || fr[3] - fr[1] + 0.02 < oh {
                        continue;
                    }
                    let x_cands = [
                        fr[0],
                        fr[0] + h[0],
                        fr[0] + h[0] + 0.02,
                        fr[2] - ow,
                        fr[2] - ow - h[2],
                        fr[2] - ow - h[2] - 0.02,
                    ];
                    let y_cands = [
                        fr[1],
                        fr[1] + h[1],
                        fr[1] + h[1] + 0.02,
                        fr[3] - oh,
                        fr[3] - oh - h[3],
                        fr[3] - oh - h[3] - 0.02,
                    ];
                    for &cx in &x_cands {
                        if cx < core_bbox[0] - 0.01 || cx + ow > core_bbox[2] + 0.01 {
                            continue;
                        }
                        for &cy in &y_cands {
                            if cy < core_bbox[1] - 0.01 || cy + oh > core_bbox[3] + 0.01 {
                                continue;
                            }
                            if !position_legal_against(
                                local_b,
                                local_h,
                                cx,
                                cy,
                                core_poly,
                                hard_blockages,
                                &placed_halos,
                                None,
                            ) {
                                continue;
                            }
                            let wall_d = (cx - core_bbox[0])
                                .min(core_bbox[2] - (cx + ow))
                                .min(cy - core_bbox[1])
                                .min(core_bbox[3] - (cy + oh))
                                .max(0.0);
                            let short_fit = (fr[2] - fr[0] - ow).min(fr[3] - fr[1] - oh).max(0.0);
                            let target_d = (cx - tx).abs() + (cy - ty).abs();
                            let rot_pen = if try_o == orig_o { 0.0 } else { diag * 0.25 };
                            let score = if bottom_left_mode {
                                (cy - core_bbox[1]) * 2.0 + (cx - core_bbox[0]) + short_fit * 0.1 + rot_pen
                            } else {
                                wall_d * 1.4 + target_d * 0.35 + short_fit * 0.15 + rot_pen
                            };
                            if best_pick.map_or(true, |b| score < b.3) {
                                best_pick = Some((round4(cx), round4(cy), try_o, score));
                            }
                        }
                    }
                }
                if best_pick.is_some() {
                    break;
                }
                if let Some((lx, ly)) = find_legal_position(
                    tx,
                    ty,
                    ow,
                    oh,
                    h,
                    local_b,
                    local_h,
                    None,
                    false,
                    core_bbox,
                    core_poly,
                    hard_blockages,
                    &placed_halos,
                    None,
                    step_x,
                    step_y,
                ) {
                    best_pick = Some((lx, ly, try_o, 0.0));
                    break;
                }
            }

            if let Some((lx, ly, chosen_o, _)) = best_pick {
                cand_state.x[mi] = lx;
                cand_state.y[mi] = ly;
                cand_state.orient[mi] = chosen_o;
                for hr in cand_state.halo_rects(nodes, mi) {
                    placed_halos.push(hr);
                    subtract_from_free_rects(&mut free_rects, hr);
                }
            } else {
                all_ok = false;
                break;
            }
        }

        if all_ok {
            let mut snapped = vec![false; n];
            if px_opt.is_some() || py_opt.is_some() {
                for &mi in &order {
                    let node = &nodes[mi];
                    let oi = orient_index(cand_state.orient[mi]);
                    let sx = px_opt.map_or(cand_state.x[mi], |p| snap_to_step(cand_state.x[mi], ox, p));
                    let sy = py_opt.map_or(cand_state.y[mi], |p| snap_to_step(cand_state.y[mi], oy, p));
                    let others: Vec<[f64; 4]> = (0..n)
                        .filter(|&j| j != mi)
                        .flat_map(|j| cand_state.halo_rects(nodes, j))
                        .collect();
                    if position_legal_against(
                        &node.local_body_by_orient[oi],
                        &node.local_halo_by_orient[oi],
                        sx,
                        sy,
                        core_poly,
                        hard_blockages,
                        &others,
                        None,
                    ) {
                        cand_state.x[mi] = round4(sx);
                        cand_state.y[mi] = round4(sy);
                        snapped[mi] = true;
                    }
                }
            }
            *state = cand_state;
            return Some(snapped);
        }
    }
    None
}

fn state_to_placements(
    state: &WorkingState,
    nodes: &[MacroNode],
    pdn_snapped: &[bool],
) -> Vec<MacroPlacementOut> {
    nodes
        .iter()
        .map(|node| {
            let o = state.orient[node.idx];
            let (ow, oh) = oriented_size(node.master_w, node.master_h, o);
            MacroPlacementOut {
                inst_name: node.spec.inst_name.clone(),
                x: round4(state.x[node.idx]),
                y: round4(state.y[node.idx]),
                width_um: round4(ow),
                height_um: round4(oh),
                orient: o.to_string(),
                openroad_orient: def_to_openroad_orient(o).to_string(),
                halo_um: node.halo,
                locked: node.locked,
                pdn_snapped: pdn_snapped[node.idx],
                cluster_id: node.cluster_id.clone(),
            }
        })
        .collect()
}

/// Runs Clean-Slate / F/F-Unplaced Multi-Candidate Macro Placement in parallel across CPU cores via Rayon.
#[pyfunction]
#[pyo3(signature = (input_json, request_json=None))]
pub fn run_macro_placement_rs(
    py: Python<'_>,
    input_json: &str,
    request_json: Option<&str>,
) -> PyResult<String> {
    let pack: AutoPlacementInputPack = serde_json::from_str(input_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid input pack JSON: {e}")))?;
    let req: PlacementRequest = match request_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s)
            .map_err(|e| PyValueError::new_err(format!("Invalid request JSON: {e}")))?,
        _ => PlacementRequest::default(),
    };

    let candidates = py.allow_threads(|| {
        let (clusters, macro_to_cluster) = build_hier_rtlmp_clusters(&pack, &req);
        let nodes = build_macro_nodes(&pack, &req, &macro_to_cluster);
        let core_area = polygon_area(&pack.canvas.effective_core_polygon()).max(1.0);
        let macro_area: f64 = nodes.iter().map(|n| n.actual_area).sum();
        let macro_util = macro_area / core_area;

        let want = req.candidate_count.clamp(1, 4);
        let profiles: Vec<(&str, &str, &str, ProfileWeights, u64)> = vec![
            (
                "wl_priority",
                "Wirelength & Dataflow Priority",
                if req.init_strategy == "greedy" { "greedy" } else { "spiral" },
                ProfileWeights {
                    w_wl: req.w_wirelength * 1.45,
                    w_density: req.w_density * 0.75,
                    w_cong: req.w_congestion * 0.85,
                    w_boundary: 0.55,
                    w_notch: 0.45,
                    w_family: 0.55,
                },
                req.seed.wrapping_add(101),
            ),
            (
                "balanced_packing",
                "Balanced Corner Packing Tree (Re2MaP)",
                if macro_util >= 0.45 { "corner_packing_tree" } else { "spiral" },
                ProfileWeights {
                    w_wl: req.w_wirelength * 1.0,
                    w_density: req.w_density * 1.15,
                    w_cong: req.w_congestion * 1.1,
                    w_boundary: 0.90,
                    w_notch: 0.85,
                    w_family: 0.85,
                },
                req.seed.wrapping_add(202),
            ),
            (
                "whitespace_regular",
                "Whitespace & Alignment Priority",
                "corner_packing_tree",
                ProfileWeights {
                    w_wl: req.w_wirelength * 0.75,
                    w_density: req.w_density * 1.35,
                    w_cong: req.w_congestion * 1.40,
                    w_boundary: 1.30,
                    w_notch: 1.40,
                    w_family: 1.10,
                },
                req.seed.wrapping_add(303),
            ),
            (
                "greedy_compact",
                "Greedy Perimeter Compact",
                "greedy",
                ProfileWeights {
                    w_wl: req.w_wirelength * 1.1,
                    w_density: req.w_density * 1.0,
                    w_cong: req.w_congestion * 1.0,
                    w_boundary: 1.1,
                    w_notch: 1.0,
                    w_family: 0.9,
                },
                req.seed.wrapping_add(404),
            ),
        ];

        let mut cands: Vec<PlacementCandidate> = profiles
            .into_iter()
            .take(want)
            .collect::<Vec<_>>()
            .into_par_iter()
            .enumerate()
            .map(|(idx, (prof, label, init_strat, pw, seed))| {
                let mut rng = SplitMix64::new(seed);
                let init = initialize_state(&nodes, &pack, &req, init_strat, &mut rng);
                let (mut sa_state, sa_evals) = run_tilos_sa(init, &nodes, &pack, &req, pw, &mut rng);
                // Stage 3: Temporary cluster-centroid pin orientation refinement (Issue #11279 pattern)
                let eval_centroids =
                    refine_pin_orientations_8way(&mut sa_state, &nodes, &clusters, &pack, &req);
                // Stage 4: MacroAgent regularity + Halo/Channel + PDN snap + hard legality guarantee
                let pdn_snapped = legalize_and_snap_state(&mut sa_state, &nodes, &pack, &req);
                let placements = state_to_placements(&sa_state, &nodes, &pdn_snapped);
                let bundle = evaluate_bundle(&pack, &placements, &[], &req, Some(&eval_centroids));

                let mut stats = BTreeMap::new();
                stats.insert("physical_clusters".to_string(), clusters.len() as f64);
                stats.insert("sa_evaluations".to_string(), sa_evals as f64);
                stats.insert("temp_std_coords_restored".to_string(), 1.0);
                stats.insert(
                    "pdn_snapped_count".to_string(),
                    pdn_snapped.iter().filter(|&&b| b).count() as f64,
                );
                stats.insert(
                    "locked_macros".to_string(),
                    nodes.iter().filter(|m| m.locked).count() as f64,
                );

                let rationale = format!(
                    "[{}] Hier-RTLMP {}개 물리 클러스터 + {} 초기화(SA {}회) + 임시 중심점 8방향 핀 정제(복원 완료) + MacroAgent/PDN 스냅 리갈라이제이션. Legality={}, Composite={:.3} (Notch={:.2}, Whitespace={:.2}, Pocket={:.2}, Align={:.2}), Weighted HPWL={:.1}um, Core Open={:.1}%.",
                    label,
                    clusters.len(),
                    init_strat,
                    sa_evals,
                    if bundle.legality_check.passed { "PASS" } else { "FAIL" },
                    bundle.human_likeness_scores.composite_score,
                    bundle.human_likeness_scores.notch_score,
                    bundle.human_likeness_scores.whitespace_score,
                    bundle.human_likeness_scores.pocket_score,
                    bundle.human_likeness_scores.alignment_score,
                    bundle.proxy_metrics.weighted_hpwl_um,
                    bundle.proxy_metrics.core_open_pct,
                );

                PlacementCandidate {
                    candidate_id: format!("cand_{}_{}", idx + 1, prof),
                    profile: prof.to_string(),
                    label: label.to_string(),
                    macro_placements: placements,
                    sub_block_polygons: Vec::new(),
                    legality_check: bundle.legality_check,
                    human_likeness_scores: bundle.human_likeness_scores,
                    proxy_metrics: bundle.proxy_metrics,
                    rationale_summary: rationale,
                    flyline_image_ref: None,
                    solver_stats: stats,
                }
            })
            .collect();

        // Sort: legal candidates first, then composite score & HPWL blend
        cands.sort_by(|a, b| {
            b.legality_check
                .passed
                .cmp(&a.legality_check.passed)
                .then_with(|| {
                    b.human_likeness_scores
                        .composite_score
                        .total_cmp(&a.human_likeness_scores.composite_score)
                })
        });
        cands
    });

    serde_json::to_string(&candidates).map_err(|e| PyValueError::new_err(e.to_string()))
}

/// Deterministic geometric legalizer & PDN snapper for arbitrary placement edits (e.g., post-LLM refinement gate).
#[pyfunction]
#[pyo3(signature = (input_json, placements_json, request_json=None))]
pub fn legalize_macro_placement_rs(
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

    let normalized = normalize_placements(&pack, raw_placements, req.halo_um);
    let (_, macro_to_cluster) = build_hier_rtlmp_clusters(&pack, &req);
    let nodes = build_macro_nodes(&pack, &req, &macro_to_cluster);
    let by_name: FxHashMap<&str, &MacroPlacementOut> = normalized
        .iter()
        .map(|p| (p.inst_name.as_str(), p))
        .collect();

    let core_bbox = pack.canvas.effective_core_bbox();
    let mut state = WorkingState {
        x: vec![core_bbox[0]; nodes.len()],
        y: vec![core_bbox[1]; nodes.len()],
        orient: vec!["N"; nodes.len()],
    };
    for node in &nodes {
        if node.locked {
            state.x[node.idx] = node.fixed_x;
            state.y[node.idx] = node.fixed_y;
            state.orient[node.idx] = normalize_def_orient(&node.fixed_orient);
        } else if let Some(p) = by_name.get(node.spec.inst_name.as_str()) {
            state.x[node.idx] = p.x;
            state.y[node.idx] = p.y;
            state.orient[node.idx] = normalize_def_orient(&p.orient);
        }
    }

    let pdn_snapped = legalize_and_snap_state(&mut state, &nodes, &pack, &req);
    let placements = state_to_placements(&state, &nodes, &pdn_snapped);
    let bundle = evaluate_bundle(&pack, &placements, &[], &req, None);

    let out = serde_json::json!({
        "macro_placements": placements,
        "legality_check": bundle.legality_check,
        "human_likeness_scores": bundle.human_likeness_scores,
        "proxy_metrics": bundle.proxy_metrics,
    });
    serde_json::to_string(&out).map_err(|e| PyValueError::new_err(e.to_string()))
}
