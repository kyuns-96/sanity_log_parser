//! OpenDB-style 7-domain in-memory schema, 8-orientation geometry, static PDN parser,
//! and 8GB-RAM-safe `Unplace` + Soft-Cluster compaction for Automated Top Partitioning & Macro Placement.
use crate::netlist_graph::RsNetlistGraph;
use crate::placement_anchors::{
    is_scan_in, pin_base, Ctx, DIR_INOUT, DIR_INPUT, DIR_OUTPUT, ID_MASK, PORT_TAG, ROLE_CLOCK,
};
pub use crate::util::{
    normalize_def_orient, oriented_size, point_in_polygon, round4, transform_local_point,
};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_MAX_FANOUT: usize = 200;
pub const DEFAULT_NUM_HOP_THR: u32 = 4;

// ---------------------------------------------------------------------------
// 7-Domain In-Memory Structures (Section 3.1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TechLayerRule {
    pub name: String,
    /// "H" or "V"
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub pitch_um: f64,
    #[serde(default)]
    pub offset_um: f64,
    #[serde(default)]
    pub min_width_um: f64,
    #[serde(default)]
    pub min_spacing_um: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TechSpec {
    #[serde(default = "default_mfg_grid")]
    pub manufacturing_grid_um: f64,
    #[serde(default = "default_site_w")]
    pub site_width_um: f64,
    #[serde(default = "default_site_h")]
    pub site_height_um: f64,
    #[serde(default)]
    pub layers: Vec<TechLayerRule>,
}

fn default_mfg_grid() -> f64 {
    0.005
}
fn default_site_w() -> f64 {
    0.2
}
fn default_site_h() -> f64 {
    1.8
}

