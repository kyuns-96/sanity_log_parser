//! Golden-10 Automatic Pattern Extractor, 2-Stage Analog IP & Rectilinear Bay Decomposition,
//! B2B Macro Bank-in-Bay Deterministic Solver, and Golden Similarity Ranker.
//!
//! Enforces agreed Design Spec D1-D16:
//! - D5 & D13: Exact-fit polygon IPs prefer original position; movable Analog/Hard IPs placed first
//!   with original orientation preserved (`forbid_analog_orient_change = true` by default).
//! - D7: Same-master/shared-bus SRAM B2B pairs/columns (tight back-to-back `abut_gap` + wide
//!   pin-facing `pin_channel`), open-core/logic pin facing (never blocked by die/Analog walls),
//!   wall & Analog cavity hugging, SRAM 90-degree rotation forbidden by default (`forbid_sram_rot90`),
//!   PDN grid snap & minimum channel width.
//! - D16: Graceful degradation when Netlist or Pin Pack is missing, plus deterministic Golden-guided
//!   fallback plans when VLM is unavailable.
use crate::auto_place_metrics::{evaluate_bundle, min_channel_um};
use crate::auto_place_types::{
    def_to_openroad_orient, effective_hard_blockages, expand_rects_halo, macro_body_rects_local,
    normalize_def_orient, oriented_size, point_in_polygon, polygon_area, rect_gap_distance,
    rect_inside_polygon, rects_inside_polygon, rects_list_overlap, rects_overlap, round4,
    shift_rects, snap_to_step, AutoPlacementInputPack, MacroInstanceSpec, MacroPlacementOut,
    PlacementCandidate, PlacementRequest, ALL_DEF_ORIENTS,
};
use crate::fp_png_render_rs::{
    RenderBayItem, RenderDiagnosticSpec, RenderFlylineItem, RenderMacroItem, RenderPortItem,
};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const EPS: f64 = 0.02;