impl Default for TechSpec {
    fn default() -> Self {
        Self {
            manufacturing_grid_um: default_mfg_grid(),
            site_width_um: default_site_w(),
            site_height_um: default_site_h(),
            layers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MacroPinSpec {
    pub name: String,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub layer: String,
    /// Relative position in unrotated (N/R0) macro coordinates (microns)
    #[serde(default)]
    pub rel_x_um: f64,
    #[serde(default)]
    pub rel_y_um: f64,
    /// "left" | "right" | "top" | "bottom" | "center"
    #[serde(default)]
    pub edge: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MacroMasterSpec {
    pub master: String,
    pub width_um: f64,
    pub height_um: f64,
    #[serde(default)]
    pub class_name: String,
    #[serde(default)]
    pub pins: Vec<MacroPinSpec>,
    /// Internal metal obstructions [x0, y0, x1, y1] in unrotated local coordinates
    #[serde(default)]
    pub obs_rects: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SiteRowSpec {
    pub name: String,
    pub origin_x_um: f64,
    pub origin_y_um: f64,
    pub step_x_um: f64,
    pub num_sites: u32,
    pub height_um: f64,
    #[serde(default)]
    pub orient: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TrackSpec {
    pub layer: String,
    /// "X" or "Y"
    pub axis: String,
    pub start_um: f64,
    pub step_um: f64,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BlockageSpec {
    #[serde(default)]
    pub name: String,
    /// "hard" | "soft" | "partial"
    #[serde(default = "default_hard_kind")]
    pub kind: String,
    pub bbox: [f64; 4],
    #[serde(default)]
    pub max_density_pct: Option<f64>,
}

fn default_hard_kind() -> String {
    "hard".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FloorplanCanvasSpec {
    pub die_bbox: [f64; 4],
    #[serde(default)]
    pub die_polygon: Vec<[f64; 2]>,
    #[serde(default)]
    pub core_bbox: [f64; 4],
    #[serde(default)]
    pub core_polygon: Vec<[f64; 2]>,
    #[serde(default)]
    pub site_rows: Vec<SiteRowSpec>,
    #[serde(default)]
    pub tracks: Vec<TrackSpec>,
    #[serde(default)]
    pub blockages: Vec<BlockageSpec>,
    /// Default false: DEF/user placement blockages primarily block std-cells around macros
    /// and must not break macro placement unless explicitly enabled.
    #[serde(default)]
    pub respect_blockages: bool,
    /// When true, `blockages` replaces `pack.canvas.blockages` instead of concatenating.
    #[serde(default)]
    pub override_canvas_blockages: bool,
    /// Default true (D7): forbid 90-degree (W/E/FW/FE) SRAM macro rotations to preserve poly/M1 track direction.
    #[serde(default = "default_true")]
    pub forbid_sram_rot90: bool,
    /// Default true (D13): preserve original orientation on movable Analog/Hard IPs.
    #[serde(default = "default_true")]
    pub forbid_analog_orient_change: bool,
}

impl FloorplanCanvasSpec {
    pub fn effective_core_bbox(&self) -> [f64; 4] {
        let c = self.core_bbox;
        if c[2] > c[0] + 1e-6 && c[3] > c[1] + 1e-6 {
            c
        } else {
            self.die_bbox
        }
    }

    pub fn effective_core_polygon(&self) -> Vec<[f64; 2]> {
        if self.core_polygon.len() >= 3 {
            self.core_polygon.clone()
        } else if self.die_polygon.len() >= 3 {
            self.die_polygon.clone()
        } else {
            let [x0, y0, x1, y1] = self.effective_core_bbox();
            vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BoundaryPinSpec {
    pub name: String,
    #[serde(default)]
    pub bus_name: String,
    pub x_um: f64,
    pub y_um: f64,
    #[serde(default)]
    pub layer: String,
    /// "INPUT" | "OUTPUT" | "INOUT"
    #[serde(default)]
    pub direction: String,
    /// "left" | "right" | "top" | "bottom"
    #[serde(default)]
    pub edge: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MacroInstanceSpec {
    pub inst_name: String,
    pub master: String,
    pub width_um: f64,
    pub height_um: f64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub hier_group: String,
    #[serde(default)]
    pub bist_group: Option<String>,
    /// Existing/fixed coordinates (discarded for free macros in Clean-Slate mode)
    #[serde(default)]
    pub llx: Option<f64>,
    #[serde(default)]
    pub lly: Option<f64>,
    #[serde(default = "default_orient_n")]
    pub orient: String,
    #[serde(default)]
    pub halo_um: [f64; 4],
    /// Optional local unrotated rectilinear polygon vertices [[u, v], ...] (e.g., 30~40-vertex Analog IP)
    #[serde(default)]
    pub polygon: Vec<[f64; 2]>,
    /// Preserved original placement hint for complex polygon macros in Clean-Slate mode
    #[serde(default)]
    pub orig_llx: Option<f64>,
    #[serde(default)]
    pub orig_lly: Option<f64>,
    #[serde(default)]
    pub locked: bool,
}

fn default_orient_n() -> String {
    "N".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SoftClusterSpec {
    pub id: String,
    pub hier_name: String,
    #[serde(default)]
    pub parent_hier: String,
    #[serde(default)]
    pub std_cell_count: u64,
    #[serde(default)]
    pub ff_count: u64,
    #[serde(default)]
    pub total_std_area_um2: f64,
    #[serde(default)]
    pub member_macros: Vec<String>,
    #[serde(default)]
    pub pin_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SummaryHyperedge {
    pub net_id: String,
    #[serde(default = "default_one")]
    pub weight: f64,
    #[serde(default)]
    pub timing_weight: f64,
    #[serde(default)]
    pub is_virtual_ff_hop: bool,
    #[serde(default)]
    pub ff_hops: u32,
    #[serde(default)]
    pub nodes: Vec<String>,
}

fn default_one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct VirtualLink {
    pub src: String,
    pub dst: String,
    pub info_flow_bits: f64,
    pub min_hops: u32,
    pub weight: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HypergraphSummarySpec {
    #[serde(default)]
    pub unplaced_std_cell_count: u64,
    #[serde(default)]
    pub dropped_existing_std_coords: bool,
    #[serde(default = "default_max_fanout")]
    pub max_fanout_excluded: usize,
    #[serde(default)]
    pub excluded_high_fanout_nets: u64,
    #[serde(default)]
    pub macros: Vec<MacroInstanceSpec>,
    #[serde(default)]
    pub soft_clusters: Vec<SoftClusterSpec>,
    #[serde(default)]
    pub hyperedges: Vec<SummaryHyperedge>,
    #[serde(default)]
    pub virtual_connections: Vec<VirtualLink>,
}

fn default_max_fanout() -> usize {
    DEFAULT_MAX_FANOUT
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ClockSummary {
    pub name: String,
    #[serde(default)]
    pub period_ns: f64,
    #[serde(default)]
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CriticalPathWeight {
    pub source: String,
    pub target: String,
    #[serde(default = "default_one")]
    pub weight: f64,
    #[serde(default)]
    pub slack_ns: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IoDelaySummary {
    pub port_pattern: String,
    pub direction: String,
    pub delay_ns: f64,
    #[serde(default)]
    pub clock_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TimingWeightSpec {
    #[serde(default)]
    pub clocks: Vec<ClockSummary>,
    #[serde(default)]
    pub critical_paths: Vec<CriticalPathWeight>,
    #[serde(default)]
    pub io_delays: Vec<IoDelaySummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PowerStrapSpec {
    pub layer: String,
    /// "H" or "V"
    pub direction: String,
    pub pitch_um: f64,
    #[serde(default)]
    pub offset_um: f64,
    #[serde(default)]
    pub width_um: f64,
    #[serde(default)]
    pub net_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PowerGridSpec {
    #[serde(default)]
    pub straps: Vec<PowerStrapSpec>,
    #[serde(default)]
    pub snap_pitch_x_um: Option<f64>,
    #[serde(default)]
    pub snap_pitch_y_um: Option<f64>,
    #[serde(default)]
    pub snap_offset_x_um: f64,
    #[serde(default)]
    pub snap_offset_y_um: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AutoPlacementInputPack {
    #[serde(default = "default_schema_v1")]
    pub schema_version: u32,
    #[serde(default)]
    pub design_name: String,
    #[serde(default)]
    pub tech_spec: TechSpec,
    #[serde(default)]
    pub macro_masters: BTreeMap<String, MacroMasterSpec>,
    #[serde(default)]
    pub canvas: FloorplanCanvasSpec,
    #[serde(default)]
    pub boundary_pins: Vec<BoundaryPinSpec>,
    #[serde(default)]
    pub pdn_spec: PowerGridSpec,
    #[serde(default)]
    pub hypergraph_summary: HypergraphSummarySpec,
    #[serde(default)]
    pub timing_weights: TimingWeightSpec,
}

fn default_schema_v1() -> u32 {
    1
}

// ---------------------------------------------------------------------------
// Request & Output Contract Structs (Sections 2, 4, 5, 6)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LockedMacroConstraint {
    pub inst_name: String,
    pub llx: f64,
    pub lly: f64,
    #[serde(default = "default_orient_n")]
    pub orient: String,
    #[serde(default)]
    pub halo_um: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FenceRegionConstraint {
    pub name: String,
    pub bbox: [f64; 4],
    #[serde(default)]
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GuidanceConstraint {
    /// "preplaced" | "boundary_affinity" | "abutted" | "mib" | "community" | "shape"
    pub kind: String,
    #[serde(default)]
    pub targets: Vec<String>,
    #[serde(default)]
    pub edge: Option<String>,
    #[serde(default)]
    pub point: Option<[f64; 2]>,
    #[serde(default)]
    pub aspect_range: Option<[f64; 2]>,
    #[serde(default = "default_one")]
    pub weight: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlacementRequest {
    /// "top_partition" | "macro_place" | "clean_slate_re_floorplan"
    #[serde(default = "default_mode_macro")]
    pub mode: String,
    #[serde(default = "default_true")]
    pub ignore_existing_cells: bool,
    #[serde(default)]
    pub locked_macros: Vec<LockedMacroConstraint>,
    #[serde(default)]
    pub blockages: Vec<BlockageSpec>,
    /// Default false: DEF/user placement blockages primarily block std-cells around macros
    /// and must not break macro placement unless explicitly enabled.
    #[serde(default)]
    pub respect_blockages: bool,
    /// When true, `blockages` replaces `pack.canvas.blockages` instead of concatenating.
    #[serde(default)]
    pub override_canvas_blockages: bool,
    /// Default true (D7): forbid 90-degree (W/E/FW/FE) SRAM macro rotations to preserve poly/M1 track direction.
    #[serde(default = "default_true")]
    pub forbid_sram_rot90: bool,
    /// Default true (D13): preserve original orientation on movable Analog/Hard IPs.
    #[serde(default = "default_true")]
    pub forbid_analog_orient_change: bool,
    #[serde(default = "default_util")]
    pub target_util: f64,
    #[serde(default = "default_dead_space")]
    pub target_dead_space: f64,
    #[serde(default = "default_halo")]
    pub halo_um: f64,
    #[serde(default = "default_channel")]
    pub channel_um: f64,
    #[serde(default)]
    pub boundary_clearance_um: Option<f64>,
    #[serde(default)]
    pub fence_regions: Vec<FenceRegionConstraint>,
    #[serde(default)]
    pub guidance_constraints: Vec<GuidanceConstraint>,
    #[serde(default = "default_candidate_count")]
    pub candidate_count: usize,
    #[serde(default = "default_true")]
    pub pdn_snap: bool,
    #[serde(default = "default_init_strategy")]
    pub init_strategy: String,
    #[serde(default = "default_sa_iters")]
    pub sa_iters: usize,
    #[serde(default = "default_max_temp")]
    pub max_temperature: f64,
    #[serde(default = "default_min_temp")]
    pub min_temperature: f64,
    #[serde(default = "default_num_hop_thr")]
    pub num_hop_thr: u32,
    #[serde(default = "default_num_levels")]
    pub num_levels: u32,
    #[serde(default = "default_level_ratio")]
    pub level_ratio: f64,
    #[serde(default = "default_w_wl")]
    pub w_wirelength: f64,
    #[serde(default = "default_w_den")]
    pub w_density: f64,
    #[serde(default = "default_w_cong")]
    pub w_congestion: f64,
    #[serde(default = "default_seed")]
    pub seed: u64,
    /// Top partitioning target sub-block count (0 = auto from hierarchy/clusters)
    #[serde(default)]
    pub target_subblock_count: usize,
    #[serde(default = "default_wisp_alpha")]
    pub wisp_alpha: f64,
    #[serde(default = "default_wisp_beta")]
    pub wisp_beta: f64,
}

fn default_mode_macro() -> String {
    "macro_place".to_string()
}
fn default_true() -> bool {
    true
}
fn default_util() -> f64 {
    0.65
}
fn default_dead_space() -> f64 {
    0.15
}
fn default_halo() -> f64 {
    3.0
}
fn default_channel() -> f64 {
    20.0
}
fn default_candidate_count() -> usize {
    3
}
fn default_init_strategy() -> String {
    "spiral".to_string()
}
fn default_sa_iters() -> usize {
    4000
}
fn default_max_temp() -> f64 {
    5e-5
}
fn default_min_temp() -> f64 {
    1e-7
}
fn default_num_hop_thr() -> u32 {
    DEFAULT_NUM_HOP_THR
}
fn default_num_levels() -> u32 {
    2
}
fn default_level_ratio() -> f64 {
    10.0
}
fn default_w_wl() -> f64 {
    1.0
}
fn default_w_den() -> f64 {
    0.5
}
fn default_w_cong() -> f64 {
    0.5
}
fn default_seed() -> u64 {
    42
}
fn default_wisp_alpha() -> f64 {
    0.05
}
fn default_wisp_beta() -> f64 {
    0.95
}

impl Default for PlacementRequest {
    fn default() -> Self {
        Self {
            mode: default_mode_macro(),
            ignore_existing_cells: true,
            locked_macros: Vec::new(),
            blockages: Vec::new(),
            respect_blockages: false,
            override_canvas_blockages: false,
            forbid_sram_rot90: true,
            forbid_analog_orient_change: true,
            target_util: default_util(),
            target_dead_space: default_dead_space(),
            halo_um: default_halo(),
            channel_um: default_channel(),
            boundary_clearance_um: None,
            fence_regions: Vec::new(),
            guidance_constraints: Vec::new(),
            candidate_count: default_candidate_count(),
            pdn_snap: true,
            init_strategy: default_init_strategy(),
            sa_iters: default_sa_iters(),
            max_temperature: default_max_temp(),
            min_temperature: default_min_temp(),
            num_hop_thr: default_num_hop_thr(),
            num_levels: default_num_levels(),
            level_ratio: default_level_ratio(),
            w_wirelength: default_w_wl(),
            w_density: default_w_den(),
            w_congestion: default_w_cong(),
            seed: default_seed(),
            target_subblock_count: 0,
            wisp_alpha: default_wisp_alpha(),
            wisp_beta: default_wisp_beta(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MacroPlacementOut {
    pub inst_name: String,
    pub x: f64,
    pub y: f64,
    pub width_um: f64,
    pub height_um: f64,
    /// UI/DEF orientation: N, S, E, W, FN, FS, FE, FW
    pub orient: String,
    /// OpenROAD/ICC2 orientation: R0, R180, R270, R90, MY, MX, MY90, MX90
    pub openroad_orient: String,
    pub halo_um: [f64; 4],
    pub locked: bool,
    #[serde(default)]
    pub pdn_snapped: bool,
    #[serde(default)]
    pub cluster_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SubBlockBoundaryPinOut {
    pub bus_name: String,
    pub peer_block: String,
    pub edge: String,
    pub x_um: f64,
    pub y_um: f64,
    pub bit_width: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SubBlockPolygonOut {
    pub block_id: String,
    pub name: String,
    /// World rectilinear polygon vertices [[x, y], ...] (4 vertices = rect, 6 vertices = L-shape, etc.)
    pub polygon: Vec<[f64; 2]>,
    pub bbox: [f64; 4],
    pub area_um2: f64,
    pub std_area_um2: f64,
    pub macro_area_um2: f64,
    pub recycled_area_um2: f64,
    pub utilization_pct: f64,
    pub is_rectilinear_l: bool,
    pub member_clusters: Vec<String>,
    pub member_macros: Vec<String>,
    pub boundary_pins: Vec<SubBlockBoundaryPinOut>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DrcViolationItem {
    pub rule: String,
    pub severity: String,
    pub message: String,
    pub targets: Vec<String>,
    #[serde(default)]
    pub bbox: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LegalityCheck {
    pub passed: bool,
    pub containment_ok: bool,
    pub non_overlap_ok: bool,
    pub out_of_bounds: Vec<String>,
    pub overlaps: Vec<String>,
    pub blockage_collisions: Vec<String>,
    pub channel_violations: usize,
    pub io_keepout_violations: usize,
    pub pdn_snap_misaligned: usize,
    pub violations: Vec<DrcViolationItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HumanLikenessScores {
    pub notch_score: f64,
    pub whitespace_score: f64,
    pub pocket_score: f64,
    pub alignment_score: f64,
    pub composite_score: f64,
    pub notch_count: usize,
    pub pocket_area_ratio: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProxyMetrics {
    pub hpwl_um: f64,
    pub weighted_hpwl_um: f64,
    pub macro_area_um2: f64,
    pub core_area_um2: f64,
    pub core_open_pct: f64,
    pub density_variance: f64,
    pub manhattan_bus_wl_um: f64,
    pub recycled_area_pct: f64,
    pub pin_facing_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlacementCandidate {
    pub candidate_id: String,
    pub profile: String,
    pub label: String,
    pub macro_placements: Vec<MacroPlacementOut>,
    #[serde(default)]
    pub sub_block_polygons: Vec<SubBlockPolygonOut>,
    pub legality_check: LegalityCheck,
    pub human_likeness_scores: HumanLikenessScores,
    pub proxy_metrics: ProxyMetrics,
    pub rationale_summary: String,
    #[serde(default)]
    pub flyline_image_ref: Option<String>,
    #[serde(default)]
    pub solver_stats: BTreeMap<String, f64>,
}

// ---------------------------------------------------------------------------
// Exact 8-Orientation Geometry (parity with common/floorplan/models.py)
// ---------------------------------------------------------------------------

pub const ALL_DEF_ORIENTS: [&str; 8] = ["N", "W", "S", "E", "FN", "FS", "FW", "FE"];

pub fn def_to_openroad_orient(orient: &str) -> &'static str {
    match normalize_def_orient(orient) {
        "N" => "R0",
        "W" => "R90",
        "S" => "R180",
        "E" => "R270",
        "FN" => "MY",
        "FS" => "MX",
        "FW" => "MX90",
        "FE" => "MY90",
        _ => "R0",
    }
}

// ---------------------------------------------------------------------------
// Deterministic RNG & Geometry Primitives
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct SplitMix64(u64);

impl SplitMix64 {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_add(0x9E37_79B9_7F4A_7C15))
    }
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / (1u64 << 53) as f64)
    }
    #[inline]
    pub fn gen_range(&mut self, upper: usize) -> usize {
        if upper <= 1 {
            0
        } else {
            (self.next_u64() as usize) % upper
        }
    }
}

#[inline]
pub fn snap_to_step(v: f64, origin: f64, step: f64) -> f64 {
    if step <= 1e-9 || !step.is_finite() {
        return round4(v);
    }
    let k = ((v - origin) / step).round();
    round4(origin + k * step)
}

pub fn polygon_area(poly: &[[f64; 2]]) -> f64 {
    if poly.len() < 3 {
        return 0.0;
    }
    let mut acc = 0.0;
    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        acc += a[0] * b[1] - b[0] * a[1];
    }
    0.5 * acc.abs()
}

/// Checks if axis-aligned rectangle `[x0, y0, x1, y1]` lies completely inside `poly`.
/// Handles concave rectilinear polygons by testing corners, edge midpoints, center,
/// and checking that no polygon vertex falls strictly inside the rectangle and no polygon edge cuts through its interior.
pub fn rect_inside_polygon(rect: [f64; 4], poly: &[[f64; 2]], eps: f64) -> bool {
    let [x0, y0, x1, y1] = rect;
    if x1 < x0 - eps || y1 < y0 - eps {
        return false;
    }
    if poly.len() == 4 {
        // Fast path for axis-aligned bounding rectangle
        let mut bx0 = f64::INFINITY;
        let mut by0 = f64::INFINITY;
        let mut bx1 = f64::NEG_INFINITY;
        let mut by1 = f64::NEG_INFINITY;
        for &[px, py] in poly {
            bx0 = bx0.min(px);
            by0 = by0.min(py);
            bx1 = bx1.max(px);
            by1 = by1.max(py);
        }
        let poly_is_rect = ((bx1 - bx0) * (by1 - by0) - polygon_area(poly)).abs() <= 1e-2;
        if poly_is_rect {
            return x0 >= bx0 - eps && y0 >= by0 - eps && x1 <= bx1 + eps && y1 <= by1 + eps;
        }
    }
    let mx = 0.5 * (x0 + x1);
    let my = 0.5 * (y0 + y1);
    let samples = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
        [mx, y0],
        [mx, y1],
        [x0, my],
        [x1, my],
        [mx, my],
    ];
    for [sx, sy] in samples {
        if !point_in_polygon(sx, sy, poly, eps) {
            return false;
        }
    }
    // Check no polygon vertex lies strictly inside the rectangle
    for &[vx, vy] in poly {
        if vx > x0 + eps && vx < x1 - eps && vy > y0 + eps && vy < y1 - eps {
            return false;
        }
    }
    // Check no rectilinear polygon edge crosses cleanly through the rectangle interior
    let n = poly.len();
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        if (a[0] - b[0]).abs() <= eps {
            let ex = 0.5 * (a[0] + b[0]);
            let ey0 = a[1].min(b[1]);
            let ey1 = a[1].max(b[1]);
            if ex > x0 + eps && ex < x1 - eps && ey0 < y1 - eps && ey1 > y0 + eps {
                return false;
            }
        } else if (a[1] - b[1]).abs() <= eps {
            let ey = 0.5 * (a[1] + b[1]);
            let ex0 = a[0].min(b[0]);
            let ex1 = a[0].max(b[0]);
            if ey > y0 + eps && ey < y1 - eps && ex0 < x1 - eps && ex1 > x0 + eps {
                return false;
            }
        }
    }
    true
}

#[inline]
pub fn rects_overlap(a: [f64; 4], b: [f64; 4], eps: f64) -> bool {
    a[0] < b[2] - eps && a[2] > b[0] + eps && a[1] < b[3] - eps && a[3] > b[1] + eps
}

#[inline]
pub fn rects_list_overlap(a: &[[f64; 4]], b: &[[f64; 4]], eps: f64) -> bool {
    for &ra in a {
        for &rb in b {
            if rects_overlap(ra, rb, eps) {
                return true;
            }
        }
    }
    false
}

/// Exact horizontal-slab rectilinear decomposition of a polygon into disjoint axis-aligned rectangles.
/// Handles 30~40-vertex Analog IP polygons cleanly without collapsing concave cavities to a bounding box.
pub fn decompose_rectilinear_polygon(poly: &[[f64; 2]]) -> Vec<[f64; 4]> {
    let n = poly.len();
    if n < 4 {
        return Vec::new();
    }
    // Check rectilinear (all edges axis-aligned)
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        if (a[0] - b[0]).abs() > 0.05 && (a[1] - b[1]).abs() > 0.05 {
            return Vec::new();
        }
    }
    let mut ys: Vec<f64> = poly.iter().map(|p| round4(p[1])).collect();
    ys.sort_by(|a, b| a.total_cmp(b));
    ys.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
    if ys.len() < 2 {
        return Vec::new();
    }
    let mut out: Vec<[f64; 4]> = Vec::new();
    let mut prev_runs: Vec<(f64, f64, usize)> = Vec::new();
    for w in ys.windows(2) {
        let (y0, y1) = (w[0], w[1]);
        if y1 - y0 <= 1e-3 {
            continue;
        }
        let ym = 0.5 * (y0 + y1);
        let mut hits: Vec<f64> = Vec::new();
        for i in 0..n {
            let a = poly[i];
            let b = poly[(i + 1) % n];
            if (a[1] <= ym && ym < b[1]) || (b[1] <= ym && ym < a[1]) {
                let x = a[0] + ((ym - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
                hits.push(round4(x));
            }
        }
        hits.sort_by(|a, b| a.total_cmp(b));
        let mut next_runs: Vec<(f64, f64, usize)> = Vec::new();
        for pair in hits.chunks_exact(2) {
            let (x0, x1) = (pair[0], pair[1]);
            if x1 - x0 <= 1e-3 {
                continue;
            }
            if let Some(&(_, _, ridx)) = prev_runs
                .iter()
                .find(|&&(px0, px1, idx)| (px0 - x0).abs() <= 1e-2 && (px1 - x1).abs() <= 1e-2 && (out[idx][3] - y0).abs() <= 1e-2)
            {
                out[ridx][3] = y1;
                next_runs.push((x0, x1, ridx));
            } else {
                let ridx = out.len();
                out.push([x0, y0, x1, y1]);
                next_runs.push((x0, x1, ridx));
            }
        }
        prev_runs = next_runs;
    }
    out
}

/// Returns oriented body sub-rectangles relative to `(llx=0, lly=0)` for a macro.
pub fn macro_body_rects_local(
    local_poly: &[[f64; 2]],
    mw: f64,
    mh: f64,
    orient: &str,
) -> Vec<[f64; 4]> {
    if local_poly.len() >= 3 {
        let world: Vec<[f64; 2]> = local_poly
            .iter()
            .map(|&[u, v]| {
                let (wx, wy) = transform_local_point(u, v, mw, mh, orient, 0.0, 0.0);
                [round4(wx), round4(wy)]
            })
            .collect();
        let rects = decompose_rectilinear_polygon(&world);
        if !rects.is_empty() {
            return rects;
        }
    }
    let (ow, oh) = oriented_size(mw, mh, orient);
    vec![[0.0, 0.0, round4(ow), round4(oh)]]
}

#[inline]
pub fn shift_rects(local_rects: &[[f64; 4]], dx: f64, dy: f64) -> Vec<[f64; 4]> {
    local_rects
        .iter()
        .map(|&r| [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy])
        .collect()
}

#[inline]
pub fn expand_rects_halo(body_rects: &[[f64; 4]], halo: [f64; 4]) -> Vec<[f64; 4]> {
    body_rects
        .iter()
        .map(|&r| [r[0] - halo[0], r[1] - halo[1], r[2] + halo[2], r[3] + halo[3]])
        .collect()
}

#[inline]
pub fn rects_inside_polygon(rects: &[[f64; 4]], poly: &[[f64; 2]], eps: f64) -> bool {
    rects.iter().all(|&r| rect_inside_polygon(r, poly, eps))
}

/// Returns active hard blockages for macro placement & legality checks.
/// When `req.respect_blockages` is false (the default), placement blockages are ignored
/// because DEF hard/soft blockages are primarily std-cell keepouts around prior macro positions.
pub fn effective_hard_blockages(
    pack: &AutoPlacementInputPack,
    req: &PlacementRequest,
) -> Vec<(String, [f64; 4])> {
    if !req.respect_blockages {
        return Vec::new();
    }
    if req.override_canvas_blockages {
        req.blockages
            .iter()
            .filter(|b| b.kind.eq_ignore_ascii_case("hard"))
            .map(|b| (b.name.clone(), b.bbox))
            .collect()
    } else {
        pack.canvas
            .blockages
            .iter()
            .chain(req.blockages.iter())
            .filter(|b| b.kind.eq_ignore_ascii_case("hard"))
            .map(|b| (b.name.clone(), b.bbox))
            .collect()
    }
}

#[inline]
pub fn rect_gap_distance(a: [f64; 4], b: [f64; 4]) -> (f64, f64) {
    let dx = if a[2] < b[0] {
        b[0] - a[2]
    } else if b[2] < a[0] {
        a[0] - b[2]
    } else {
        0.0
    };
    let dy = if a[3] < b[1] {
        b[1] - a[3]
    } else if b[3] < a[1] {
        a[1] - b[3]
    } else {
        0.0
    };
    (dx, dy)
}

// ---------------------------------------------------------------------------
// Static Text PDN Spec Parser (NEVER executes Tcl/SDC)
// ---------------------------------------------------------------------------

fn infer_layer_direction(layer: &str, explicit: Option<&str>) -> String {
    if let Some(d) = explicit {
        let up = d.trim().to_ascii_uppercase();
        if up.starts_with('H') {
            return "H".to_string();
        }
        if up.starts_with('V') {
            return "V".to_string();
        }
    }
    let digits: String = layer.chars().filter(|c| c.is_ascii_digit()).collect();
    if let Ok(num) = digits.parse::<u32>() {
        return if num % 2 == 0 { "V" } else { "H" }.to_string();
    }
    "V".to_string()
}

fn extract_flag_value<'a>(tokens: &'a [&'a str], flag: &str) -> Option<&'a str> {
    for i in 0..tokens.len().saturating_sub(1) {
        if tokens[i].eq_ignore_ascii_case(flag) {
            return Some(tokens[i + 1].trim_matches(|c| matches!(c, '{' | '}' | '"' | '\'' | ';' | ',')));
        }
    }
    None
}

fn finalize_pdn_snap(mut spec: PowerGridSpec) -> PowerGridSpec {
    let mut best_v: Option<&PowerStrapSpec> = None;
    let mut best_h: Option<&PowerStrapSpec> = None;
    for s in &spec.straps {
        if s.pitch_um <= 1e-6 {
            continue;
        }
        if s.direction.eq_ignore_ascii_case("V") {
            if best_v.map_or(true, |b| s.pitch_um >= b.pitch_um) {
                best_v = Some(s);
            }
        } else if best_h.map_or(true, |b| s.pitch_um >= b.pitch_um) {
            best_h = Some(s);
        }
    }
    if spec.snap_pitch_x_um.is_none() {
        if let Some(v) = best_v {
            spec.snap_pitch_x_um = Some(round4(v.pitch_um));
            spec.snap_offset_x_um = round4(v.offset_um);
        }
    }
    if spec.snap_pitch_y_um.is_none() {
        if let Some(h) = best_h {
            spec.snap_pitch_y_um = Some(round4(h.pitch_um));
            spec.snap_offset_y_um = round4(h.offset_um);
        }
    }
    spec
}

pub fn parse_pdn_spec_inner(text: &str) -> PowerGridSpec {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return PowerGridSpec::default();
    }
    if trimmed.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<PowerGridSpec>(trimmed) {
            return finalize_pdn_snap(parsed);
        }
    }

    let mut straps: Vec<PowerStrapSpec> = Vec::new();
    // Join backslash line continuations safely (pure text, no eval)
    let mut logical_lines: Vec<String> = Vec::new();
    let mut buf = String::new();
    for raw in trimmed.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if let Some(stripped) = line.strip_suffix('\\') {
            buf.push_str(stripped);
            buf.push(' ');
        } else {
            buf.push_str(line);
            logical_lines.push(std::mem::take(&mut buf));
        }
    }
    if !buf.is_empty() {
        logical_lines.push(buf);
    }

    // Track DEF SPECIALNETS stripe positions to infer pitch/offset if DEF text is passed
    let mut def_stripe_coords: BTreeMap<(String, String), Vec<f64>> = BTreeMap::new();
    let mut dbu_per_micron: f64 = 1000.0;

    for line in &logical_lines {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }
        let cmd = tokens[0].to_ascii_lowercase();
        if cmd == "units" && tokens.len() >= 4 && tokens[2].eq_ignore_ascii_case("microns") {
            if let Ok(v) = tokens[3].trim_end_matches(';').parse::<f64>() {
                if v > 0.0 {
                    dbu_per_micron = v;
                }
            }
            continue;
        }
        if cmd == "add_pdn_stripe" || cmd == "addstripe" || cmd == "add_stripe" {
            let layer = extract_flag_value(&tokens, "-layer")
                .or_else(|| extract_flag_value(&tokens, "-layers"))
                .unwrap_or("M4")
                .to_string();
            let pitch = extract_flag_value(&tokens, "-pitch")
                .or_else(|| extract_flag_value(&tokens, "-set_to_set_distance"))
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(0.0);
            let offset = extract_flag_value(&tokens, "-offset")
                .or_else(|| extract_flag_value(&tokens, "-start_offset"))
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(0.0);
            let width = extract_flag_value(&tokens, "-width")
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(0.0);
            let dir = infer_layer_direction(&layer, extract_flag_value(&tokens, "-direction"));
            if pitch > 0.0 {
                straps.push(PowerStrapSpec {
                    layer,
                    direction: dir,
                    pitch_um: round4(pitch),
                    offset_um: round4(offset),
                    width_um: round4(width),
                    net_names: vec!["VDD".to_string(), "VSS".to_string()],
                });
            }
            continue;
        }
        // ICC2 create_pg_mesh_pattern inline blocks: {vertical_layer: M6} {width: 1.2} {pitch: 24.0} {offset: 3.0}
        if line.contains("create_pg_mesh_pattern") || line.contains("_layer:") {
            let cleaned = line.replace(['{', '}', '[', ']', ';'], " ");
            let parts: Vec<&str> = cleaned.split_whitespace().collect();
            let mut cur_layer: Option<(String, String)> = None;
            let mut cur_pitch = 0.0;
            let mut cur_offset = 0.0;
            let mut cur_width = 0.0;
            let flush = |layer_opt: &mut Option<(String, String)>,
                         p: &mut f64,
                         o: &mut f64,
                         w: &mut f64,
                         out: &mut Vec<PowerStrapSpec>| {
                if let Some((l, d)) = layer_opt.take() {
                    if *p > 0.0 {
                        out.push(PowerStrapSpec {
                            layer: l,
                            direction: d,
                            pitch_um: round4(*p),
                            offset_um: round4(*o),
                            width_um: round4(*w),
                            net_names: vec!["VDD".to_string(), "VSS".to_string()],
                        });
                    }
                }
                *p = 0.0;
                *o = 0.0;
                *w = 0.0;
            };
            let mut i = 0;
            while i + 1 < parts.len() {
                let k = parts[i].to_ascii_lowercase();
                let v = parts[i + 1];
                if k == "vertical_layer:" {
                    flush(&mut cur_layer, &mut cur_pitch, &mut cur_offset, &mut cur_width, &mut straps);
                    cur_layer = Some((v.to_string(), "V".to_string()));
                    i += 2;
                } else if k == "horizontal_layer:" {
                    flush(&mut cur_layer, &mut cur_pitch, &mut cur_offset, &mut cur_width, &mut straps);
                    cur_layer = Some((v.to_string(), "H".to_string()));
                    i += 2;
                } else if k == "pitch:" {
                    cur_pitch = v.parse::<f64>().unwrap_or(0.0);
                    i += 2;
                } else if k == "offset:" {
                    cur_offset = v.parse::<f64>().unwrap_or(0.0);
                    i += 2;
                } else if k == "width:" {
                    cur_width = v.parse::<f64>().unwrap_or(0.0);
                    i += 2;
                } else {
                    i += 1;
                }
            }
            flush(&mut cur_layer, &mut cur_pitch, &mut cur_offset, &mut cur_width, &mut straps);
            continue;
        }
        // DEF SPECIALNETS stripe lines: "NEW M6 1200 + SHAPE STRIPE ( 3000 0 ) ( * 100000 )"
        if (tokens.contains(&"STRIPE") || tokens.contains(&"FOLLOWPIN")) && tokens.len() >= 8 {
            if let Some(pos) = tokens.iter().position(|&t| t == "NEW" || t == "ROUTED") {
                if pos + 2 < tokens.len() {
                    let layer = tokens[pos + 1].to_string();
                    let parens: Vec<&str> = line.split('(').skip(1).collect();
                    if parens.len() >= 2 {
                        let p0: Vec<&str> = parens[0].split(')').next().unwrap_or("").split_whitespace().collect();
                        let p1: Vec<&str> = parens[1].split(')').next().unwrap_or("").split_whitespace().collect();
                        if p0.len() >= 2 && p1.len() >= 2 {
                            if let (Ok(x0), Ok(y0)) = (p0[0].parse::<f64>(), p0[1].parse::<f64>()) {
                                let x1 = if p1[0] == "*" { x0 } else { p1[0].parse::<f64>().unwrap_or(x0) };
                                let y1 = if p1[1] == "*" { y0 } else { p1[1].parse::<f64>().unwrap_or(y0) };
                                if (x1 - x0).abs() < 1e-3 && (y1 - y0).abs() > 1.0 {
                                    def_stripe_coords
                                        .entry((layer, "V".to_string()))
                                        .or_default()
                                        .push(x0 / dbu_per_micron);
                                } else if (y1 - y0).abs() < 1e-3 && (x1 - x0).abs() > 1.0 {
                                    def_stripe_coords
                                        .entry((layer, "H".to_string()))
                                        .or_default()
                                        .push(y0 / dbu_per_micron);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    for ((layer, dir), mut coords) in def_stripe_coords {
        coords.sort_by(|a, b| a.total_cmp(b));
        coords.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
        if coords.len() >= 2 {
            let mut diffs: Vec<f64> = coords.windows(2).map(|w| round4(w[1] - w[0])).filter(|&d| d > 0.1).collect();
            diffs.sort_by(|a, b| a.total_cmp(b));
            if !diffs.is_empty() {
                let median_pitch = diffs[diffs.len() / 2];
                let offset = round4(coords[0].rem_euclid(median_pitch));
                straps.push(PowerStrapSpec {
                    layer,
                    direction: dir,
                    pitch_um: median_pitch,
                    offset_um: offset,
                    width_um: 0.0,
                    net_names: vec!["VDD".to_string(), "VSS".to_string()],
                });
            }
        }
    }

    finalize_pdn_snap(PowerGridSpec {
        straps,
        ..Default::default()
    })
}

/// Pure-text PDN spec parser exposed to Python (OpenROAD/Innovus/ICC2/DEF/JSON; never executes Tcl).
#[pyfunction]
#[pyo3(signature = (text))]
pub fn parse_pdn_spec_rs(text: &str) -> PyResult<String> {
    let spec = parse_pdn_spec_inner(text);
    serde_json::to_string(&spec).map_err(|e| PyValueError::new_err(e.to_string()))
}

// ---------------------------------------------------------------------------
// 8GB-RAM `Unplace` + Soft-Cluster Compaction + F/F-Hop Virtual Connections
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Default)]
struct RawStdCellGroupInput {
    hier_name: String,
    #[serde(default)]
    parent_hier: String,
    #[serde(default)]
    std_cell_count: u64,
    #[serde(default)]
    ff_count: u64,
    #[serde(default)]
    total_std_area_um2: f64,
    #[serde(default)]
    pin_count: u32,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct BuildInputPayload {
    #[serde(default)]
    design_name: String,
    #[serde(default)]
    tech_spec: TechSpec,
    #[serde(default)]
    macro_masters: BTreeMap<String, MacroMasterSpec>,
    #[serde(default)]
    canvas: FloorplanCanvasSpec,
    #[serde(default)]
    boundary_pins: Vec<BoundaryPinSpec>,
    #[serde(default)]
    pdn_spec: PowerGridSpec,
    #[serde(default)]
    timing_weights: TimingWeightSpec,
    #[serde(default)]
    macros: Vec<MacroInstanceSpec>,
    #[serde(default)]
    std_cell_groups: Vec<RawStdCellGroupInput>,
    #[serde(default)]
    existing_hyperedges: Vec<SummaryHyperedge>,
    #[serde(default)]
    locked_macro_names: Vec<String>,
    #[serde(default = "default_true")]
    ignore_existing_cells: bool,
    #[serde(default = "default_max_fanout")]
    max_fanout: usize,
    #[serde(default = "default_num_hop_thr")]
    num_hop_thr: u32,
    #[serde(default = "default_hier_depth")]
    hier_depth: usize,
}

fn default_hier_depth() -> usize {
    2
}

fn hier_prefix(inst_name: &str, depth: usize) -> String {
    let trimmed = inst_name.trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 1 {
        return "(top)".to_string();
    }
    let take = depth.max(1).min(parts.len() - 1);
    parts[..take].join("/")
}

fn parent_hier_of(hier: &str) -> String {
    match hier.rsplit_once('/') {
        Some((p, _)) if !p.is_empty() => p.to_string(),
        _ => "(top)".to_string(),
    }
}

/// Builds a compact `AutoPlacementInputPack` JSON using `Unplace` (dropping all non-fixed std-cell coordinates)
/// and Soft-Cluster compaction, optionally extracting F/F-hop virtual connections directly from `RsNetlistGraph`.
#[pyfunction]
#[pyo3(signature = (payload_json, graph=None))]
pub fn build_auto_placement_input_rs<'py>(
    py: Python<'py>,
    payload_json: &str,
    graph: Option<&Bound<'py, RsNetlistGraph>>,
) -> PyResult<String> {
    let raw: BuildInputPayload =
        serde_json::from_str(payload_json).map_err(|e| PyValueError::new_err(format!("Invalid build payload: {e}")))?;

    let locked_set: FxHashSet<String> = raw
        .locked_macro_names
        .iter()
        .cloned()
        .chain(raw.macros.iter().filter(|m| m.locked).map(|m| m.inst_name.clone()))
        .collect();

    // 1) Unplace non-locked macros in Clean-Slate mode while preserving locked coordinates & halos
    let mut macros: Vec<MacroInstanceSpec> = raw
        .macros
        .into_iter()
        .map(|mut m| {
            let is_locked = m.locked || locked_set.contains(&m.inst_name);
            m.locked = is_locked;
            if m.hier_group.is_empty() {
                m.hier_group = hier_prefix(&m.inst_name, raw.hier_depth);
            }
            if m.polygon.len() >= 3 && m.orig_llx.is_none() && m.orig_lly.is_none() {
                m.orig_llx = m.llx;
                m.orig_lly = m.lly;
            }
            if raw.ignore_existing_cells && !is_locked {
                m.llx = None;
                m.lly = None;
            }
            m
        })
        .collect();
    macros.sort_by(|a, b| a.inst_name.cmp(&b.inst_name));

    // 2) Soft-cluster aggregation (std cell coords are NEVER retained in memory)
    let mut cluster_map: BTreeMap<String, SoftClusterSpec> = BTreeMap::new();
    let mut total_unplaced_std: u64 = 0;

    for g in &raw.std_cell_groups {
        let key = if g.hier_name.trim().is_empty() {
            "(top)".to_string()
        } else {
            g.hier_name.trim().to_string()
        };
        let entry = cluster_map.entry(key.clone()).or_insert_with(|| SoftClusterSpec {
            id: format!("sc:{key}"),
            hier_name: key.clone(),
            parent_hier: if g.parent_hier.is_empty() {
                parent_hier_of(&key)
            } else {
                g.parent_hier.clone()
            },
            ..Default::default()
        });
        entry.std_cell_count += g.std_cell_count;
        entry.ff_count += g.ff_count;
        entry.total_std_area_um2 += g.total_std_area_um2.max(0.0);
        entry.pin_count = entry.pin_count.saturating_add(g.pin_count);
        total_unplaced_std += g.std_cell_count;
    }

    // Attach macros to matching hierarchy soft clusters (creating macro-bearing cluster if absent)
    for m in &macros {
        let key = if m.hier_group.is_empty() {
            "(top)".to_string()
        } else {
            m.hier_group.clone()
        };
        let entry = cluster_map.entry(key.clone()).or_insert_with(|| SoftClusterSpec {
            id: format!("sc:{key}"),
            hier_name: key.clone(),
            parent_hier: parent_hier_of(&key),
            ..Default::default()
        });
        entry.member_macros.push(m.inst_name.clone());
    }

    let mut excluded_high_fanout_nets: u64 = 0;
    let mut hyperedges: Vec<SummaryHyperedge> = raw.existing_hyperedges;
    let mut virtual_connections: Vec<VirtualLink> = Vec::new();

    // 3) If RsNetlistGraph is provided, compact std cells & extract F/F-hop virtual connections without reading std coords
    if let Some(graph_bound) = graph {
        let guard = graph_bound.borrow();
        let g: &RsNetlistGraph = &guard;
        let max_fanout = raw.max_fanout.max(8);
        let num_hop_thr = raw.num_hop_thr.min(6);
        let hier_depth = raw.hier_depth.max(1);
        let site_area = (raw.tech_spec.site_width_um * raw.tech_spec.site_height_um).max(0.2);

        let (g_clusters, g_unplaced, g_excl_nets, g_edges, g_vlinks) = py.allow_threads(|| {
            let mut macro_ids: Vec<u32> = Vec::new();
            let mut macro_id_set: FxHashSet<u32> = FxHashSet::default();
            for m in &macros {
                if let Some(id) = g
                    .find_inst_id_inner(&m.inst_name)
                    .or_else(|| g.find_inst_id_inner(m.inst_name.trim_start_matches('/')))
                {
                    let uid = id as u32;
                    if macro_id_set.insert(uid) {
                        macro_ids.push(uid);
                    }
                }
            }

            // Stream through all instances to accumulate soft clusters WITHOUT storing any (x, y) coords
            let mut local_clusters: BTreeMap<String, (u64, u64, f64, u32)> = BTreeMap::new();
            let mut unplaced_cnt: u64 = 0;
            let inst_count = g.inst_count();
            let kinds = g.inst_logic_kinds();
            let pin_offs = g.inst_pin_offsets();
            for i in 0..inst_count {
                let uid = i as u32;
                if macro_id_set.contains(&uid) || kinds[i] == 15 {
                    continue;
                }
                let name = g.inst_name_str(i);
                let h = hier_prefix(name, hier_depth);
                let is_seq = matches!(kinds[i], 1 | 2);
                let p_cnt = (pin_offs[i + 1] - pin_offs[i]) as u32;
                // Estimate std cell area from pin complexity * site area when raw area table absent
                let est_area = ((p_cnt.max(2) as f64) * 1.25) * site_area;
                let e = local_clusters.entry(h).or_insert((0, 0, 0.0, 0));
                e.0 += 1;
                if is_seq {
                    e.1 += 1;
                }
                e.2 += est_area;
                e.3 = e.3.saturating_add(p_cnt);
                unplaced_cnt += 1;
            }

            // Compact net hyperedges between macros, soft clusters, and boundary ports (excluding fanout > max_fanout)
            let net_count = g.net_count();
            let drv_offs = g.net_drv_offsets();
            let drv_nodes = g.net_drv_node();
            let ld_offs = g.net_ld_offsets();
            let ld_nodes = g.net_ld_node();
            let net_clks = g.net_is_clock();
            let net_consts = g.net_const_vals();

            let mut excl_nets: u64 = 0;
            let mut merged_edges: BTreeMap<Vec<String>, f64> = BTreeMap::new();

            let node_label = |tag: u32| -> String {
                let id = (tag & ID_MASK) as usize;
                if tag & PORT_TAG != 0 {
                    format!("port:{}", pin_base(&g.port_names[id]))
                } else if macro_id_set.contains(&tag) || kinds[id] == 15 {
                    format!("macro:{}", g.inst_name_str(id))
                } else {
                    format!("sc:{}", hier_prefix(g.inst_name_str(id), hier_depth))
                }
            };

            for n in 0..net_count {
                let ds = drv_offs[n] as usize;
                let de = drv_offs[n + 1] as usize;
                let ls = ld_offs[n] as usize;
                let le = ld_offs[n + 1] as usize;
                let fanout = le - ls;
                if net_clks[n] != 0 || net_consts[n] >= 0 || fanout > max_fanout || fanout == 0 {
                    if fanout > max_fanout || net_clks[n] != 0 {
                        excl_nets += 1;
                    }
                    continue;
                }
                let mut set: BTreeSet<String> = BTreeSet::new();
                for &t in &drv_nodes[ds..de] {
                    set.insert(node_label(t));
                }
                for &t in &ld_nodes[ls..le] {
                    set.insert(node_label(t));
                }
                if set.len() >= 2 && set.len() <= 16 {
                    let key: Vec<String> = set.into_iter().collect();
                    *merged_edges.entry(key).or_insert(0.0) += 1.0;
                }
            }

            let compact_edges: Vec<SummaryHyperedge> = merged_edges
                .into_iter()
                .enumerate()
                .map(|(idx, (nodes, w))| SummaryHyperedge {
                    net_id: format!("he_{idx}"),
                    weight: round4(w),
                    timing_weight: 1.0,
                    is_virtual_ff_hop: false,
                    ff_hops: 0,
                    nodes,
                })
                .collect();

            // Sequential BFS F/F-hop virtual connections: virtual_connections(A, B) = info_flow / 2^num_hops
            let ctx = Ctx {
                g,
                scan_in_pin: g.pin_names.iter().map(|p| is_scan_in(p)).collect(),
                targets: macro_id_set.clone(),
                max_fanout,
                inst_xy: FxHashMap::default(),
                port_xy: FxHashMap::default(),
                bin_um: (1.0, 1.0),
            };
            let mut port_groups: BTreeMap<String, Vec<u32>> = BTreeMap::new();
            for (i, n) in g.port_names.iter().enumerate() {
                port_groups.entry(pin_base(n)).or_default().push(i as u32);
            }
            let head: FxHashMap<u32, u32> = port_groups
                .values()
                .flat_map(|v| v.iter().map(|&p| (p, v[0])))
                .collect();

            let mut sinks: Vec<(u32, Vec<(u32, f64)>)> = macro_ids
                .par_iter()
                .map(|&inst| {
                    let offs = g.inst_pin_offsets();
                    let mut m: FxHashMap<u32, f64> = FxHashMap::default();
                    for k in offs[inst as usize] as usize..offs[inst as usize + 1] as usize {
                        let dr = g.inst_pin_dir_roles()[k];
                        let pin = &g.pin_names[g.inst_pin_name_ids()[k] as usize];
                        if (dr >> 4 != DIR_INPUT && dr >> 4 != DIR_INOUT)
                            || dr & 0xF == ROLE_CLOCK
                            || is_scan_in(pin)
                        {
                            continue;
                        }
                        let eps = ctx.endpoints(&[g.inst_pin_net_ids()[k]], true, inst);
                        let share = 1.0 / eps.len().max(1) as f64;
                        for &e in &eps {
                            *m.entry(e).or_default() += share;
                        }
                    }
                    let mut v: Vec<(u32, f64)> = m.into_iter().filter(|e| e.1 >= 1e-3).collect();
                    v.sort_unstable_by_key(|e| e.0);
                    (inst, v)
                })
                .collect();

            sinks.par_extend(
                port_groups
                    .values()
                    .collect::<Vec<_>>()
                    .par_iter()
                    .filter_map(|v| {
                        let nets: Vec<u32> = v
                            .iter()
                            .filter(|&&p| g.port_dirs[p as usize] == DIR_OUTPUT)
                            .map(|&p| g.port_nets[p as usize])
                            .collect();
                        if nets.is_empty() {
                            return None;
                        }
                        let tag = v[0] | PORT_TAG;
                        let mut m: FxHashMap<u32, f64> = FxHashMap::default();
                        for &net in &nets {
                            let eps = ctx.endpoints(&[net], true, tag);
                            let share = 1.0 / eps.len().max(1) as f64;
                            for &e in &eps {
                                *m.entry(e).or_default() += share;
                            }
                        }
                        let mut out: Vec<(u32, f64)> = m.into_iter().filter(|e| e.1 >= 1e-3).collect();
                        out.sort_unstable_by_key(|e| e.0);
                        Some((tag, out))
                    }),
            );

            let mut seq_cache: FxHashMap<u32, Box<[u32]>> = FxHashMap::default();
            let mut vmap: BTreeMap<(u32, u32), (f64, u32, f64)> = BTreeMap::new();
            let mut level: Vec<Vec<(u32, f64)>> = sinks.iter_mut().map(|s| std::mem::take(&mut s.1)).collect();

            for hop in 0..=num_hop_thr {
                for ((dst_tag, _), mass) in sinks.iter().zip(&level) {
                    for &(t, bits) in mass.iter().filter(|e| !ctx.is_flop(e.0)) {
                        let src = if t & PORT_TAG != 0 {
                            head.get(&(t & ID_MASK)).copied().unwrap_or(t & ID_MASK) | PORT_TAG
                        } else {
                            t
                        };
                        if src == *dst_tag || (src & *dst_tag & PORT_TAG) != 0 {
                            continue;
                        }
                        let decayed = bits / (1u64 << hop) as f64;
                        let entry = vmap.entry((src, *dst_tag)).or_insert((0.0, hop, 0.0));
                        entry.0 += bits;
                        entry.1 = entry.1.min(hop);
                        entry.2 += decayed;
                    }
                }
                if hop == num_hop_thr {
                    break;
                }
                let todo: Vec<u32> = level
                    .iter()
                    .flatten()
                    .map(|e| e.0)
                    .filter(|t| ctx.is_flop(*t) && !seq_cache.contains_key(t))
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .take(250_000usize.saturating_sub(seq_cache.len()))
                    .collect();
                let fetched: Vec<(u32, Box<[u32]>)> = todo
                    .par_iter()
                    .map(|&f| {
                        let mut nets = Vec::new();
                        ctx.cell_nets(f, true, &mut nets);
                        (f, ctx.endpoints(&nets, true, f).into_boxed_slice())
                    })
                    .collect();
                seq_cache.extend(fetched);

                level = level
                    .par_iter()
                    .map(|mass| {
                        let mut next: FxHashMap<u32, f64> = FxHashMap::default();
                        for &(f, bits) in mass.iter().filter(|e| ctx.is_flop(e.0)) {
                            if let Some(eps) = seq_cache.get(&f) {
                                let share = bits / eps.len().max(1) as f64;
                                for &e in eps.iter() {
                                    *next.entry(e).or_default() += share;
                                }
                            }
                        }
                        let mut out: Vec<(u32, f64)> = next.into_iter().filter(|e| e.1 >= 1e-3).collect();
                        out.sort_unstable_by_key(|e| e.0);
                        out
                    })
                    .collect();
            }

            let vlinks: Vec<VirtualLink> = vmap
                .into_iter()
                .filter(|(_, (_, _, w))| *w >= 0.05)
                .map(|((src, dst), (bits, min_hops, w))| VirtualLink {
                    src: node_label(src),
                    dst: node_label(dst),
                    info_flow_bits: round4(bits),
                    min_hops,
                    weight: round4(w),
                })
                .collect();

            (local_clusters, unplaced_cnt, excl_nets, compact_edges, vlinks)
        });

        excluded_high_fanout_nets += g_excl_nets;
        if total_unplaced_std == 0 {
            total_unplaced_std = g_unplaced;
        }
        for (hier, (cnt, ffs, area, pins)) in g_clusters {
            let entry = cluster_map.entry(hier.clone()).or_insert_with(|| SoftClusterSpec {
                id: format!("sc:{hier}"),
                hier_name: hier.clone(),
                parent_hier: parent_hier_of(&hier),
                ..Default::default()
            });
            if entry.std_cell_count == 0 {
                entry.std_cell_count = cnt;
                entry.ff_count = ffs;
                entry.total_std_area_um2 = round4(area);
                entry.pin_count = pins;
            }
        }
        hyperedges.extend(g_edges);
        virtual_connections.extend(g_vlinks);
    }

    // 4) Apply SDC critical path timing weights onto matching hyperedges/virtual connections
    if !raw.timing_weights.critical_paths.is_empty() {
        for cp in &raw.timing_weights.critical_paths {
            let boost = cp.weight.max(1.0);
            let mut matched = false;
            for he in &mut hyperedges {
                if he.nodes.iter().any(|n| n.contains(&cp.source))
                    && he.nodes.iter().any(|n| n.contains(&cp.target))
                {
                    he.timing_weight = he.timing_weight.max(boost);
                    matched = true;
                }
            }
            if !matched && !cp.source.is_empty() && !cp.target.is_empty() {
                hyperedges.push(SummaryHyperedge {
                    net_id: format!("sdc_crit:{}->{}", cp.source, cp.target),
                    weight: round4(boost),
                    timing_weight: round4(boost),
                    is_virtual_ff_hop: false,
                    ff_hops: 0,
                    nodes: vec![cp.source.clone(), cp.target.clone()],
                });
            }
        }
    }

    let mut soft_clusters: Vec<SoftClusterSpec> = cluster_map.into_values().collect();
    for sc in &mut soft_clusters {
        sc.total_std_area_um2 = round4(sc.total_std_area_um2);
        sc.member_macros.sort();
        sc.member_macros.dedup();
    }

    let pack = AutoPlacementInputPack {
        schema_version: 1,
        design_name: raw.design_name,
        tech_spec: raw.tech_spec,
        macro_masters: raw.macro_masters,
        canvas: raw.canvas,
        boundary_pins: raw.boundary_pins,
        pdn_spec: finalize_pdn_snap(raw.pdn_spec),
        hypergraph_summary: HypergraphSummarySpec {
            unplaced_std_cell_count: total_unplaced_std,
            dropped_existing_std_coords: raw.ignore_existing_cells,
            max_fanout_excluded: raw.max_fanout,
            excluded_high_fanout_nets,
            macros,
            soft_clusters,
            hyperedges,
            virtual_connections,
        },
        timing_weights: raw.timing_weights,
    };

    serde_json::to_string(&pack).map_err(|e| PyValueError::new_err(e.to_string()))
}