// ---------------------------------------------------------------------------
// Shared Data Contracts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GoldenBankPattern {
    pub bank_id: String,
    pub master: String,
    pub hier_group: String,
    pub hier_tokens: Vec<String>,
    pub count: usize,
    pub macro_w: f64,
    pub macro_h: f64,
    pub style: String, // "b2b_2col" | "b2b_2row" | "1col" | "1row" | "cluster"
    pub stack_tiers: usize,
    pub observed_abut_gap_um: f64,
    pub observed_pin_channel_um: f64,
    pub wall_edge: String, // "left" | "right" | "top" | "bottom" | "analog_cavity" | "interior"
    pub pin_facing: String, // "toward_core" | "toward_analog" | "toward_port" | "left"|"right"|"top"|"bottom"
    pub norm_cx: f64,
    pub norm_cy: f64,
    pub inside_analog_cavity: bool,
    pub linked_ports: Vec<String>,
    pub linked_analog_ips: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GoldenFpProfile {
    pub design_name: String,
    pub die_bbox: [f64; 4],
    pub die_area_um2: f64,
    pub die_vertex_count: usize,
    pub total_macros: usize,
    pub analog_ip_count: usize,
    pub sram_count: usize,
    pub analog_area_ratio: f64,
    pub sram_area_ratio: f64,
    pub max_polygon_vertices: usize,
    pub hier_tokens: Vec<String>,
    pub median_abut_gap_um: f64,
    pub median_pin_channel_um: f64,
    pub sram_rot90_used_count: usize,
    pub banks: Vec<GoldenBankPattern>,
    pub quality_score: f64,
    pub congestion_hotspot_count: usize,
    pub congestion_peak_pct: f64,
    pub diagnostic_render_spec: RenderDiagnosticSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NamedBaySpec {
    pub bay_id: String,
    pub label: String,
    pub bbox: [f64; 4],
    pub width_um: f64,
    pub height_um: f64,
    pub area_um2: f64,
    pub touching_die_edges: Vec<String>,
    pub adjacent_analog_ips: Vec<String>,
    pub adjacent_port_buses: Vec<String>,
    pub is_analog_cavity: bool,
    pub near_core_center: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MacroBankSpec {
    pub bank_id: String,
    pub label: String,
    pub master: String,
    pub hier_group: String,
    pub hier_tokens: Vec<String>,
    pub count: usize,
    pub macro_w: f64,
    pub macro_h: f64,
    pub halo_um: [f64; 4],
    pub total_area_um2: f64,
    pub member_names: Vec<String>,
    pub primary_pin_edge_n: String, // "left" | "right" | "top" | "bottom" | "unknown"
    pub linked_ports: Vec<String>,
    pub linked_port_centroid: Option<[f64; 2]>,
    pub linked_analog_ips: Vec<String>,
    pub linked_banks: Vec<String>,
    pub splittable: bool,
    pub recommended_styles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AnchoredIpPlacement {
    pub inst_name: String,
    pub master: String,
    pub kind: String,
    pub x: f64,
    pub y: f64,
    pub width_um: f64,
    pub height_um: f64,
    pub orient: String,
    pub halo_um: [f64; 4],
    pub is_exact_fit_poly: bool,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BlockBayBankAnalysis {
    pub design_name: String,
    pub die_bbox: [f64; 4],
    pub core_bbox: [f64; 4],
    pub anchored_ips: Vec<AnchoredIpPlacement>,
    pub bays: Vec<NamedBaySpec>,
    pub banks: Vec<MacroBankSpec>,
    pub has_netlist_links: bool,
    pub has_pin_templates: bool,
    pub render_spec_empty_bays: RenderDiagnosticSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BankBayAssignment {
    pub bank_id: String,
    pub bay_id: String,
    #[serde(default)]
    pub wall_edge: String, // "left" | "right" | "top" | "bottom" | "auto"
    #[serde(default)]
    pub style: String, // "b2b_2col" | "b2b_2row" | "1col" | "1row" | "auto"
    #[serde(default)]
    pub pin_facing: String, // "toward_core" | "toward_analog" | "toward_port" | "left"|"right"|"top"|"bottom"
    #[serde(default)]
    pub stack_tiers: usize, // 0 = auto, 1..4
    #[serde(default)]
    pub abut_gap_um: Option<f64>,
    #[serde(default)]
    pub pin_channel_um: Option<f64>,
    #[serde(default)]
    pub split_counts: Vec<usize>,
    #[serde(default)]
    pub split_bay_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct B2BBayPlanInput {
    #[serde(default = "default_strategy_id")]
    pub strategy_id: String,
    #[serde(default = "default_strategy_label")]
    pub label: String,
    #[serde(default)]
    pub rationale: String,
    #[serde(default)]
    pub assignments: Vec<BankBayAssignment>,
}

fn default_strategy_id() -> String {
    "b2b_bay_plan".to_string()
}
fn default_strategy_label() -> String {
    "Golden-Guided B2B Bay Placement".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlacementDiagnosticItem {
    pub bank_id: String,
    pub bay_id: String,
    pub severity: String,
    pub reason: String,
    pub detail: String,
    pub suggestion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct B2BPlacementOutcome {
    pub candidate: PlacementCandidate,
    pub diagnostics: Vec<PlacementDiagnosticItem>,
    pub b2b_regularity_score: f64,
    pub pin_facing_open_pct: f64,
    pub bank_bay_summary: Vec<BTreeMap<String, serde_json::Value>>,
    pub render_spec: RenderDiagnosticSpec,
}

// ---------------------------------------------------------------------------
// Geometry & Pin Orientation Helpers
// ---------------------------------------------------------------------------

fn tokenize_hier(s: &str) -> Vec<String> {
    let mut out: Vec<String> = s
        .split(|c: char| !c.is_ascii_alphanumeric())
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| t.len() >= 2 && !t.chars().all(|c| c.is_ascii_digit()) && t != "top" && t != "inst")
        .collect();
    out.sort();
    out.dedup();
    out
}

fn master_primary_pin_edge_n(pack: &AutoPlacementInputPack, master: &str) -> &'static str {
    let Some(mm) = pack.macro_masters.get(master) else {
        return "unknown";
    };
    if mm.pins.is_empty() {
        return "unknown";
    }
    let mut cnt = [0usize; 4]; // L, R, B, T
    for p in &mm.pins {
        match p.edge.as_str() {
            "left" => cnt[0] += 1,
            "right" => cnt[1] += 1,
            "bottom" => cnt[2] += 1,
            "top" => cnt[3] += 1,
            _ => {
                let dl = p.rel_x_um.max(0.0);
                let dr = (mm.width_um - p.rel_x_um).max(0.0);
                let db = p.rel_y_um.max(0.0);
                let dt = (mm.height_um - p.rel_y_um).max(0.0);
                let md = dl.min(dr).min(db).min(dt);
                if (md - dl).abs() < 1e-6 { cnt[0] += 1; }
                else if (md - dr).abs() < 1e-6 { cnt[1] += 1; }
                else if (md - db).abs() < 1e-6 { cnt[2] += 1; }
                else { cnt[3] += 1; }
            }
        }
    }
    let max_v = *cnt.iter().max().unwrap_or(&0);
    if max_v == 0 {
        return "unknown";
    }
    if cnt[0] == max_v { "left" }
    else if cnt[1] == max_v { "right" }
    else if cnt[2] == max_v { "bottom" }
    else { "top" }
}

/// Maps a local `N`-orientation pin edge (`left`/`right`/`bottom`/`top`) through a DEF orientation.
fn map_pin_edge_by_orient(edge_n: &str, orient: &str) -> &'static str {
    match (edge_n, normalize_def_orient(orient)) {
        ("left", "N") | ("left", "FS") | ("right", "S") | ("right", "FN") | ("top", "W") | ("top", "FE") | ("bottom", "E") | ("bottom", "FW") => "left",
        ("right", "N") | ("right", "FS") | ("left", "S") | ("left", "FN") | ("bottom", "W") | ("bottom", "FE") | ("top", "E") | ("top", "FW") => "right",
        ("bottom", "N") | ("bottom", "FN") | ("top", "S") | ("top", "FS") | ("left", "W") | ("left", "FW") | ("right", "E") | ("right", "FE") => "bottom",
        ("top", "N") | ("top", "FN") | ("bottom", "S") | ("bottom", "FS") | ("right", "W") | ("right", "FW") | ("left", "E") | ("left", "FE") => "top",
        _ => "unknown",
    }
}

/// Chooses a legal orientation (respecting `forbid_rot90`) that points `pin_edge_n` toward `desired_dir`.
fn pick_orient_for_pin_facing(
    pin_edge_n: &str,
    desired_dir: &str,
    forbid_rot90: bool,
    fallback: &'static str,
) -> &'static str {
    if pin_edge_n == "unknown" {
        return fallback;
    }
    let candidates: &[&'static str] = if forbid_rot90 {
        &["N", "FN", "FS", "S"]
    } else {
        &ALL_DEF_ORIENTS
    };
    for &o in candidates {
        if map_pin_edge_by_orient(pin_edge_n, o) == desired_dir {
            return o;
        }
    }
    fallback
}

fn opposite_edge(e: &str) -> &'static str {
    match e {
        "left" => "right",
        "right" => "left",
        "bottom" => "top",
        "top" => "bottom",
        _ => "right",
    }
}

fn macro_is_analog_or_hard_ip(m: &MacroInstanceSpec) -> bool {
    !m.kind.eq_ignore_ascii_case("sram") || m.polygon.len() >= 5
}

fn macro_is_complex_poly(m: &MacroInstanceSpec, mw: f64, mh: f64) -> bool {
    if m.polygon.len() < 5 {
        return false;
    }
    let rects = macro_body_rects_local(&m.polygon, mw, mh, "N");
    let area: f64 = rects.iter().map(|r| (r[2] - r[0]) * (r[3] - r[1])).sum();
    rects.len() > 1 || (area - mw * mh).abs() > 1.0
}

fn build_macro_connectivity(
    pack: &AutoPlacementInputPack,
) -> (
    FxHashMap<String, Vec<(String, f64)>>, // macro -> [(other_macro, weight)]
    FxHashMap<String, Vec<(String, f64, f64, f64)>>, // macro -> [(port_bus, x, y, weight)]
) {
    let mut port_pos: FxHashMap<String, (f64, f64, String)> = FxHashMap::default();
    let mut bus_acc: FxHashMap<String, (f64, f64, usize)> = FxHashMap::default();
    for p in &pack.boundary_pins {
        let bus = if p.bus_name.is_empty() { p.name.clone() } else { p.bus_name.clone() };
        port_pos.insert(format!("port:{}", p.name), (p.x_um, p.y_um, bus.clone()));
        let e = bus_acc.entry(bus.clone()).or_insert((0.0, 0.0, 0));
        e.0 += p.x_um;
        e.1 += p.y_um;
        e.2 += 1;
    }
    for (bus, (sx, sy, cnt)) in bus_acc {
        port_pos.insert(format!("port:{bus}"), (sx / cnt as f64, sy / cnt as f64, bus.clone()));
    }

    let macro_names: FxHashSet<&str> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|m| m.inst_name.as_str())
        .collect();

    let resolve_m = |lbl: &str| -> Option<String> {
        if macro_names.contains(lbl) {
            return Some(lbl.to_string());
        }
        if let Some(s) = lbl.strip_prefix("macro:") {
            if macro_names.contains(s) {
                return Some(s.to_string());
            }
        }
        None
    };

    let mut m_links: FxHashMap<String, FxHashMap<String, f64>> = FxHashMap::default();
    let mut p_links: FxHashMap<String, FxHashMap<String, (f64, f64, f64)>> = FxHashMap::default();

    for he in &pack.hypergraph_summary.hyperedges {
        let w = he.weight.max(0.1) * he.timing_weight.max(1.0);
        let mut ms = Vec::new();
        let mut ps = Vec::new();
        for node in &he.nodes {
            if let Some(mn) = resolve_m(node) {
                ms.push(mn);
            } else if let Some(&(px, py, ref bus)) = port_pos.get(node) {
                ps.push((bus.clone(), px, py));
            }
        }
        for a in &ms {
            for b in &ms {
                if a != b {
                    *m_links.entry(a.clone()).or_default().entry(b.clone()).or_default() += w;
                }
            }
            for (bus, px, py) in &ps {
                let e = p_links.entry(a.clone()).or_default().entry(bus.clone()).or_insert((*px, *py, 0.0));
                e.2 += w;
            }
        }
    }
    for vl in &pack.hypergraph_summary.virtual_connections {
        if vl.weight <= 0.0 {
            continue;
        }
        let w = vl.weight * 1.5;
        let am = resolve_m(&vl.src);
        let bm = resolve_m(&vl.dst);
        match (am, bm) {
            (Some(a), Some(b)) if a != b => {
                *m_links.entry(a.clone()).or_default().entry(b.clone()).or_default() += w;
                *m_links.entry(b).or_default().entry(a).or_default() += w;
            }
            (Some(a), None) => {
                if let Some(&(px, py, ref bus)) = port_pos.get(&vl.dst) {
                    let e = p_links.entry(a).or_default().entry(bus.clone()).or_insert((px, py, 0.0));
                    e.2 += w;
                }
            }
            (None, Some(b)) => {
                if let Some(&(px, py, ref bus)) = port_pos.get(&vl.src) {
                    let e = p_links.entry(b).or_default().entry(bus.clone()).or_insert((px, py, 0.0));
                    e.2 += w;
                }
            }
            _ => {}
        }
    }

    let mut out_m = FxHashMap::default();
    for (k, mp) in m_links {
        let mut v: Vec<(String, f64)> = mp.into_iter().collect();
        v.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out_m.insert(k, v);
    }
    let mut out_p = FxHashMap::default();
    for (k, mp) in p_links {
        let mut v: Vec<(String, f64, f64, f64)> = mp.into_iter().map(|(b, (x, y, w))| (b, x, y, w)).collect();
        v.sort_by(|a, b| b.3.total_cmp(&a.3).then_with(|| a.0.cmp(&b.0)));
        out_p.insert(k, v);
    }
    (out_m, out_p)
}

// ---------------------------------------------------------------------------
// 1. Golden FP Automatic Pattern Extractor (Zero Human Explanation Needed)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Default)]
struct CongestionSummaryIn {
    #[serde(default)]
    peak_pct: f64,
    #[serde(default)]
    hotspots: Vec<[f64; 5]>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct PpaSummaryIn {
    #[serde(default)]
    wns_ns: Option<f64>,
    #[serde(default)]
    tns_ns: Option<f64>,
}

#[pyfunction]
#[pyo3(signature = (input_json, congestion_json=None, ppa_json=None))]
pub fn extract_golden_fp_profile_rs(
    input_json: &str,
    congestion_json: Option<&str>,
    ppa_json: Option<&str>,
) -> PyResult<String> {
    let pack: AutoPlacementInputPack = serde_json::from_str(input_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid input pack JSON: {e}")))?;
    let cong: CongestionSummaryIn = congestion_json
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let ppa: PpaSummaryIn = ppa_json
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let die_bbox = pack.canvas.die_bbox;
    let die_poly = pack.canvas.effective_core_polygon();
    let die_w = (die_bbox[2] - die_bbox[0]).max(1.0);
    let die_h = (die_bbox[3] - die_bbox[1]).max(1.0);
    let die_area = polygon_area(&die_poly).max(1.0);
    let core_cx = 0.5 * (die_bbox[0] + die_bbox[2]);
    let core_cy = 0.5 * (die_bbox[1] + die_bbox[3]);

    let (m_links, p_links) = build_macro_connectivity(&pack);

    let mut analog_ips = Vec::new();
    let mut srams = Vec::new();
    let mut analog_area = 0.0f64;
    let mut sram_area = 0.0f64;
    let mut max_poly_verts = 0usize;
    let mut all_tokens: FxHashSet<String> = FxHashSet::default();
    let mut sram_rot90_cnt = 0usize;

    for m in &pack.hypergraph_summary.macros {
        max_poly_verts = max_poly_verts.max(m.polygon.len());
        for tok in tokenize_hier(&m.hier_group) {
            all_tokens.insert(tok);
        }
        let o = normalize_def_orient(&m.orient);
        let rects = macro_body_rects_local(&m.polygon, m.width_um, m.height_um, o);
        let area: f64 = rects.iter().map(|r| (r[2] - r[0]) * (r[3] - r[1])).sum();
        if macro_is_analog_or_hard_ip(m) {
            analog_area += area;
            analog_ips.push(m);
        } else {
            sram_area += area;
            if matches!(o, "W" | "E" | "FW" | "FE") {
                sram_rot90_cnt += 1;
            }
            srams.push(m);
        }
    }

    // Group placed SRAMs into banks by (hier_group, master)
    let mut by_bank: BTreeMap<(String, String), Vec<&MacroInstanceSpec>> = BTreeMap::new();
    for m in &srams {
        by_bank
            .entry((m.hier_group.clone(), m.master.clone()))
            .or_default()
            .push(*m);
    }

    let mut all_abut_gaps: Vec<f64> = Vec::new();
    let mut all_pin_channels: Vec<f64> = Vec::new();
    let mut banks_out: Vec<GoldenBankPattern> = Vec::new();
    let mut bank_id_by_macro: FxHashMap<String, String> = FxHashMap::default();

    let analog_bboxes: Vec<(&str, [f64; 4])> = analog_ips
        .iter()
        .map(|a| {
            let ax = a.llx.or(a.orig_llx).unwrap_or(0.0);
            let ay = a.lly.or(a.orig_lly).unwrap_or(0.0);
            let (aw, ah) = oriented_size(a.width_um, a.height_um, &a.orient);
            (a.inst_name.as_str(), [ax, ay, ax + aw, ay + ah])
        })
        .collect();

    for (bidx, ((hier, master), members)) in by_bank.into_iter().enumerate() {
        let bank_id = format!("BANK_{}", bidx + 1);
        for m in &members {
            bank_id_by_macro.insert(m.inst_name.clone(), bank_id.clone());
        }
        let pin_edge_n = master_primary_pin_edge_n(&pack, &master);

        let mut boxes: Vec<([f64; 4], &'static str)> = Vec::new();
        let mut sx = 0.0;
        let mut sy = 0.0;
        for m in &members {
            let mx = m.llx.or(m.orig_llx).unwrap_or(0.0);
            let my = m.lly.or(m.orig_lly).unwrap_or(0.0);
            let o = normalize_def_orient(&m.orient);
            let (ow, oh) = oriented_size(m.width_um, m.height_um, o);
            boxes.push(([mx, my, mx + ow, my + oh], o));
            sx += mx + 0.5 * ow;
            sy += my + 0.5 * oh;
        }
        let cnt = members.len().max(1);
        let cx = sx / cnt as f64;
        let cy = sy / cnt as f64;

        // Measure observed abut gap vs pin-facing channel across adjacent members in this bank
        let mut local_abut = Vec::new();
        let mut local_pin_ch = Vec::new();
        let mut xs_uniq: Vec<f64> = boxes.iter().map(|b| b.0[0]).collect();
        let mut ys_uniq: Vec<f64> = boxes.iter().map(|b| b.0[1]).collect();
        xs_uniq.sort_by(|a, b| a.total_cmp(b));
        xs_uniq.dedup_by(|a, b| (*a - *b).abs() < 6.0);
        ys_uniq.sort_by(|a, b| a.total_cmp(b));
        ys_uniq.dedup_by(|a, b| (*a - *b).abs() < 6.0);

        for i in 0..boxes.len() {
            for j in (i + 1)..boxes.len() {
                let (a, oa) = boxes[i];
                let (b, ob) = boxes[j];
                let (dx, dy) = rect_gap_distance(a, b);
                let y_ov = a[1] < b[3] - 1.0 && a[3] > b[1] + 1.0;
                let x_ov = a[0] < b[2] - 1.0 && a[2] > b[0] + 1.0;
                let pa = map_pin_edge_by_orient(pin_edge_n, oa);
                let pb = map_pin_edge_by_orient(pin_edge_n, ob);
                if y_ov && dx > 0.05 && dx < 60.0 {
                    let a_left = a[2] <= b[0] + 0.1;
                    let facing = (a_left && (pa == "right" || pb == "left"))
                        || (!a_left && (pa == "left" || pb == "right"));
                    if facing {
                        local_pin_ch.push(dx);
                    } else {
                        local_abut.push(dx);
                    }
                } else if x_ov && dy > 0.05 && dy < 60.0 {
                    let a_bot = a[3] <= b[1] + 0.1;
                    let facing = (a_bot && (pa == "top" || pb == "bottom"))
                        || (!a_bot && (pa == "bottom" || pb == "top"));
                    if facing {
                        local_pin_ch.push(dy);
                    } else {
                        local_abut.push(dy);
                    }
                }
            }
        }

        let obs_abut = median_or(&mut local_abut, 2.0);
        let obs_ch = median_or(&mut local_pin_ch, 16.0);
        if !local_abut.is_empty() { all_abut_gaps.push(obs_abut); }
        if !local_pin_ch.is_empty() { all_pin_channels.push(obs_ch); }

        let ncols = xs_uniq.len().max(1);
        let nrows = ys_uniq.len().max(1);
        let style = if ncols >= 2 && nrows >= 2 {
            if nrows >= ncols { "b2b_2col" } else { "b2b_2row" }
        } else if ncols == 1 && nrows >= 2 {
            "1col"
        } else if nrows == 1 && ncols >= 2 {
            "1row"
        } else {
            "cluster"
        };
        let stack_tiers = ncols.min(nrows).clamp(1, 4);

        // Determine nearest wall & inside-analog-cavity status
        let inside_analog_cavity = analog_bboxes.iter().any(|(_, ab)| {
            cx > ab[0] + 2.0 && cx < ab[2] - 2.0 && cy > ab[1] + 2.0 && cy < ab[3] - 2.0
        });
        let dl = (cx - die_bbox[0]).abs();
        let dr = (die_bbox[2] - cx).abs();
        let db = (cy - die_bbox[1]).abs();
        let dt = (die_bbox[3] - cy).abs();
        let md = dl.min(dr).min(db).min(dt);
        let wall_edge = if inside_analog_cavity {
            "analog_cavity"
        } else if md > die_w.min(die_h) * 0.30 {
            "interior"
        } else if (md - dl).abs() < 1e-6 {
            "left"
        } else if (md - dr).abs() < 1e-6 {
            "right"
        } else if (md - db).abs() < 1e-6 {
            "bottom"
        } else {
            "top"
        };

        // Determine dominant pin facing relative to core center
        let mut toward_core_votes = 0usize;
        for &(b, o) in &boxes {
            let pe = map_pin_edge_by_orient(pin_edge_n, o);
            let mcx = 0.5 * (b[0] + b[2]);
            let mcy = 0.5 * (b[1] + b[3]);
            let (vx, vy) = match pe {
                "left" => (-1.0, 0.0),
                "right" => (1.0, 0.0),
                "bottom" => (0.0, -1.0),
                "top" => (0.0, 1.0),
                _ => (0.0, 0.0),
            };
            if vx * (core_cx - mcx) + vy * (core_cy - mcy) >= 0.0 {
                toward_core_votes += 1;
            }
        }
        let pin_facing = if pin_edge_n == "unknown" {
            "toward_core"
        } else if toward_core_votes * 2 >= boxes.len() {
            "toward_core"
        } else {
            "toward_port"
        };

        // Aggregate linked ports & linked Analog IPs for this bank
        let mut port_set: FxHashSet<String> = FxHashSet::default();
        let mut ip_set: FxHashSet<String> = FxHashSet::default();
        let analog_name_set: FxHashSet<&str> = analog_ips.iter().map(|a| a.inst_name.as_str()).collect();
        for m in &members {
            if let Some(pl) = p_links.get(&m.inst_name) {
                for (bus, _, _, _) in pl.iter().take(4) {
                    port_set.insert(bus.clone());
                }
            }
            if let Some(ml) = m_links.get(&m.inst_name) {
                for (other, _) in ml {
                    if analog_name_set.contains(other.as_str()) {
                        ip_set.insert(other.clone());
                    }
                }
            }
        }
        let mut lp: Vec<String> = port_set.into_iter().collect();
        lp.sort();
        let mut lip: Vec<String> = ip_set.into_iter().collect();
        lip.sort();

        banks_out.push(GoldenBankPattern {
            bank_id,
            master: master.clone(),
            hier_group: hier.clone(),
            hier_tokens: tokenize_hier(&hier),
            count: members.len(),
            macro_w: round4(members[0].width_um),
            macro_h: round4(members[0].height_um),
            style: style.to_string(),
            stack_tiers,
            observed_abut_gap_um: round4(obs_abut),
            observed_pin_channel_um: round4(obs_ch),
            wall_edge: wall_edge.to_string(),
            pin_facing: pin_facing.to_string(),
            norm_cx: round4((cx - die_bbox[0]) / die_w),
            norm_cy: round4((cy - die_bbox[1]) / die_h),
            inside_analog_cavity,
            linked_ports: lp,
            linked_analog_ips: lip,
        });
    }

    // Build Golden diagnostic render spec
    let mut render_macros = Vec::with_capacity(pack.hypergraph_summary.macros.len());
    let mut center_by_name: FxHashMap<String, (f64, f64)> = FxHashMap::default();
    for m in &pack.hypergraph_summary.macros {
        let mx = m.llx.or(m.orig_llx).unwrap_or(0.0);
        let my = m.lly.or(m.orig_lly).unwrap_or(0.0);
        let o = normalize_def_orient(&m.orient);
        let (ow, oh) = oriented_size(m.width_um, m.height_um, o);
        center_by_name.insert(m.inst_name.clone(), (mx + 0.5 * ow, my + 0.5 * oh));
        let pe_n = master_primary_pin_edge_n(&pack, &m.master);
        let pe_w = map_pin_edge_by_orient(pe_n, o);
        let bank_id = bank_id_by_macro.get(&m.inst_name).cloned().unwrap_or_default();
        let lbl = if macro_is_analog_or_hard_ip(m) {
            m.inst_name.rsplit('/').next().unwrap_or(&m.inst_name).to_string()
        } else {
            bank_id.replace("BANK_", "B")
        };
        render_macros.push(RenderMacroItem {
            inst_name: m.inst_name.clone(),
            label: lbl,
            kind: m.kind.clone(),
            bank_id,
            x: mx,
            y: my,
            width_um: m.width_um,
            height_um: m.height_um,
            orient: o.to_string(),
            halo_um: m.halo_um,
            polygon: m.polygon.clone(),
            pin_edges: if pe_w != "unknown" { vec![pe_w.to_string()] } else { Vec::new() },
            locked: m.locked,
        });
    }

    let mut flylines = Vec::new();
    for (mname, pl) in &p_links {
        if let Some(&(mx, my)) = center_by_name.get(mname) {
            for (_, px, py, w) in pl.iter().take(2) {
                flylines.push(RenderFlylineItem { x0: mx, y0: my, x1: *px, y1: *py, weight: *w });
            }
        }
    }
    for (a, ml) in &m_links {
        if let Some(&(ax, ay)) = center_by_name.get(a) {
            for (b, w) in ml.iter().take(2) {
                if a < b {
                    if let Some(&(bx, by)) = center_by_name.get(b) {
                        flylines.push(RenderFlylineItem { x0: ax, y0: ay, x1: bx, y1: by, weight: *w });
                    }
                }
            }
        }
    }
    flylines.sort_by(|a, b| b.weight.total_cmp(&a.weight));
    flylines.truncate(12);

    let ports: Vec<RenderPortItem> = pack
        .boundary_pins
        .iter()
        .take(48)
        .map(|p| RenderPortItem {
            x: p.x_um,
            y: p.y_um,
            side: p.edge.clone(),
            label: p.bus_name.clone(),
        })
        .collect();

    let mut quality = 1.0f64;
    if cong.peak_pct > 100.0 {
        quality -= ((cong.peak_pct - 100.0) / 100.0).min(0.4);
    }
    if let Some(wns) = ppa.wns_ns {
        if wns < -0.2 {
            quality -= ((-wns) * 0.25).min(0.3);
        }
    }
    if let Some(tns) = ppa.tns_ns {
        if tns < -10.0 {
            quality -= 0.1;
        }
    }
    quality = round4(quality.clamp(0.2, 1.0));

    let mut hier_tokens: Vec<String> = all_tokens.into_iter().collect();
    hier_tokens.sort();

    let render_spec = RenderDiagnosticSpec {
        width: 1024,
        height: 1024,
        title: format!("GOLDEN FP: {}", pack.design_name),
        subtitle: format!(
            "ANALOG={} SRAM={} BANKS={} CONG_PEAK={:.0}%",
            analog_ips.len(),
            srams.len(),
            banks_out.len(),
            cong.peak_pct
        ),
        mode: "golden".to_string(),
        die_bbox,
        die_polygon: die_poly,
        macros: render_macros,
        bays: Vec::new(),
        flylines,
        ports,
        congestion_hotspots: cong.hotspots.clone(),
        warning_boxes: Vec::new(),
    };

    let profile = GoldenFpProfile {
        design_name: pack.design_name.clone(),
        die_bbox,
        die_area_um2: round4(die_area),
        die_vertex_count: pack.canvas.effective_core_polygon().len(),
        total_macros: pack.hypergraph_summary.macros.len(),
        analog_ip_count: analog_ips.len(),
        sram_count: srams.len(),
        analog_area_ratio: round4(analog_area / die_area),
        sram_area_ratio: round4(sram_area / die_area),
        max_polygon_vertices: max_poly_verts,
        hier_tokens,
        median_abut_gap_um: round4(median_or(&mut all_abut_gaps, 2.0)),
        median_pin_channel_um: round4(median_or(&mut all_pin_channels, 16.0)),
        sram_rot90_used_count: sram_rot90_cnt,
        banks: banks_out,
        quality_score: quality,
        congestion_hotspot_count: cong.hotspots.len(),
        congestion_peak_pct: round4(cong.peak_pct),
        diagnostic_render_spec: render_spec,
    };

    serde_json::to_string(&profile).map_err(|e| PyValueError::new_err(e.to_string()))
}

fn median_or(v: &mut Vec<f64>, default_v: f64) -> f64 {
    if v.is_empty() {
        return default_v;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

// ---------------------------------------------------------------------------
// 2. Stage 1: 2-Stage Analog IP Anchoring + Coordinate-Compressed Disjoint Bay
//    Decomposition + Shared-Bus SRAM Bank Clustering
// ---------------------------------------------------------------------------

fn place_anchored_ips(
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
    core_bbox: [f64; 4],
    core_poly: &[[f64; 2]],
    hard_blockages: &[[f64; 4]],
    p_links: &FxHashMap<String, Vec<(String, f64, f64, f64)>>,
) -> (Vec<AnchoredIpPlacement>, Vec<[f64; 4]>, Vec<([f64; 4], String)>) {
    let locked_map: FxHashMap<&str, _> = req
        .locked_macros
        .iter()
        .map(|l| (l.inst_name.as_str(), l))
        .collect();
    let default_halo = req.halo_um.clamp(0.0, 20.0);

    let mut ip_specs: Vec<&MacroInstanceSpec> = Vec::new();
    for m in &pack.hypergraph_summary.macros {
        let is_locked = locked_map.contains_key(m.inst_name.as_str()) || (m.locked && m.llx.is_some() && m.lly.is_some());
        if is_locked || macro_is_analog_or_hard_ip(m) {
            ip_specs.push(m);
        }
    }
    // Sort: locked first, then complex exact-fit polygon IPs, then area descending
    ip_specs.sort_by(|a, b| {
        let al = locked_map.contains_key(a.inst_name.as_str()) || a.locked;
        let bl = locked_map.contains_key(b.inst_name.as_str()) || b.locked;
        bl.cmp(&al)
            .then_with(|| macro_is_complex_poly(b, b.width_um, b.height_um).cmp(&macro_is_complex_poly(a, a.width_um, a.height_um)))
            .then_with(|| (b.width_um * b.height_um).total_cmp(&(a.width_um * a.height_um)))
    });

    let mut anchored: Vec<AnchoredIpPlacement> = Vec::new();
    let mut obstacle_halos: Vec<[f64; 4]> = Vec::new();
    let mut ip_outer_bboxes: Vec<([f64; 4], String)> = Vec::new();

    for m in ip_specs {
        let locked_ov = locked_map.get(m.inst_name.as_str()).copied();
        let is_locked = locked_ov.is_some() || (m.locked && m.llx.is_some() && m.lly.is_some());
        let orig_o = locked_ov
            .map(|l| normalize_def_orient(&l.orient))
            .unwrap_or_else(|| normalize_def_orient(&m.orient));
        let halo = locked_ov
            .and_then(|l| l.halo_um)
            .unwrap_or_else(|| {
                if is_locked || m.halo_um.iter().any(|&v| v > 0.0) {
                    m.halo_um
                } else {
                    [default_halo; 4]
                }
            });
        let (mw, mh) = (m.width_um.max(0.5), m.height_um.max(0.5));
        let is_poly = macro_is_complex_poly(m, mw, mh);

        let legal_at = |x: f64, y: f64, o: &str| -> bool {
            let local_b = macro_body_rects_local(&m.polygon, mw, mh, o);
            let wb = shift_rects(&local_b, x, y);
            if !rects_inside_polygon(&wb, core_poly, EPS) {
                return false;
            }
            for &blk in hard_blockages {
                if wb.iter().any(|&r| rects_overlap(r, blk, EPS)) {
                    return false;
                }
            }
            let wh = expand_rects_halo(&wb, halo);
            !rects_list_overlap(&wh, &obstacle_halos, EPS)
        };

        let (px, py, po) = if is_locked {
            let lx = locked_ov.map(|l| l.llx).or(m.llx).unwrap_or(core_bbox[0]);
            let ly = locked_ov.map(|l| l.lly).or(m.lly).unwrap_or(core_bbox[1]);
            (lx, ly, orig_o)
        } else {
            // D5 & D13: Try exact original position first (exact-fit poly IP), then die-vertex/wall alignments
            let mut found: Option<(f64, f64, &'static str)> = None;
            let try_orients: Vec<&'static str> = if req.forbid_analog_orient_change {
                vec![orig_o]
            } else {
                let mut v = vec![orig_o];
                for &o in &["N", "FN", "FS", "S"] {
                    if !v.contains(&o) { v.push(o); }
                }
                v
            };

            // Target near linked port centroid or original position
            let (tx, ty) = if let Some(pl) = p_links.get(&m.inst_name) {
                let mut sx = 0.0;
                let mut sy = 0.0;
                let mut sw = 0.0;
                for &(_, x, y, w) in pl {
                    sx += x * w;
                    sy += y * w;
                    sw += w;
                }
                if sw > 0.0 { (sx / sw, sy / sw) } else { (core_bbox[0], core_bbox[1]) }
            } else {
                (m.orig_llx.or(m.llx).unwrap_or(core_bbox[0]), m.orig_lly.or(m.lly).unwrap_or(core_bbox[1]))
            };

            if let (Some(ox), Some(oy)) = (m.orig_llx.or(m.llx), m.orig_lly.or(m.lly)) {
                if legal_at(ox, oy, orig_o) {
                    found = Some((round4(ox), round4(oy), orig_o));
                }
            }
            if found.is_none() {
                for &cand_o in &try_orients {
                    let (ow, oh) = oriented_size(mw, mh, cand_o);
                    let min_x = core_bbox[0];
                    let max_x = (core_bbox[2] - ow).max(min_x);
                    let min_y = core_bbox[1];
                    let max_y = (core_bbox[3] - oh).max(min_y);
                    let local_b = macro_body_rects_local(&m.polygon, mw, mh, cand_o);

                    let mut xs = vec![min_x, max_x, (tx - 0.5 * ow).clamp(min_x, max_x)];
                    let mut ys = vec![min_y, max_y, (ty - 0.5 * oh).clamp(min_y, max_y)];
                    for &[vx, vy] in core_poly {
                        xs.push(vx.clamp(min_x, max_x));
                        xs.push((vx - ow).clamp(min_x, max_x));
                        ys.push(vy.clamp(min_y, max_y));
                        ys.push((vy - oh).clamp(min_y, max_y));
                        if is_poly {
                            for &rb in &local_b {
                                xs.push((vx - rb[0]).clamp(min_x, max_x));
                                xs.push((vx - rb[2]).clamp(min_x, max_x));
                                ys.push((vy - rb[1]).clamp(min_y, max_y));
                                ys.push((vy - rb[3]).clamp(min_y, max_y));
                            }
                        }
                    }
                    for &oh_r in &obstacle_halos {
                        xs.push((oh_r[2] + halo[0]).clamp(min_x, max_x));
                        xs.push((oh_r[0] - ow - halo[2]).clamp(min_x, max_x));
                        ys.push((oh_r[3] + halo[1]).clamp(min_y, max_y));
                        ys.push((oh_r[1] - oh - halo[3]).clamp(min_y, max_y));
                    }
                    xs.sort_by(|a, b| a.total_cmp(b));
                    xs.dedup_by(|a, b| (*a - *b).abs() < 0.5);
                    ys.sort_by(|a, b| a.total_cmp(b));
                    ys.dedup_by(|a, b| (*a - *b).abs() < 0.5);

                    let mut best: Option<(f64, f64, f64)> = None;
                    for &cx in &xs {
                        for &cy in &ys {
                            if !legal_at(cx, cy, cand_o) {
                                continue;
                            }
                            let wall_d = (cx - min_x).min(max_x - cx).min(cy - min_y).min(max_y - cy).max(0.0);
                            let port_d = (cx + 0.5 * ow - tx).abs() + (cy + 0.5 * oh - ty).abs();
                            let score = wall_d * 1.5 + port_d * 0.6;
                            if best.map_or(true, |b| score < b.2) {
                                best = Some((round4(cx), round4(cy), score));
                            }
                        }
                    }
                    if let Some((bx, by, _)) = best {
                        found = Some((bx, by, cand_o));
                        break;
                    }
                }
            }
            found.unwrap_or((
                m.orig_llx.or(m.llx).unwrap_or(core_bbox[0]),
                m.orig_lly.or(m.lly).unwrap_or(core_bbox[1]),
                orig_o,
            ))
        };

        let (ow, oh) = oriented_size(mw, mh, po);
        let local_b = macro_body_rects_local(&m.polygon, mw, mh, po);
        let wb = shift_rects(&local_b, px, py);
        let wh = expand_rects_halo(&wb, halo);
        obstacle_halos.extend(wh);
        ip_outer_bboxes.push(([px, py, px + ow, py + oh], m.inst_name.clone()));
        anchored.push(AnchoredIpPlacement {
            inst_name: m.inst_name.clone(),
            master: m.master.clone(),
            kind: m.kind.clone(),
            x: round4(px),
            y: round4(py),
            width_um: round4(ow),
            height_um: round4(oh),
            orient: po.to_string(),
            halo_um: halo,
            is_exact_fit_poly: is_poly,
            locked: is_locked,
        });
    }

    (anchored, obstacle_halos, ip_outer_bboxes)
}

/// Decomposes `(core_poly \ union(obstacle_halos))` into 4~10 clean, disjoint, human-readable Bays.
fn decompose_disjoint_bays(
    pack: &AutoPlacementInputPack,
    core_bbox: [f64; 4],
    core_poly: &[[f64; 2]],
    obstacle_halos: &[[f64; 4]],
    hard_blockages: &[[f64; 4]],
    ip_outer_bboxes: &[([f64; 4], String)],
) -> Vec<NamedBaySpec> {
    let mut xs: Vec<f64> = vec![core_bbox[0], core_bbox[2]];
    let mut ys: Vec<f64> = vec![core_bbox[1], core_bbox[3]];
    for &[vx, vy] in core_poly {
        xs.push(round4(vx.clamp(core_bbox[0], core_bbox[2])));
        ys.push(round4(vy.clamp(core_bbox[1], core_bbox[3])));
    }
    for &r in obstacle_halos.iter().chain(hard_blockages.iter()) {
        xs.push(round4(r[0].clamp(core_bbox[0], core_bbox[2])));
        xs.push(round4(r[2].clamp(core_bbox[0], core_bbox[2])));
        ys.push(round4(r[1].clamp(core_bbox[1], core_bbox[3])));
        ys.push(round4(r[3].clamp(core_bbox[1], core_bbox[3])));
    }
    xs.sort_by(|a, b| a.total_cmp(b));
    xs.dedup_by(|a, b| (*a - *b).abs() < 1.0);
    ys.sort_by(|a, b| a.total_cmp(b));
    ys.dedup_by(|a, b| (*a - *b).abs() < 1.0);
    if xs.len() < 2 || ys.len() < 2 {
        return vec![NamedBaySpec {
            bay_id: "BAY_1".to_string(),
            label: "BAY_1".to_string(),
            bbox: core_bbox,
            width_um: round4(core_bbox[2] - core_bbox[0]),
            height_um: round4(core_bbox[3] - core_bbox[1]),
            area_um2: round4((core_bbox[2] - core_bbox[0]) * (core_bbox[3] - core_bbox[1])),
            touching_die_edges: vec!["left".into(), "right".into(), "bottom".into(), "top".into()],
            ..Default::default()
        }];
    }

    let nx = xs.len() - 1;
    let ny = ys.len() - 1;
    let mut free = vec![false; nx * ny];
    for iy in 0..ny {
        let my = 0.5 * (ys[iy] + ys[iy + 1]);
        for ix in 0..nx {
            let mx = 0.5 * (xs[ix] + xs[ix + 1]);
            if !point_in_polygon(mx, my, core_poly, 0.01) {
                continue;
            }
            let blocked = obstacle_halos
                .iter()
                .chain(hard_blockages.iter())
                .any(|&r| mx > r[0] + 0.01 && mx < r[2] - 0.01 && my > r[1] + 0.01 && my < r[3] - 0.01);
            if !blocked {
                free[iy * nx + ix] = true;
            }
        }
    }

    // Greedily carve maximal disjoint rectangles (largest physical area first!)
    let mut used = vec![false; nx * ny];
    let mut raw_rects: Vec<[f64; 4]> = Vec::new();
    for _ in 0..32 {
        let mut best_area = 0.0f64;
        let mut best_cell_rect: Option<(usize, usize, usize, usize)> = None;
        for y0 in 0..ny {
            let mut heights = vec![0usize; nx];
            for y1 in y0..ny {
                for x in 0..nx {
                    if free[y1 * nx + x] && !used[y1 * nx + x] {
                        heights[x] += 1;
                    } else {
                        heights[x] = 0;
                    }
                }
                let span_y = ys[y1 + 1] - ys[y0];
                let need_rows = y1 - y0 + 1;
                let mut x0 = 0usize;
                while x0 < nx {
                    if heights[x0] < need_rows {
                        x0 += 1;
                        continue;
                    }
                    let mut x1 = x0;
                    while x1 + 1 < nx && heights[x1 + 1] >= need_rows {
                        x1 += 1;
                    }
                    let span_x = xs[x1 + 1] - xs[x0];
                    let area = span_x * span_y;
                    if area > best_area && span_x >= 18.0 && span_y >= 18.0 {
                        best_area = area;
                        best_cell_rect = Some((x0, y0, x1, y1));
                    }
                    x0 = x1 + 1;
                }
            }
        }
        let Some((x0, y0, x1, y1)) = best_cell_rect else {
            break;
        };
        for iy in y0..=y1 {
            for ix in x0..=x1 {
                used[iy * nx + ix] = true;
            }
        }
        raw_rects.push([round4(xs[x0]), round4(ys[y0]), round4(xs[x1 + 1]), round4(ys[y1 + 1])]);
    }

    // If too few giant bays (< 4), bisect the largest bays cleanly along longest axis so VLM has directional zones (NW/NE/SW/SE)
    let total_free_area: f64 = raw_rects.iter().map(|r| (r[2] - r[0]) * (r[3] - r[1])).sum::<f64>().max(1.0);
    while raw_rects.len() < 4 {
        let Some((idx, &big)) = raw_rects
            .iter()
            .enumerate()
            .max_by(|a, b| ((a.1[2] - a.1[0]) * (a.1[3] - a.1[1])).total_cmp(&((b.1[2] - b.1[0]) * (b.1[3] - b.1[1]))))
        else {
            break;
        };
        let bw = big[2] - big[0];
        let bh = big[3] - big[1];
        if bw * bh < total_free_area * 0.28 || bw.max(bh) < 160.0 {
            break;
        }
        raw_rects.remove(idx);
        if bw >= bh {
            let mid = round4(0.5 * (big[0] + big[2]));
            raw_rects.push([big[0], big[1], mid, big[3]]);
            raw_rects.push([mid, big[1], big[2], big[3]]);
        } else {
            let mid = round4(0.5 * (big[1] + big[3]));
            raw_rects.push([big[0], big[1], big[2], mid]);
            raw_rects.push([big[0], mid, big[2], big[3]]);
        }
    }

    // Keep top 10 largest bays and sort top-to-bottom, left-to-right for intuitive human/VLM naming
    raw_rects.sort_by(|a, b| ((b[2] - b[0]) * (b[3] - b[1])).total_cmp(&((a[2] - a[0]) * (a[3] - a[1]))));
    raw_rects.truncate(10);
    raw_rects.sort_by(|a, b| {
        let ay = 0.5 * (a[1] + a[3]);
        let by = 0.5 * (b[1] + b[3]);
        let ax = 0.5 * (a[0] + a[2]);
        let bx = 0.5 * (b[0] + b[2]);
        by.total_cmp(&ay).then_with(|| ax.total_cmp(&bx))
    });

    let core_cx = 0.5 * (core_bbox[0] + core_bbox[2]);
    let core_cy = 0.5 * (core_bbox[1] + core_bbox[3]);
    let mut bays = Vec::with_capacity(raw_rects.len());
    for (idx, r) in raw_rects.into_iter().enumerate() {
        let bw = round4(r[2] - r[0]);
        let bh = round4(r[3] - r[1]);
        let bcx = 0.5 * (r[0] + r[2]);
        let bcy = 0.5 * (r[1] + r[3]);
        let mut touching = Vec::new();
        if (r[0] - core_bbox[0]).abs() <= 5.0 { touching.push("left".to_string()); }
        if (core_bbox[2] - r[2]).abs() <= 5.0 { touching.push("right".to_string()); }
        if (r[1] - core_bbox[1]).abs() <= 5.0 { touching.push("bottom".to_string()); }
        if (core_bbox[3] - r[3]).abs() <= 5.0 { touching.push("top".to_string()); }

        let mut adj_ips: Vec<String> = Vec::new();
        let mut is_cavity = false;
        for (ab, ip_name) in ip_outer_bboxes {
            let (dx, dy) = rect_gap_distance(r, *ab);
            if dx <= 12.0 && dy <= 12.0 {
                adj_ips.push(ip_name.clone());
            }
            if bcx > ab[0] && bcx < ab[2] && bcy > ab[1] && bcy < ab[3] {
                is_cavity = true;
            }
        }
        adj_ips.sort();
        adj_ips.dedup();

        let mut adj_ports: FxHashSet<String> = FxHashSet::default();
        for p in &pack.boundary_pins {
            let dx = if p.x_um < r[0] { r[0] - p.x_um } else if p.x_um > r[2] { p.x_um - r[2] } else { 0.0 };
            let dy = if p.y_um < r[1] { r[1] - p.y_um } else if p.y_um > r[3] { p.y_um - r[3] } else { 0.0 };
            if dx + dy <= 40.0 {
                let bus = if p.bus_name.is_empty() { p.name.clone() } else { p.bus_name.clone() };
                adj_ports.insert(bus);
            }
        }
        let mut ap: Vec<String> = adj_ports.into_iter().collect();
        ap.sort();
        ap.truncate(6);

        let near_center = (bcx - core_cx).abs() < (core_bbox[2] - core_bbox[0]) * 0.22
            && (bcy - core_cy).abs() < (core_bbox[3] - core_bbox[1]) * 0.22;
        let bay_id = format!("BAY_{}", idx + 1);
        bays.push(NamedBaySpec {
            bay_id: bay_id.clone(),
            label: bay_id,
            bbox: r,
            width_um: bw,
            height_um: bh,
            area_um2: round4(bw * bh),
            touching_die_edges: touching,
            adjacent_analog_ips: adj_ips,
            adjacent_port_buses: ap,
            is_analog_cavity: is_cavity,
            near_core_center: near_center,
        });
    }
    bays
}

fn cluster_sram_banks(
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
    anchored_names: &FxHashSet<String>,
    m_links: &FxHashMap<String, Vec<(String, f64)>>,
    p_links: &FxHashMap<String, Vec<(String, f64, f64, f64)>>,
) -> Vec<MacroBankSpec> {
    let default_halo = req.halo_um.clamp(0.0, 20.0);
    let mut by_key: BTreeMap<(String, String, String), Vec<&MacroInstanceSpec>> = BTreeMap::new();
    for m in &pack.hypergraph_summary.macros {
        if anchored_names.contains(&m.inst_name) {
            continue;
        }
        let bist = m.bist_group.clone().unwrap_or_default();
        by_key
            .entry((bist, m.hier_group.clone(), m.master.clone()))
            .or_default()
            .push(m);
    }

    let mut raw_banks: Vec<(String, String, Vec<&MacroInstanceSpec>)> = Vec::new();
    for ((_bist, hier, master), mut members) in by_key {
        members.sort_by(|a, b| a.inst_name.cmp(&b.inst_name));
        // If a single bank has > 16 SRAMs, split into manageable sub-banks (<= 12 each) for flexible Bay placement
        if members.len() > 16 {
            let chunk_sz = ((members.len() + 1) / 2).min(12).max(4);
            for (ci, chunk) in members.chunks(chunk_sz).enumerate() {
                raw_banks.push((format!("{hier}#{}", ci + 1), master.clone(), chunk.to_vec()));
            }
        } else {
            raw_banks.push((hier, master, members));
        }
    }

    let mut bank_by_macro: FxHashMap<String, String> = FxHashMap::default();
    for (idx, (_, _, members)) in raw_banks.iter().enumerate() {
        let bid = format!("BANK_{}", idx + 1);
        for m in members {
            bank_by_macro.insert(m.inst_name.clone(), bid.clone());
        }
    }

    let mut banks = Vec::with_capacity(raw_banks.len());
    for (idx, (hier, master, members)) in raw_banks.into_iter().enumerate() {
        let bank_id = format!("BANK_{}", idx + 1);
        let halo = if members[0].halo_um.iter().any(|&v| v > 0.0) {
            members[0].halo_um
        } else {
            [default_halo; 4]
        };
        let mw = round4(members[0].width_um.max(0.5));
        let mh = round4(members[0].height_um.max(0.5));
        let pin_edge_n = master_primary_pin_edge_n(pack, &master);

        let mut sx = 0.0;
        let mut sy = 0.0;
        let mut sw = 0.0;
        let mut port_set: FxHashSet<String> = FxHashSet::default();
        let mut ip_set: FxHashSet<String> = FxHashSet::default();
        let mut other_banks: FxHashSet<String> = FxHashSet::default();
        for m in &members {
            if let Some(pl) = p_links.get(&m.inst_name) {
                for (bus, px, py, w) in pl {
                    port_set.insert(bus.clone());
                    sx += px * w;
                    sy += py * w;
                    sw += w;
                }
            }
            if let Some(ml) = m_links.get(&m.inst_name) {
                for (other, _) in ml {
                    if anchored_names.contains(other) {
                        ip_set.insert(other.clone());
                    } else if let Some(ob) = bank_by_macro.get(other) {
                        if ob != &bank_id {
                            other_banks.insert(ob.clone());
                        }
                    }
                }
            }
        }
        let mut lp: Vec<String> = port_set.into_iter().collect();
        lp.sort();
        lp.truncate(6);
        let mut lip: Vec<String> = ip_set.into_iter().collect();
        lip.sort();
        let mut lb: Vec<String> = other_banks.into_iter().collect();
        lb.sort();

        let rec_styles = if members.len() >= 4 {
            vec!["b2b_2col".into(), "b2b_2row".into(), "1col".into(), "1row".into()]
        } else if members.len() >= 2 {
            vec!["1col".into(), "1row".into(), "b2b_2col".into()]
        } else {
            vec!["1col".into()]
        };

        let short_hier = hier.rsplit('/').next().unwrap_or(&hier);
        banks.push(MacroBankSpec {
            bank_id: bank_id.clone(),
            label: format!("{bank_id} ({short_hier} x{})", members.len()),
            master,
            hier_group: hier.clone(),
            hier_tokens: tokenize_hier(&hier),
            count: members.len(),
            macro_w: mw,
            macro_h: mh,
            halo_um: halo,
            total_area_um2: round4(mw * mh * members.len() as f64),
            member_names: members.iter().map(|m| m.inst_name.clone()).collect(),
            primary_pin_edge_n: pin_edge_n.to_string(),
            linked_ports: lp,
            linked_port_centroid: if sw > 0.0 { Some([round4(sx / sw), round4(sy / sw)]) } else { None },
            linked_analog_ips: lip,
            linked_banks: lb,
            splittable: members.len() >= 4,
            recommended_styles: rec_styles,
        });
    }
    banks
}

#[pyfunction]
#[pyo3(signature = (input_json, request_json=None))]
pub fn analyze_block_bays_and_banks_rs(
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

    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(&pack, &req)
        .into_iter()
        .map(|(_, b)| b)
        .collect();
    let (m_links, p_links) = build_macro_connectivity(&pack);

    let (anchored_ips, obstacle_halos, ip_outer_bboxes) =
        place_anchored_ips(&pack, &req, core_bbox, &core_poly, &hard_blockages, &p_links);
    let anchored_names: FxHashSet<String> = anchored_ips.iter().map(|a| a.inst_name.clone()).collect();

    let bays = decompose_disjoint_bays(&pack, core_bbox, &core_poly, &obstacle_halos, &hard_blockages, &ip_outer_bboxes);
    let banks = cluster_sram_banks(&pack, &req, &anchored_names, &m_links, &p_links);

    let has_netlist_links = !pack.hypergraph_summary.hyperedges.is_empty()
        || !pack.hypergraph_summary.virtual_connections.is_empty();
    let has_pin_templates = pack.macro_masters.values().any(|mm| !mm.pins.is_empty());

    let spec_by_name: FxHashMap<&str, &MacroInstanceSpec> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|m| (m.inst_name.as_str(), m))
        .collect();
    let render_macros: Vec<RenderMacroItem> = anchored_ips
        .iter()
        .map(|a| {
            let poly = spec_by_name.get(a.inst_name.as_str()).map(|s| s.polygon.clone()).unwrap_or_default();
            RenderMacroItem {
                inst_name: a.inst_name.clone(),
                label: a.inst_name.rsplit('/').next().unwrap_or(&a.inst_name).to_string(),
                kind: a.kind.clone(),
                bank_id: String::new(),
                x: a.x,
                y: a.y,
                width_um: spec_by_name.get(a.inst_name.as_str()).map(|s| s.width_um).unwrap_or(a.width_um),
                height_um: spec_by_name.get(a.inst_name.as_str()).map(|s| s.height_um).unwrap_or(a.height_um),
                orient: a.orient.clone(),
                halo_um: a.halo_um,
                polygon: poly,
                pin_edges: Vec::new(),
                locked: a.locked,
            }
        })
        .collect();
    let render_bays: Vec<RenderBayItem> = bays
        .iter()
        .map(|b| RenderBayItem {
            bay_id: b.bay_id.clone(),
            label: format!("{} ({:.0}x{:.0})", b.bay_id, b.width_um, b.height_um),
            bbox: b.bbox,
            is_analog_cavity: b.is_analog_cavity,
        })
        .collect();
    let ports: Vec<RenderPortItem> = pack
        .boundary_pins
        .iter()
        .take(48)
        .map(|p| RenderPortItem {
            x: p.x_um,
            y: p.y_um,
            side: p.edge.clone(),
            label: p.bus_name.clone(),
        })
        .collect();

    let render_spec = RenderDiagnosticSpec {
        width: 1024,
        height: 1024,
        title: format!("NEW BLOCK BAYS: {}", pack.design_name),
        subtitle: format!(
            "IPS={} BAYS={} SRAM_BANKS={} NETLIST={} PINS={}",
            anchored_ips.len(),
            bays.len(),
            banks.len(),
            if has_netlist_links { "ON" } else { "FALLBACK" },
            if has_pin_templates { "ON" } else { "FALLBACK" }
        ),
        mode: "empty_bays".to_string(),
        die_bbox: pack.canvas.die_bbox,
        die_polygon: core_poly,
        macros: render_macros,
        bays: render_bays,
        flylines: Vec::new(),
        ports,
        congestion_hotspots: Vec::new(),
        warning_boxes: Vec::new(),
    };

    let analysis = BlockBayBankAnalysis {
        design_name: pack.design_name.clone(),
        die_bbox: pack.canvas.die_bbox,
        core_bbox,
        anchored_ips,
        bays,
        banks,
        has_netlist_links,
        has_pin_templates,
        render_spec_empty_bays: render_spec,
    };
    serde_json::to_string(&analysis).map_err(|e| PyValueError::new_err(e.to_string()))
}

// ---------------------------------------------------------------------------
// 3. Stage 3: Deterministic B2B Bank-in-Bay Physical Placement Engine (D7 Rules)
// ---------------------------------------------------------------------------

struct BankGridSlot {
    dx: f64,
    dy: f64,
    orient: &'static str,
    pin_facing_open: bool,
}

struct BuiltB2BGrid {
    w: f64,
    h: f64,
    slots: Vec<BankGridSlot>,
}

fn build_b2b_grid(
    count: usize,
    mw: f64,
    mh: f64,
    halo: [f64; 4],
    pin_edge_n: &str,
    wall_edge: &str,
    stack_tiers: usize,
    abut_gap: f64,
    pin_channel: f64,
    forbid_rot90: bool,
) -> BuiltB2BGrid {
    let n = count.max(1);
    let vertical = wall_edge == "left" || wall_edge == "right";
    let stack = stack_tiers.clamp(1, n.min(4));
    let runs = (n + stack - 1) / stack;

    // Pick orientation keeping SRAM 90-deg forbidden when requested
    let away = opposite_edge(wall_edge);
    let o_away = pick_orient_for_pin_facing(pin_edge_n, away, forbid_rot90, "N");
    let o_toward_wall = pick_orient_for_pin_facing(pin_edge_n, wall_edge, forbid_rot90, if o_away == "N" { "FN" } else { "N" });
    let (ow, oh) = oriented_size(mw, mh, o_away);

    let pin_on_depth = if pin_edge_n == "unknown" {
        true
    } else {
        let pe = map_pin_edge_by_orient(pin_edge_n, o_away);
        (vertical && (pe == "left" || pe == "right")) || (!vertical && (pe == "top" || pe == "bottom"))
    };

    let depth_dim = if vertical { ow } else { oh };
    let run_dim = if vertical { oh } else { ow };
    let depth_halo = if vertical { halo[0] + halo[2] } else { halo[1] + halo[3] };
    let run_halo = if vertical { halo[1] + halo[3] } else { halo[0] + halo[2] };

    // Depth axis positions (columns away from wall):
    // Col 0 faces away (into channel), Col 1 mirrors toward Col 0 (wide pin_channel between 0 & 1),
    // Col 1 & Col 2 abut back-to-back tightly (narrow abut_gap)!
    let mut us = vec![0.0f64];
    for c in 1..stack {
        let gap = if pin_on_depth {
            if c % 2 == 1 {
                pin_channel.max(depth_halo)
            } else {
                abut_gap.max(depth_halo)
            }
        } else {
            abut_gap.max(depth_halo)
        };
        us.push(round4(us[c - 1] + depth_dim + gap));
    }

    // Run axis positions (rows along wall):
    let mut vs = vec![0.0f64];
    for r in 1..runs {
        let gap = if !pin_on_depth && r % 2 == 1 {
            pin_channel.max(run_halo)
        } else {
            abut_gap.max(run_halo)
        };
        vs.push(round4(vs[r - 1] + run_dim + gap));
    }

    let total_depth = round4(us[stack - 1] + depth_dim);
    let total_run = round4(vs[runs - 1] + run_dim);
    let (bw, bh) = if vertical { (total_depth, total_run) } else { (total_run, total_depth) };

    let mut slots = Vec::with_capacity(n);
    for i in 0..n {
        let col = i % stack;
        let row = i / stack;
        let u = us[col];
        let v = vs[row];
        let dx = if vertical {
            if wall_edge == "left" { u } else { round4(bw - u - ow) }
        } else {
            v
        };
        let dy = if vertical {
            v
        } else if wall_edge == "bottom" {
            u
        } else {
            round4(bh - u - oh)
        };
        let orient = if pin_on_depth {
            if col % 2 == 0 { o_away } else { o_toward_wall }
        } else {
            o_away
        };
        let pe_w = map_pin_edge_by_orient(pin_edge_n, orient);
        // Never directly blocked by the wall behind col 0
        let pin_open = pe_w == "unknown" || !(col == 0 && pe_w == wall_edge);
        slots.push(BankGridSlot {
            dx: round4(dx),
            dy: round4(dy),
            orient,
            pin_facing_open: pin_open,
        });
    }

    BuiltB2BGrid {
        w: bw,
        h: bh,
        slots,
    }
}

fn pick_best_wall_for_bay(bay: &NamedBaySpec, req_wall: &str, core_bbox: [f64; 4]) -> &'static str {
    match req_wall {
        "left" => return "left",
        "right" => return "right",
        "top" => return "top",
        "bottom" => return "bottom",
        _ => {}
    }
    if let Some(first) = bay.touching_die_edges.first() {
        return match first.as_str() {
            "left" => "left",
            "right" => "right",
            "top" => "top",
            _ => "bottom",
        };
    }
    // For interior/cavity bays, hug whichever side is furthest from core center
    let cx = 0.5 * (bay.bbox[0] + bay.bbox[2]);
    let cy = 0.5 * (bay.bbox[1] + bay.bbox[3]);
    let dl = (cx - core_bbox[0]).abs();
    let dr = (core_bbox[2] - cx).abs();
    let db = (cy - core_bbox[1]).abs();
    let dt = (core_bbox[3] - cy).abs();
    let md = dl.min(dr).min(db).min(dt);
    if (md - dl).abs() < 1e-6 { "left" }
    else if (md - dr).abs() < 1e-6 { "right" }
    else if (md - db).abs() < 1e-6 { "bottom" }
    else { "top" }
}

#[pyfunction]
#[pyo3(signature = (input_json, analysis_json, plan_json, request_json=None))]
pub fn run_b2b_bay_placement_rs(
    input_json: &str,
    analysis_json: &str,
    plan_json: &str,
    request_json: Option<&str>,
) -> PyResult<String> {
    let pack: AutoPlacementInputPack = serde_json::from_str(input_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid input pack JSON: {e}")))?;
    let analysis: BlockBayBankAnalysis = serde_json::from_str(analysis_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid analysis JSON: {e}")))?;
    let plan: B2BBayPlanInput = serde_json::from_str(plan_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid B2B plan JSON: {e}")))?;
    let req: PlacementRequest = match request_json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s)
            .map_err(|e| PyValueError::new_err(format!("Invalid request JSON: {e}")))?,
        _ => PlacementRequest::default(),
    };

    let core_bbox = pack.canvas.effective_core_bbox();
    let core_poly = pack.canvas.effective_core_polygon();
    let hard_blockages: Vec<[f64; 4]> = effective_hard_blockages(&pack, &req)
        .into_iter()
        .map(|(_, b)| b)
        .collect();
    let ch_min = min_channel_um(&pack, &req);
    let px_opt = if req.pdn_snap { pack.pdn_spec.snap_pitch_x_um.filter(|&v| v > 1e-6) } else { None };
    let py_opt = if req.pdn_snap { pack.pdn_spec.snap_pitch_y_um.filter(|&v| v > 1e-6) } else { None };
    let ox = pack.pdn_spec.snap_offset_x_um;
    let oy = pack.pdn_spec.snap_offset_y_um;

    let spec_by_name: FxHashMap<&str, &MacroInstanceSpec> = pack
        .hypergraph_summary
        .macros
        .iter()
        .map(|m| (m.inst_name.as_str(), m))
        .collect();
    let bay_by_id: FxHashMap<&str, &NamedBaySpec> = analysis
        .bays
        .iter()
        .map(|b| (b.bay_id.as_str(), b))
        .collect();
    let bank_by_id: FxHashMap<&str, &MacroBankSpec> = analysis
        .banks
        .iter()
        .map(|b| (b.bank_id.as_str(), b))
        .collect();

    let mut placements: Vec<MacroPlacementOut> = Vec::with_capacity(pack.hypergraph_summary.macros.len());
    let mut placed_halos: Vec<[f64; 4]> = Vec::new();
    let mut placed_pin_obstacles: Vec<[f64; 4]> = Vec::new();
    let mut bank_id_by_macro: FxHashMap<String, String> = FxHashMap::default();
    let mut diagnostics: Vec<PlacementDiagnosticItem> = Vec::new();
    let mut bank_bay_summary: Vec<BTreeMap<String, serde_json::Value>> = Vec::new();

    // 1) Commit all anchored Analog / Hard IPs first (pushing exact rectilinear sub-rect halos!)
    for a in &analysis.anchored_ips {
        let poly = spec_by_name.get(a.inst_name.as_str()).map(|s| s.polygon.as_slice()).unwrap_or(&[]);
        let (mw, mh) = spec_by_name
            .get(a.inst_name.as_str())
            .map(|s| (s.width_um, s.height_um))
            .unwrap_or((a.width_um, a.height_um));
        let local_b = macro_body_rects_local(poly, mw, mh, &a.orient);
        let wb = shift_rects(&local_b, a.x, a.y);
        placed_halos.extend(expand_rects_halo(&wb, a.halo_um));
        let o = normalize_def_orient(&a.orient);
        let (ow, oh) = oriented_size(mw, mh, o);
        placements.push(MacroPlacementOut {
            inst_name: a.inst_name.clone(),
            x: round4(a.x),
            y: round4(a.y),
            width_um: round4(ow),
            height_um: round4(oh),
            orient: o.to_string(),
            openroad_orient: def_to_openroad_orient(o).to_string(),
            halo_um: a.halo_um,
            locked: a.locked,
            pdn_snapped: false,
            cluster_id: "anchored_ip".to_string(),
        });
    }

    // Build ordered list of Bank tasks (from plan assignments + any unassigned banks)
    let mut seen_banks: FxHashSet<String> = FxHashSet::default();
    let mut tasks: Vec<(String, BankBayAssignment)> = Vec::new();
    for asgn in &plan.assignments {
        if bank_by_id.contains_key(asgn.bank_id.as_str()) && seen_banks.insert(asgn.bank_id.clone()) {
            tasks.push((asgn.bank_id.clone(), asgn.clone()));
        }
    }
    for b in &analysis.banks {
        if seen_banks.insert(b.bank_id.clone()) {
            let default_bay = analysis.bays.first().map(|x| x.bay_id.clone()).unwrap_or_default();
            tasks.push((
                b.bank_id.clone(),
                BankBayAssignment {
                    bank_id: b.bank_id.clone(),
                    bay_id: default_bay,
                    wall_edge: "auto".to_string(),
                    style: "auto".to_string(),
                    pin_facing: "toward_core".to_string(),
                    stack_tiers: 0,
                    ..Default::default()
                },
            ));
        }
    }
    // Place larger banks first within plan
    tasks.sort_by(|a, b| {
        let aa = bank_by_id.get(a.0.as_str()).map(|x| x.total_area_um2).unwrap_or(0.0);
        let ba = bank_by_id.get(b.0.as_str()).map(|x| x.total_area_um2).unwrap_or(0.0);
        ba.total_cmp(&aa)
    });

    let mut placed_sram_total = 0usize;
    let mut b2b_paired_srams = 0usize;
    let mut pin_open_srams = 0usize;
    let mut leftover_macros: Vec<(String, &MacroBankSpec)> = Vec::new();

    for (bank_id, asgn) in tasks {
        let bank = bank_by_id[bank_id.as_str()];
        // Handle optional VLM split_counts across multiple bays
        let mut sub_slices: Vec<(Vec<String>, String)> = Vec::new();
        if !asgn.split_counts.is_empty() && asgn.split_counts.iter().sum::<usize>() == bank.member_names.len() {
            let mut cursor = 0usize;
            for (si, &cnt) in asgn.split_counts.iter().enumerate() {
                if cnt == 0 { continue; }
                let target_bay = asgn
                    .split_bay_ids
                    .get(si)
                    .cloned()
                    .unwrap_or_else(|| asgn.bay_id.clone());
                sub_slices.push((bank.member_names[cursor..cursor + cnt].to_vec(), target_bay));
                cursor += cnt;
            }
        } else {
            sub_slices.push((bank.member_names.clone(), asgn.bay_id.clone()));
        }

        for (members_slice, target_bay_id) in sub_slices {
            let mut candidate_bays: Vec<&NamedBaySpec> = Vec::new();
            if let Some(&tb) = bay_by_id.get(target_bay_id.as_str()) {
                candidate_bays.push(tb);
            }
            for b in &analysis.bays {
                if b.bay_id != target_bay_id {
                    candidate_bays.push(b);
                }
            }

            let base_abut = asgn.abut_gap_um.unwrap_or(2.0).max(bank.halo_um[0] + bank.halo_um[2]);
            let base_pin_ch = asgn.pin_channel_um.unwrap_or(ch_min.min(20.0)).max(base_abut + 4.0);

            let preferred_tiers: Vec<usize> = match (asgn.style.as_str(), asgn.stack_tiers) {
                (_, t) if t >= 1 => vec![t, 2, 1, 3],
                ("1col" | "1row", _) => vec![1, 2, 3],
                ("b2b_2col" | "b2b_2row", _) => vec![2, 1, 3, 4],
                _ => vec![2, 1, 3, 4],
            };

            let mut placed_ok: Option<(String, &'static str, usize, Vec<(String, f64, f64, &'static str, bool, bool)>)> = None;

            for (bay_rank, bay) in candidate_bays.iter().enumerate() {
                let prim_wall = pick_best_wall_for_bay(bay, &asgn.wall_edge, core_bbox);
                let mut try_walls = vec![prim_wall];
                for &w in &["left", "right", "top", "bottom"] {
                    if !try_walls.contains(&w) {
                        try_walls.push(w);
                    }
                }
                let [bx0, by0, bx1, by1] = bay.bbox;
                let h = bank.halo_um;

                'bay_try: for &wall in &try_walls {
                    for &tiers in &preferred_tiers {
                        for &(abut, pch) in &[(base_abut, base_pin_ch), (base_abut, base_abut + 2.0), (h[0] + h[2], h[0] + h[2])] {
                            let grid = build_b2b_grid(
                                members_slice.len(),
                                bank.macro_w,
                                bank.macro_h,
                                h,
                                &bank.primary_pin_edge_n,
                                wall,
                                tiers,
                                abut,
                                pch,
                                req.forbid_sram_rot90,
                            );
                            if grid.w > bay.width_um + 0.05 || grid.h > bay.height_um + 0.05 {
                                continue;
                            }
                            // Candidate anchor origins flush to `wall` inside Bay, plus obstacle-shifted positions
                            let mut xs = vec![bx0, bx0 + h[0], bx1 - grid.w, bx1 - grid.w - h[2]];
                            let mut ys = vec![by0, by0 + h[1], by1 - grid.h, by1 - grid.h - h[3]];
                            for &ph in placed_halos.iter().chain(placed_pin_obstacles.iter()) {
                                if rects_overlap([bx0 - 2.0, by0 - 2.0, bx1 + 2.0, by1 + 2.0], ph, 0.0) {
                                    xs.push(ph[2] + h[0]);
                                    xs.push(ph[0] - grid.w - h[2]);
                                    ys.push(ph[3] + h[1]);
                                    ys.push(ph[1] - grid.h - h[3]);
                                }
                            }
                            // Prioritize flush against wall
                            xs.retain(|&v| v >= bx0 - 0.02 && v + grid.w <= bx1 + 0.02);
                            ys.retain(|&v| v >= by0 - 0.02 && v + grid.h <= by1 + 0.02);
                            xs.sort_by(|a, b| match wall {
                                "right" => b.total_cmp(a),
                                _ => a.total_cmp(b),
                            });
                            xs.dedup_by(|a, b| (*a - *b).abs() < 0.25);
                            ys.sort_by(|a, b| match wall {
                                "top" => b.total_cmp(a),
                                _ => a.total_cmp(b),
                            });
                            ys.dedup_by(|a, b| (*a - *b).abs() < 0.25);

                            for &respect_pin_ch in &[true, false] {
                                for &gx in &xs {
                                    for &gy in &ys {
                                        // Try PDN-snapped anchor first if legal
                                        let anchor_cands = if px_opt.is_some() || py_opt.is_some() {
                                            let sx = px_opt.map_or(gx, |p| snap_to_step(gx, ox, p));
                                            let sy = py_opt.map_or(gy, |p| snap_to_step(gy, oy, p));
                                            vec![(sx, sy, true), (gx, gy, false)]
                                        } else {
                                            vec![(gx, gy, false)]
                                        };
                                        for (ax, ay, is_snapped) in anchor_cands {
                                            let mut all_legal = true;
                                            let mut temp_halos: Vec<[f64; 4]> = Vec::with_capacity(grid.slots.len());
                                            for sl in &grid.slots {
                                                let mx = round4(ax + sl.dx);
                                                let my = round4(ay + sl.dy);
                                                let (ow, oh) = oriented_size(bank.macro_w, bank.macro_h, sl.orient);
                                                let body = [mx, my, mx + ow, my + oh];
                                                if !rect_inside_polygon(body, &core_poly, EPS) {
                                                    all_legal = false;
                                                    break;
                                                }
                                                if hard_blockages.iter().any(|&blk| rects_overlap(body, blk, EPS)) {
                                                    all_legal = false;
                                                    break;
                                                }
                                                let hr = [mx - h[0], my - h[1], mx + ow + h[2], my + oh + h[3]];
                                                if placed_halos.iter().any(|&ph| rects_overlap(hr, ph, EPS))
                                                    || (respect_pin_ch && placed_pin_obstacles.iter().any(|&po| rects_overlap(hr, po, EPS)))
                                                    || temp_halos.iter().any(|&th| rects_overlap(hr, th, EPS))
                                                {
                                                    all_legal = false;
                                                    break;
                                                }
                                                temp_halos.push(hr);
                                            }
                                            if all_legal {
                                                let mut items = Vec::with_capacity(members_slice.len());
                                                for (mi, mname) in members_slice.iter().enumerate() {
                                                    let sl = &grid.slots[mi];
                                                    items.push((
                                                        mname.clone(),
                                                        round4(ax + sl.dx),
                                                        round4(ay + sl.dy),
                                                        sl.orient,
                                                        is_snapped,
                                                        sl.pin_facing_open,
                                                    ));
                                                }
                                                if bay_rank > 0 {
                                                    diagnostics.push(PlacementDiagnosticItem {
                                                        bank_id: bank_id.clone(),
                                                        bay_id: target_bay_id.clone(),
                                                        severity: "warning".to_string(),
                                                        reason: "bay_spillover".to_string(),
                                                        detail: format!(
                                                            "{} ({}xSRAM) did not fit in assigned {} ({:.0}x{:.0}um); placed cleanly into {} instead.",
                                                            bank_id, members_slice.len(), target_bay_id,
                                                            bay_by_id.get(target_bay_id.as_str()).map(|x| x.width_um).unwrap_or(0.0),
                                                            bay_by_id.get(target_bay_id.as_str()).map(|x| x.height_um).unwrap_or(0.0),
                                                            bay.bay_id
                                                        ),
                                                        suggestion: format!(
                                                            "Assign {} directly to {} or split into smaller sub-banks.",
                                                            bank_id, bay.bay_id
                                                        ),
                                                    });
                                                }
                                                placed_ok = Some((bay.bay_id.clone(), wall, tiers, items));
                                                break 'bay_try;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if placed_ok.is_some() {
                    break;
                }
            }

            if let Some((used_bay, used_wall, used_tiers, items)) = placed_ok {
                let mut sum_entry = BTreeMap::new();
                sum_entry.insert("bank_id".into(), serde_json::json!(bank_id));
                sum_entry.insert("bay_id".into(), serde_json::json!(used_bay));
                sum_entry.insert("wall_edge".into(), serde_json::json!(used_wall));
                sum_entry.insert("stack_tiers".into(), serde_json::json!(used_tiers));
                sum_entry.insert("count".into(), serde_json::json!(items.len()));
                bank_bay_summary.push(sum_entry);

                for (mname, mx, my, o, snapped, pin_open) in items {
                    let (ow, oh) = oriented_size(bank.macro_w, bank.macro_h, o);
                    let h = bank.halo_um;
                    placed_halos.push([mx - h[0], my - h[1], mx + ow + h[2], my + oh + h[3]]);
                    let pe_w = map_pin_edge_by_orient(&bank.primary_pin_edge_n, o);
                    let pch_ext = base_pin_ch.max(ch_min);
                    let pin_obs = [
                        mx - if pe_w == "left" { pch_ext.max(h[0]) } else { h[0] },
                        my - if pe_w == "bottom" { pch_ext.max(h[1]) } else { h[1] },
                        mx + ow + if pe_w == "right" { pch_ext.max(h[2]) } else { h[2] },
                        my + oh + if pe_w == "top" { pch_ext.max(h[3]) } else { h[3] },
                    ];
                    placed_pin_obstacles.push(pin_obs);
                    bank_id_by_macro.insert(mname.clone(), bank_id.clone());
                    placed_sram_total += 1;
                    b2b_paired_srams += 1;
                    if pin_open { pin_open_srams += 1; }
                    placements.push(MacroPlacementOut {
                        inst_name: mname,
                        x: mx,
                        y: my,
                        width_um: round4(ow),
                        height_um: round4(oh),
                        orient: o.to_string(),
                        openroad_orient: def_to_openroad_orient(o).to_string(),
                        halo_um: h,
                        locked: false,
                        pdn_snapped: snapped,
                        cluster_id: bank_id.clone(),
                    });
                }
            } else {
                diagnostics.push(PlacementDiagnosticItem {
                    bank_id: bank_id.clone(),
                    bay_id: target_bay_id.clone(),
                    severity: "error".to_string(),
                    reason: "bank_grid_did_not_fit_any_bay".to_string(),
                    detail: format!(
                        "Rigid B2B bank {} ({} macros, {:.0}x{:.0}um) exceeded remaining bay extents; falling back to per-macro legal slot placement.",
                        bank_id, members_slice.len(), bank.macro_w, bank.macro_h
                    ),
                    suggestion: format!("Split {} across 2 bays using split_counts or reduce pin_channel_um.", bank_id),
                });
                for mname in members_slice {
                    leftover_macros.push((mname, bank));
                }
            }
        }
    }

    // 2) Legal per-macro fallback for any leftover macros (strictly respecting forbid_sram_rot90 & core_poly!)
    if !leftover_macros.is_empty() {
        let mut xs_base: Vec<f64> = vec![core_bbox[0], core_bbox[2]];
        let mut ys_base: Vec<f64> = vec![core_bbox[1], core_bbox[3]];
        for &[vx, vy] in &core_poly {
            xs_base.push(vx);
            ys_base.push(vy);
        }
        for (mname, bank) in leftover_macros {
            let h = bank.halo_um;
            let o = pick_orient_for_pin_facing(&bank.primary_pin_edge_n, "right", req.forbid_sram_rot90, "N");
            let (ow, oh) = oriented_size(bank.macro_w, bank.macro_h, o);
            let min_x = core_bbox[0];
            let max_x = (core_bbox[2] - ow).max(min_x);
            let min_y = core_bbox[1];
            let max_y = (core_bbox[3] - oh).max(min_y);
            let mut xs = xs_base.clone();
            let mut ys = ys_base.clone();
            for b in &analysis.bays {
                xs.push(b.bbox[0]);
                xs.push(b.bbox[0] + h[0]);
                xs.push(b.bbox[2] - ow);
                xs.push(b.bbox[2] - ow - h[2]);
                ys.push(b.bbox[1]);
                ys.push(b.bbox[1] + h[1]);
                ys.push(b.bbox[3] - oh);
                ys.push(b.bbox[3] - oh - h[3]);
            }
            for &ph in &placed_halos {
                xs.push(ph[2] + h[0]);
                xs.push(ph[0] - ow - h[2]);
                ys.push(ph[3] + h[1]);
                ys.push(ph[1] - oh - h[3]);
            }
            xs.retain(|&v| v >= min_x - 0.01 && v <= max_x + 0.01);
            ys.retain(|&v| v >= min_y - 0.01 && v <= max_y + 0.01);
            xs.sort_by(|a, b| a.total_cmp(b));
            xs.dedup_by(|a, b| (*a - *b).abs() < 0.25);
            ys.sort_by(|a, b| a.total_cmp(b));
            ys.dedup_by(|a, b| (*a - *b).abs() < 0.25);

            let mut best: Option<(f64, f64, f64)> = None;
            for &cx in &xs {
                for &cy in &ys {
                    let body = [cx, cy, cx + ow, cy + oh];
                    if !rect_inside_polygon(body, &core_poly, EPS) {
                        continue;
                    }
                    if hard_blockages.iter().any(|&blk| rects_overlap(body, blk, EPS)) {
                        continue;
                    }
                    let hr = [cx - h[0], cy - h[1], cx + ow + h[2], cy + oh + h[3]];
                    if placed_halos.iter().any(|&ph| rects_overlap(hr, ph, EPS)) {
                        continue;
                    }
                    let wd = (cx - min_x).min(max_x - cx).min(cy - min_y).min(max_y - cy).max(0.0);
                    if best.map_or(true, |b| wd < b.2) {
                        best = Some((round4(cx), round4(cy), wd));
                    }
                }
            }
            if let Some((lx, ly, _)) = best {
                placed_halos.push([lx - h[0], ly - h[1], lx + ow + h[2], ly + oh + h[3]]);
                bank_id_by_macro.insert(mname.clone(), bank.bank_id.clone());
                placed_sram_total += 1;
                pin_open_srams += 1;
                placements.push(MacroPlacementOut {
                    inst_name: mname,
                    x: lx,
                    y: ly,
                    width_um: round4(ow),
                    height_um: round4(oh),
                    orient: o.to_string(),
                    openroad_orient: def_to_openroad_orient(o).to_string(),
                    halo_um: h,
                    locked: false,
                    pdn_snapped: false,
                    cluster_id: bank.bank_id.clone(),
                });
            }
        }
    }

    let bundle = evaluate_bundle(&pack, &placements, &[], &req, None);
    let b2b_score = if placed_sram_total > 0 {
        round4(b2b_paired_srams as f64 / placed_sram_total as f64)
    } else {
        1.0
    };
    let pin_open_pct = if placed_sram_total > 0 {
        round4(100.0 * pin_open_srams as f64 / placed_sram_total as f64)
    } else {
        100.0
    };

    // Build candidate diagnostic render spec (with warning boxes from legality/channel violations)
    let mut warn_boxes: Vec<[f64; 4]> = Vec::new();
    for v in &bundle.legality_check.violations {
        if let Some(bb) = v.bbox {
            if v.severity == "error" || v.rule == "channel_width" {
                warn_boxes.push(bb);
            }
        }
    }
    let mut render_macros = Vec::with_capacity(placements.len());
    let mut center_by_name: FxHashMap<String, (f64, f64)> = FxHashMap::default();
    for p in &placements {
        center_by_name.insert(p.inst_name.clone(), (p.x + 0.5 * p.width_um, p.y + 0.5 * p.height_um));
        let spec_m = spec_by_name.get(p.inst_name.as_str()).copied();
        let kind = spec_m.map(|s| s.kind.clone()).unwrap_or_else(|| "sram".to_string());
        let master = spec_m.map(|s| s.master.as_str()).unwrap_or("");
        let pe_n = master_primary_pin_edge_n(&pack, master);
        let pe_w = map_pin_edge_by_orient(pe_n, &p.orient);
        let bid = bank_id_by_macro.get(&p.inst_name).cloned().unwrap_or_default();
        let lbl = if !kind.eq_ignore_ascii_case("sram") {
            p.inst_name.rsplit('/').next().unwrap_or(&p.inst_name).to_string()
        } else {
            bid.replace("BANK_", "B")
        };
        render_macros.push(RenderMacroItem {
            inst_name: p.inst_name.clone(),
            label: lbl,
            kind,
            bank_id: bid,
            x: p.x,
            y: p.y,
            width_um: spec_m.map(|s| s.width_um).unwrap_or(p.width_um),
            height_um: spec_m.map(|s| s.height_um).unwrap_or(p.height_um),
            orient: p.orient.clone(),
            halo_um: p.halo_um,
            polygon: spec_m.map(|s| s.polygon.clone()).unwrap_or_default(),
            pin_edges: if pe_w != "unknown" { vec![pe_w.to_string()] } else { Vec::new() },
            locked: p.locked,
        });
    }
    let (m_links, p_links) = build_macro_connectivity(&pack);
    let mut flylines = Vec::new();
    for (mname, pl) in &p_links {
        if let Some(&(mx, my)) = center_by_name.get(mname) {
            for (_, px, py, w) in pl.iter().take(2) {
                flylines.push(RenderFlylineItem { x0: mx, y0: my, x1: *px, y1: *py, weight: *w });
            }
        }
    }
    for (a, ml) in &m_links {
        if let Some(&(ax, ay)) = center_by_name.get(a) {
            for (b, w) in ml.iter().take(2) {
                if a < b {
                    if let Some(&(bx, by)) = center_by_name.get(b) {
                        flylines.push(RenderFlylineItem { x0: ax, y0: ay, x1: bx, y1: by, weight: *w });
                    }
                }
            }
        }
    }
    flylines.sort_by(|a, b| b.weight.total_cmp(&a.weight));
    flylines.truncate(12);

    let render_spec = RenderDiagnosticSpec {
        width: 1024,
        height: 1024,
        title: format!("CANDIDATE: {}", plan.strategy_id),
        subtitle: format!(
            "LEGAL={} COMP={:.2} B2B={:.0}% PIN_OPEN={:.0}% CORE_OPEN={:.1}% HPWL={:.0}",
            if bundle.legality_check.passed { "PASS" } else { "FAIL" },
            bundle.human_likeness_scores.composite_score,
            b2b_score * 100.0,
            pin_open_pct,
            bundle.proxy_metrics.core_open_pct,
            bundle.proxy_metrics.weighted_hpwl_um
        ),
        mode: "candidate".to_string(),
        die_bbox: pack.canvas.die_bbox,
        die_polygon: core_poly,
        macros: render_macros,
        bays: analysis
            .bays
            .iter()
            .map(|b| RenderBayItem {
                bay_id: b.bay_id.clone(),
                label: b.bay_id.clone(),
                bbox: b.bbox,
                is_analog_cavity: b.is_analog_cavity,
            })
            .collect(),
        flylines,
        ports: pack
            .boundary_pins
            .iter()
            .take(48)
            .map(|p| RenderPortItem {
                x: p.x_um,
                y: p.y_um,
                side: p.edge.clone(),
                label: p.bus_name.clone(),
            })
            .collect(),
        congestion_hotspots: Vec::new(),
        warning_boxes: warn_boxes,
    };

    let mut stats = BTreeMap::new();
    stats.insert("b2b_regularity_score".into(), b2b_score);
    stats.insert("pin_facing_open_pct".into(), pin_open_pct);
    stats.insert("bays_count".into(), analysis.bays.len() as f64);
    stats.insert("banks_count".into(), analysis.banks.len() as f64);
    stats.insert("diagnostics_count".into(), diagnostics.len() as f64);

    let rationale = format!(
        "[{}] {} — B2B 정돈도 {:.0}%, 오픈 핀 정렬 {:.0}%, Legality={}, Composite={:.3}, Core Open={:.1}%, HPWL={:.1}um.",
        plan.label,
        if plan.rationale.is_empty() { "Bay/Bank B2B 결정론적 배치" } else { plan.rationale.as_str() },
        b2b_score * 100.0,
        pin_open_pct,
        if bundle.legality_check.passed { "PASS" } else { "FAIL" },
        bundle.human_likeness_scores.composite_score,
        bundle.proxy_metrics.core_open_pct,
        bundle.proxy_metrics.weighted_hpwl_um,
    );

    let candidate = PlacementCandidate {
        candidate_id: plan.strategy_id.clone(),
        profile: plan.strategy_id.clone(),
        label: plan.label.clone(),
        macro_placements: placements,
        sub_block_polygons: Vec::new(),
        legality_check: bundle.legality_check,
        human_likeness_scores: bundle.human_likeness_scores,
        proxy_metrics: bundle.proxy_metrics,
        rationale_summary: rationale,
        flyline_image_ref: None,
        solver_stats: stats,
    };

    let outcome = B2BPlacementOutcome {
        candidate,
        diagnostics,
        b2b_regularity_score: b2b_score,
        pin_facing_open_pct: pin_open_pct,
        bank_bay_summary,
        render_spec,
    };
    serde_json::to_string(&outcome).map_err(|e| PyValueError::new_err(e.to_string()))
}

// ---------------------------------------------------------------------------
// 4. Golden Profile Similarity Ranker & Deterministic Fallback Plan Generator
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
struct GoldenRankEntryIn {
    pub golden_id: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub block_id: String,
    pub profile: GoldenFpProfile,
}

#[derive(Debug, Clone, Serialize)]
struct GoldenRankEntryOut {
    pub golden_id: String,
    pub project_id: String,
    pub block_id: String,
    pub design_name: String,
    pub similarity_score: f64,
    pub same_project: bool,
    pub matched_tokens: Vec<String>,
}

#[pyfunction]
#[pyo3(signature = (target_analysis_json, golden_entries_json, target_project_id=None))]
pub fn rank_golden_profiles_rs(
    target_analysis_json: &str,
    golden_entries_json: &str,
    target_project_id: Option<&str>,
) -> PyResult<String> {
    let target: BlockBayBankAnalysis = serde_json::from_str(target_analysis_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid target analysis JSON: {e}")))?;
    let entries: Vec<GoldenRankEntryIn> = serde_json::from_str(golden_entries_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid golden entries JSON: {e}")))?;

    let target_tokens: FxHashSet<String> = target
        .banks
        .iter()
        .flat_map(|b| b.hier_tokens.iter().cloned())
        .collect();
    let die_area = ((target.die_bbox[2] - target.die_bbox[0]) * (target.die_bbox[3] - target.die_bbox[1])).max(1.0);
    let target_sram_cnt: usize = target.banks.iter().map(|b| b.count).sum();
    let target_analog_cnt = target.anchored_ips.len();

    let mut ranked: Vec<GoldenRankEntryOut> = entries
        .into_iter()
        .map(|e| {
            let g_tokens: FxHashSet<String> = e.profile.hier_tokens.iter().cloned().collect();
            let inter: Vec<String> = target_tokens.intersection(&g_tokens).cloned().collect();
            let union_len = target_tokens.union(&g_tokens).count().max(1);
            let token_sim = inter.len() as f64 / union_len as f64;

            let sram_sim = 1.0
                - ((target_sram_cnt as f64 - e.profile.sram_count as f64).abs()
                    / (target_sram_cnt.max(e.profile.sram_count).max(1) as f64));
            let analog_sim = 1.0
                - ((target_analog_cnt as f64 - e.profile.analog_ip_count as f64).abs()
                    / (target_analog_cnt.max(e.profile.analog_ip_count).max(1) as f64));
            let area_sim = (die_area.min(e.profile.die_area_um2.max(1.0))
                / die_area.max(e.profile.die_area_um2.max(1.0)))
            .clamp(0.0, 1.0);
            let same_proj = target_project_id.map_or(false, |tp| !tp.is_empty() && tp == e.project_id);
            let proj_bonus = if same_proj { 0.12 } else { 0.0 };

            let score = round4(
                (0.42 * token_sim + 0.22 * sram_sim + 0.18 * analog_sim + 0.10 * area_sim + proj_bonus)
                    * e.profile.quality_score.clamp(0.5, 1.0),
            );
            let mut matched = inter;
            matched.sort();
            GoldenRankEntryOut {
                golden_id: e.golden_id,
                project_id: e.project_id,
                block_id: e.block_id,
                design_name: e.profile.design_name,
                similarity_score: score,
                same_project: same_proj,
                matched_tokens: matched,
            }
        })
        .collect();

    ranked.sort_by(|a, b| b.similarity_score.total_cmp(&a.similarity_score));
    serde_json::to_string(&ranked).map_err(|e| PyValueError::new_err(e.to_string()))
}

/// Generates 3 diverse, deterministic Golden-guided B2B Bay/Bank plans (used as baseline & D16 VLM-outage fallback).
#[pyfunction]
#[pyo3(signature = (analysis_json, golden_profiles_json=None))]
pub fn build_deterministic_b2b_plans_rs(
    analysis_json: &str,
    golden_profiles_json: Option<&str>,
) -> PyResult<String> {
    let analysis: BlockBayBankAnalysis = serde_json::from_str(analysis_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid analysis JSON: {e}")))?;
    let goldens: Vec<GoldenFpProfile> = golden_profiles_json
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    // Derive preferred abut_gap & pin_channel from Golden pool medians (or sensible defaults)
    let mut abut_vals: Vec<f64> = goldens.iter().map(|g| g.median_abut_gap_um).filter(|&v| v > 0.0).collect();
    let mut ch_vals: Vec<f64> = goldens.iter().map(|g| g.median_pin_channel_um).filter(|&v| v > 0.0).collect();
    let pref_abut = median_or(&mut abut_vals, 2.0);
    let pref_ch = median_or(&mut ch_vals, 16.0);

    let die_bbox = analysis.die_bbox;
    let die_w = (die_bbox[2] - die_bbox[0]).max(1.0);
    let die_h = (die_bbox[3] - die_bbox[1]).max(1.0);

    // Match each target bank against closest Golden bank pattern if available
    let golden_bank_hint = |bank: &MacroBankSpec| -> Option<&GoldenBankPattern> {
        let bt: FxHashSet<&str> = bank.hier_tokens.iter().map(|s| s.as_str()).collect();
        let mut best: Option<(&GoldenBankPattern, f64)> = None;
        for g in &goldens {
            for gb in &g.banks {
                let gt: FxHashSet<&str> = gb.hier_tokens.iter().map(|s| s.as_str()).collect();
                let inter = bt.intersection(&gt).count();
                let union = bt.union(&gt).count().max(1);
                let mut sc = inter as f64 / union as f64;
                if gb.master == bank.master {
                    sc += 0.35;
                }
                if sc > 0.15 && best.map_or(true, |b| sc > b.1) {
                    best = Some((gb, sc));
                }
            }
        }
        best.map(|b| b.0)
    };

    let mut plans = Vec::with_capacity(3);
    let configs = [
        ("b2b_golden_analogy", "Golden-Guided B2B Bay Plan", "b2b_2col", 2usize),
        ("b2b_dataflow_ports", "Dataflow & Analog Pocket Priority", "b2b_2row", 2usize),
        ("b2b_core_open_1tier", "Single-Tier Perimeter Core-Open", "1col", 1usize),
    ];

    for (strat_idx, (sid, label, def_style, def_tiers)) in configs.iter().enumerate() {
        let mut bay_rem_area: Vec<f64> = analysis.bays.iter().map(|b| b.area_um2).collect();
        let mut assignments = Vec::with_capacity(analysis.banks.len());

        for (bi, bank) in analysis.banks.iter().enumerate() {
            let hint = golden_bank_hint(bank);
            let mut best_bay_idx = 0usize;
            let mut best_score = f64::NEG_INFINITY;

            for (idx, bay) in analysis.bays.iter().enumerate() {
                let bcx = 0.5 * (bay.bbox[0] + bay.bbox[2]);
                let bcy = 0.5 * (bay.bbox[1] + bay.bbox[3]);
                let mut sc = (bay_rem_area[idx] / bank.total_area_um2.max(1.0)).clamp(-2.0, 2.5);
                if bay.width_um + 0.1 >= bank.macro_w && bay.height_um + 0.1 >= bank.macro_h {
                    sc += 1.5;
                }
                // Strategy 0: Golden analogy relative position + cavity preference
                if strat_idx == 0 {
                    if let Some(gb) = hint {
                        let gx = die_bbox[0] + gb.norm_cx * die_w;
                        let gy = die_bbox[1] + gb.norm_cy * die_h;
                        let d = ((bcx - gx).abs() / die_w) + ((bcy - gy).abs() / die_h);
                        sc += 1.5 - d * 2.0;
                        if gb.inside_analog_cavity == bay.is_analog_cavity {
                            sc += 0.8;
                        }
                    }
                }
                // Strategy 1: Dataflow port + Analog IP adjacency
                if let Some([px, py]) = bank.linked_port_centroid {
                    let d = ((bcx - px).abs() / die_w) + ((bcy - py).abs() / die_h);
                    sc += (if strat_idx == 1 { 2.4 } else { 1.1 }) * (1.0 - d);
                }
                if !bank.linked_analog_ips.is_empty() && bay.is_analog_cavity {
                    sc += if strat_idx == 1 { 2.2 } else { 1.2 };
                }
                // Strategy 2: Spread around outer walls keeping center open
                if strat_idx == 2 {
                    if !bay.touching_die_edges.is_empty() {
                        sc += 1.5;
                    }
                    if bay.near_core_center {
                        sc -= 1.2;
                    }
                    if idx == bi % analysis.bays.len().max(1) {
                        sc += 0.4;
                    }
                }
                if sc > best_score {
                    best_score = sc;
                    best_bay_idx = idx;
                }
            }

            if !analysis.bays.is_empty() {
                bay_rem_area[best_bay_idx] -= bank.total_area_um2 * 1.25;
                let chosen_bay = &analysis.bays[best_bay_idx];
                let style = if strat_idx == 0 {
                    hint.map(|g| g.style.clone()).unwrap_or_else(|| def_style.to_string())
                } else {
                    def_style.to_string()
                };
                let tiers = if strat_idx == 0 {
                    hint.map(|g| g.stack_tiers).unwrap_or(*def_tiers)
                } else {
                    *def_tiers
                };
                let chosen_wall = if let Some(gb) = hint.filter(|g| {
                    matches!(g.wall_edge.as_str(), "left" | "right" | "top" | "bottom")
                        && chosen_bay.touching_die_edges.iter().any(|e| e == &g.wall_edge)
                }) {
                    gb.wall_edge.clone()
                } else if let Some([px, py]) = bank.linked_port_centroid {
                    let mut best_e = "auto".to_string();
                    let mut best_d = f64::INFINITY;
                    for e in &chosen_bay.touching_die_edges {
                        let d = match e.as_str() {
                            "left" => (px - chosen_bay.bbox[0]).abs(),
                            "right" => (chosen_bay.bbox[2] - px).abs(),
                            "bottom" => (py - chosen_bay.bbox[1]).abs(),
                            "top" => (chosen_bay.bbox[3] - py).abs(),
                            _ => f64::INFINITY,
                        };
                        if d < best_d {
                            best_d = d;
                            best_e = e.clone();
                        }
                    }
                    best_e
                } else {
                    "auto".to_string()
                };
                assignments.push(BankBayAssignment {
                    bank_id: bank.bank_id.clone(),
                    bay_id: chosen_bay.bay_id.clone(),
                    wall_edge: chosen_wall,
                    style,
                    pin_facing: "toward_core".to_string(),
                    stack_tiers: tiers,
                    abut_gap_um: Some(pref_abut),
                    pin_channel_um: Some(pref_ch),
                    split_counts: Vec::new(),
                    split_bay_ids: Vec::new(),
                });
            }
        }

        plans.push(B2BBayPlanInput {
            strategy_id: sid.to_string(),
            label: label.to_string(),
            rationale: format!(
                "Golden-{} 기반 결정론적 B2B 전략 (abut={:.1}um, channel={:.1}um)",
                goldens.len(),
                pref_abut,
                pref_ch
            ),
            assignments,
        });
    }

    serde_json::to_string(&plans).map_err(|e| PyValueError::new_err(e.to_string()))
}
