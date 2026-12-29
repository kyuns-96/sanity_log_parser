"""Automated Top Partitioning & Clean-Slate Macro Placement — shared 4-payload contracts,
DAFPOPT1 compressed summary pack codec, and Rust `_floorplan_rs` bindings.

Security boundaries:
- Never stores or transmits raw LEF/DEF/GDS bytes (`reject_raw_def_or_lef`).
- Never executes SDC or PDN Tcl scripts (pure static text parsing in Rust).
- Preserves exact 8-orientation bidirectional mapping between UI/DEF (`N/W/S/E/FN/FS/FE/FW`)
  and OpenROAD/ICC2 (`R0/R90/R180/R270/MY/MX/MY90/MX90`).
"""
from __future__ import annotations

import json
import struct
import zlib
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from common.area_power.errors import DomainError
from common.floorplan.models import (
    DEF_TO_ICC2_ORIENT,
    FloorplanScene,
    MacroOverride,
    Orient,
    reject_raw_def_or_lef,
)

AUTO_PLACEMENT_PACK_MAGIC = b"DAFPOPT1"
AUTO_PLACEMENT_PACK_VERSION = 1
MAX_AUTO_PLACEMENT_PACK_BYTES = 16 * 1024 * 1024  # 16 MiB di_design_artifact limit
MAX_AUTO_PLACEMENT_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

# Option B dedicated di_design_artifact.artifact_kind values (08_auto_placement_migration.sql)
ARTIFACT_KIND_PLACEMENT_INPUT = "placement_input"
ARTIFACT_KIND_PLACEMENT_JOB = "placement_job"
ARTIFACT_KIND_PLACEMENT_RESULT = "placement_result"
ARTIFACT_KIND_PLACEMENT_FEEDBACK = "placement_feedback"

VIEW_PREFIX_INPUT = "auto_place_input:"
VIEW_PREFIX_JOB = "auto_place_job:"
VIEW_PREFIX_RESULT = "auto_place_result:"
VIEW_PREFIX_FEEDBACK = "auto_place_feedback:"
VIEW_PREFIX_GOLDEN_PROFILE = "golden_fp_profile:"
VIEW_NAME_GOLDEN_PLAYBOOK = "golden_playbook:global"
VIEW_PREFIX_GOLDEN_LOO = "golden_loo_report:"

DEFAULT_INPUT_VIEW_NAME = "auto_place_input:v1"

# Bidirectional 8-orientation map matching common/floorplan/models.py DEF_TO_ICC2_ORIENT
UI_TO_OPENROAD_ORIENT: dict[str, str] = dict(DEF_TO_ICC2_ORIENT)
OPENROAD_TO_UI_ORIENT: dict[str, Orient] = {v: k for k, v in DEF_TO_ICC2_ORIENT.items()}  # type: ignore[misc]

AutoPlacementMode = Literal["top_partition", "macro_place", "clean_slate_re_floorplan"]
AutoPlacementJobStatus = Literal["queued", "running", "reviewing", "completed", "failed", "cancelled"]


def normalize_ui_orient(orient: str | None) -> Orient:
    if not orient:
        return "N"
    up = str(orient).strip().upper()
    if up in UI_TO_OPENROAD_ORIENT:
        return up  # type: ignore[return-value]
    if up in OPENROAD_TO_UI_ORIENT:
        return OPENROAD_TO_UI_ORIENT[up]
    return "N"


def ui_to_openroad_orient(orient: str | None) -> str:
    return UI_TO_OPENROAD_ORIENT[normalize_ui_orient(orient)]


def _load_rs():
    from common.floorplan._rust_accel import get_rust_accel

    rs = get_rust_accel()
    if rs is None:
        raise DomainError(
            "Rust floorplan acceleration module is unavailable.",
            code="rust_accel_unavailable",
            status_code=503,
        )
    return rs


def _compress_bytes(raw: bytes) -> bytes:
    try:
        rs = _load_rs()
        return bytes(rs.zlib_compress_rs(raw, 6))
    except Exception:
        return zlib.compress(raw, 6)


def _decompress_bytes(raw: bytes, max_out: int = MAX_AUTO_PLACEMENT_UNCOMPRESSED_BYTES) -> bytes:
    try:
        rs = _load_rs()
        return bytes(rs.zlib_decompress_bounded_rs(raw, max_out))
    except Exception:
        out = zlib.decompress(raw)
        if len(out) > max_out:
            raise DomainError("Auto-placement pack exceeds uncompressed safety limit.", code="pack_too_large", status_code=413)
        return out


# ---------------------------------------------------------------------------
# Payload Category 1: Summary Input Pack (DAFPOPT1)
# ---------------------------------------------------------------------------


class TechLayerRuleModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str
    direction: str = "H"
    pitch_um: float = 0.0
    offset_um: float = 0.0
    min_width_um: float = 0.0
    min_spacing_um: float = 0.0


class TechSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    manufacturing_grid_um: float = 0.005
    site_width_um: float = 0.2
    site_height_um: float = 1.8
    layers: list[TechLayerRuleModel] = Field(default_factory=list)


class MacroPinSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str
    direction: str = ""
    role: str = ""
    layer: str = ""
    rel_x_um: float = 0.0
    rel_y_um: float = 0.0
    edge: str = ""


class MacroMasterSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    master: str
    width_um: float
    height_um: float
    class_name: str = ""
    pins: list[MacroPinSpecModel] = Field(default_factory=list)
    obs_rects: list[list[float]] = Field(default_factory=list)


class BlockageSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = ""
    kind: Literal["hard", "soft", "partial"] = "hard"
    bbox: tuple[float, float, float, float]
    max_density_pct: float | None = None


class FloorplanCanvasSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    die_bbox: tuple[float, float, float, float]
    die_polygon: list[tuple[float, float]] = Field(default_factory=list)
    core_bbox: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    core_polygon: list[tuple[float, float]] = Field(default_factory=list)
    site_rows: list[dict[str, Any]] = Field(default_factory=list)
    tracks: list[dict[str, Any]] = Field(default_factory=list)
    blockages: list[BlockageSpecModel] = Field(default_factory=list)


class BoundaryPinSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str
    bus_name: str = ""
    x_um: float
    y_um: float
    layer: str = ""
    direction: str = "INOUT"
    edge: str = ""


class PowerStrapSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    layer: str
    direction: str
    pitch_um: float
    offset_um: float = 0.0
    width_um: float = 0.0
    net_names: list[str] = Field(default_factory=list)


class PowerGridSpecModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    straps: list[PowerStrapSpecModel] = Field(default_factory=list)
    snap_pitch_x_um: float | None = None
    snap_pitch_y_um: float | None = None
    snap_offset_x_um: float = 0.0
    snap_offset_y_um: float = 0.0


class AutoPlacementInputPack(BaseModel):
    model_config = ConfigDict(extra="ignore")
    schema_version: int = 1
    design_name: str = ""
    tech_spec: TechSpecModel = Field(default_factory=TechSpecModel)
    macro_masters: dict[str, MacroMasterSpecModel] = Field(default_factory=dict)
    canvas: FloorplanCanvasSpecModel
    boundary_pins: list[BoundaryPinSpecModel] = Field(default_factory=list)
    pdn_spec: PowerGridSpecModel = Field(default_factory=PowerGridSpecModel)
    hypergraph_summary: dict[str, Any] = Field(default_factory=dict)
    timing_weights: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Payload Category 2: User Request & Constraints
# ---------------------------------------------------------------------------


class LockedMacroConstraintModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    inst_name: str = Field(min_length=1, max_length=512)
    llx: float
    lly: float
    orient: str = "N"
    halo_um: tuple[float, float, float, float] | None = None


class FenceRegionConstraintModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=160)
    bbox: tuple[float, float, float, float]
    members: list[str] = Field(default_factory=list)


class GuidanceConstraintModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    kind: Literal["preplaced", "boundary_affinity", "abutted", "mib", "community", "shape"]
    targets: list[str] = Field(default_factory=list)
    edge: Literal["left", "right", "top", "bottom"] | None = None
    point: tuple[float, float] | None = None
    aspect_range: tuple[float, float] | None = None
    weight: float = Field(default=1.0, ge=0.05, le=100.0)


class AutoPlacementRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    mode: AutoPlacementMode = "clean_slate_re_floorplan"
    ignore_existing_cells: bool = True
    locked_macros: list[LockedMacroConstraintModel] = Field(default_factory=list, max_length=4000)
    blockages: list[BlockageSpecModel] = Field(default_factory=list, max_length=500)
    respect_blockages: bool = False
    override_canvas_blockages: bool = False
    target_util: float = Field(default=0.65, ge=0.2, le=0.95)
    target_dead_space: float = Field(default=0.15, ge=0.0, le=0.5)
    halo_um: float = Field(default=3.0, ge=0.0, le=30.0)
    channel_um: float = Field(default=20.0, ge=2.0, le=200.0)
    boundary_clearance_um: float | None = Field(default=None, ge=0.0, le=200.0)
    fence_regions: list[FenceRegionConstraintModel] = Field(default_factory=list, max_length=100)
    guidance_constraints: list[GuidanceConstraintModel] = Field(default_factory=list, max_length=200)
    candidate_count: int = Field(default=3, ge=1, le=4)
    pdn_snap: bool = True
    init_strategy: Literal["spiral", "greedy", "corner_packing_tree"] = "spiral"
    sa_iters: int = Field(default=4000, ge=200, le=20000)
    max_temperature: float = Field(default=5e-5, gt=0.0, le=1.0)
    min_temperature: float = Field(default=1e-7, gt=0.0, le=1.0)
    num_hop_thr: int = Field(default=4, ge=1, le=6)
    num_levels: int = Field(default=2, ge=1, le=3)
    level_ratio: float = Field(default=10.0, ge=2.0, le=20.0)
    w_wirelength: float = Field(default=1.0, ge=0.0, le=10.0)
    w_density: float = Field(default=0.5, ge=0.0, le=10.0)
    w_congestion: float = Field(default=0.5, ge=0.0, le=10.0)
    seed: int = Field(default=42, ge=0, le=2_147_483_647)
    target_subblock_count: int = Field(default=0, ge=0, le=16)
    wisp_alpha: float = Field(default=0.05, ge=0.0, le=1.0)
    wisp_beta: float = Field(default=0.95, ge=0.0, le=1.0)
    # Golden-10 VLM + B2B Bay/Bank options (D1-D16)
    forbid_sram_rot90: bool = True
    forbid_analog_orient_change: bool = True
    use_golden_pool: bool = True
    golden_project_filter: str | None = Field(default=None, max_length=160)
    image_packing_mode: Literal["auto", "multi", "composite"] = "auto"
    vlm_connection_id: str | None = Field(default=None, max_length=160)
    vlm_model_id: str | None = Field(default=None, max_length=160)
    enable_llm_review: bool = True
    enable_gwtw: bool = False
    llm_rounds: int = Field(default=3, ge=1, le=3)
    model_id: str | None = Field(default=None, max_length=160)
    connection_id: str | None = Field(default=None, max_length=160)
    run_inline: bool = False


# ---------------------------------------------------------------------------
# Payload Category 3 & 4: Candidates & Human Decision / P&R Feedback
# ---------------------------------------------------------------------------


class PnrFeedbackModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    routed_wl_um: float | None = Field(default=None, ge=0.0)
    wns_ns: float | None = None
    tns_ns: float | None = None
    post_route_drc: int | None = Field(default=None, ge=0)
    eda_tool: str = Field(default="", max_length=64)
    stage: str = Field(default="route", max_length=64)
    recorded_at: str | None = None
    notes: str = Field(default="", max_length=2000)


class SaveAutoPlacementDecisionInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    job_id: str | None = Field(default=None, max_length=80)
    selected_candidate_id: str = Field(default="", max_length=120)
    title: str = Field(default="Auto-Placement Confirmed Proposal", min_length=1, max_length=200)
    overrides: list[MacroOverride] = Field(default_factory=list, max_length=4000)
    human_edits: list[dict[str, Any]] = Field(default_factory=list, max_length=500)
    approval_reason: str = Field(default="", max_length=4000)
    applicability_conditions: str = Field(default="", max_length=2000)
    is_corpus_enabled: bool = True
    proposal_id: str | None = Field(default=None, max_length=80)
    top_plan_id: str | None = Field(default=None, max_length=80)
    create_proposal: bool = True
    pnr_feedback: PnrFeedbackModel | None = None


# ---------------------------------------------------------------------------
# DAFPOPT1 Binary Pack Codec
# ---------------------------------------------------------------------------


def encode_auto_placement_input_pack(pack: AutoPlacementInputPack | dict[str, Any]) -> bytes:
    """Encode an AutoPlacementInputPack into compact DAFPOPT1 zlib-compressed bytes."""
    data = pack.model_dump(mode="python") if isinstance(pack, AutoPlacementInputPack) else dict(pack)
    raw_json = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    reject_raw_def_or_lef(raw_json, "auto_place_input.pack")
    compressed = _compress_bytes(raw_json)
    header = AUTO_PLACEMENT_PACK_MAGIC + struct.pack("<II", AUTO_PLACEMENT_PACK_VERSION, len(raw_json))
    blob = header + compressed
    if len(blob) > MAX_AUTO_PLACEMENT_PACK_BYTES:
        raise DomainError(
            f"DAFPOPT1 pack exceeds 16 MiB limit ({len(blob)} bytes).",
            code="pack_too_large",
            status_code=413,
        )
    return blob


def decode_auto_placement_input_pack(blob: bytes) -> dict[str, Any]:
    """Decode DAFPOPT1 binary pack (or plain JSON fallback) into a dictionary."""
    if not blob:
        raise DomainError("Empty auto-placement input pack.", code="invalid_pack", status_code=422)
    if blob.startswith(AUTO_PLACEMENT_PACK_MAGIC):
        if len(blob) < 16:
            raise DomainError("Truncated DAFPOPT1 header.", code="invalid_pack", status_code=422)
        ver, raw_len = struct.unpack("<II", blob[8:16])
        if ver != AUTO_PLACEMENT_PACK_VERSION or raw_len > MAX_AUTO_PLACEMENT_UNCOMPRESSED_BYTES:
            raise DomainError(f"Unsupported DAFPOPT1 version/length: v{ver}, {raw_len}B", code="invalid_pack", status_code=422)
        raw_json = _decompress_bytes(blob[16:], max_out=max(raw_len + 1024, 65536))
        return json.loads(raw_json.decode("utf-8"))
    if blob[:1] == b"{":
        return json.loads(blob.decode("utf-8"))
    raise DomainError("Unrecognized auto-placement input pack format.", code="invalid_pack", status_code=422)


# ---------------------------------------------------------------------------
# Rust Kernel Python Wrappers (Phases 1 & 2)
# ---------------------------------------------------------------------------


def parse_pdn_spec(text: str) -> dict[str, Any]:
    """Static text PDN parser (OpenROAD/Innovus/ICC2/DEF/JSON) via Rust; never executes Tcl."""
    rs = _load_rs()
    return json.loads(rs.parse_pdn_spec_rs(text or ""))


def build_auto_placement_input(
    payload: dict[str, Any],
    *,
    graph: Any = None,
) -> dict[str, Any]:
    """Invoke Rust `build_auto_placement_input_rs` for Unplace + Soft-Cluster + F/F-hop compaction."""
    rs = _load_rs()
    raw_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    out_json = rs.build_auto_placement_input_rs(raw_json, graph)
    return json.loads(out_json)


def evaluate_placement_metrics(
    input_pack: dict[str, Any],
    placements: list[dict[str, Any]],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> dict[str, Any]:
    """Run Rust exact geometric legality checker + 4 MAGE metrics + proxy metrics."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.evaluate_placement_metrics_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(placements, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def run_macro_placement(
    input_pack: dict[str, Any],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> list[dict[str, Any]]:
    """Run Rust Hier-RTLMP + Rayon TILOS SA/Re2MaP + 8-way Pin Orient + MacroAgent/PDN legalizer."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.run_macro_placement_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def legalize_macro_placement(
    input_pack: dict[str, Any],
    placements: list[dict[str, Any]],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> dict[str, Any]:
    """Run Rust hard geometric legalizer & PDN snapper (used as post-LLM gate)."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.legalize_macro_placement_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(placements, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def run_top_partition_shaping(
    input_pack: dict[str, Any],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> list[dict[str, Any]]:
    """Run Rust TritonPart + RPolyPlan/PARSAC + WISP Top-level Partitioning & L-Shape Shaping."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.run_top_partition_shaping_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def decode_pin_templates_summary(
    compressed_pint: bytes,
    *,
    coord_gcd_dbu: int,
    dbu: int,
    pin_layers: list[str],
    max_pins_per_template: int = 128,
) -> list[dict[str, Any]]:
    """Decode zlib-compressed DAFPPIN1 `PINT` v1 binary template table via Rust."""
    rs = _load_rs()
    out = rs.decode_pin_templates_summary_rs(
        compressed_pint,
        int(coord_gcd_dbu),
        int(dbu),
        list(pin_layers),
        int(max_pins_per_template),
    )
    return json.loads(out)


def render_floorplan_diagnostic_png(spec: dict[str, Any]) -> bytes:
    """Render a high-contrast diagnostic floorplan PNG via pure Rust (zero browser dependency)."""
    rs = _load_rs()
    return bytes(rs.render_floorplan_diagnostic_png_rs(json.dumps(spec, separators=(",", ":"))))


def render_floorplan_composite_png(
    specs: list[dict[str, Any]],
    *,
    panel_width: int = 768,
    panel_height: int = 768,
) -> tuple[bytes, str]:
    """Render up to 4 floorplan diagnostic panels into a single 2x2 composite PNG + data URI."""
    rs = _load_rs()
    raw_specs = [json.dumps(s, separators=(",", ":")) for s in specs[:4]]
    png_bytes, data_uri = rs.render_floorplan_composite_png_rs(raw_specs, int(panel_width), int(panel_height))
    return bytes(png_bytes), str(data_uri)


def extract_golden_fp_profile(
    input_pack: dict[str, Any],
    *,
    congestion_summary: dict[str, Any] | None = None,
    ppa_summary: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Automatically reverse-engineer B2B banks, gaps, pin facing, and diagnostic PNG spec from an existing Golden FP."""
    rs = _load_rs()
    out = rs.extract_golden_fp_profile_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(congestion_summary, separators=(",", ":")) if congestion_summary else None,
        json.dumps(ppa_summary, separators=(",", ":")) if ppa_summary else None,
    )
    return json.loads(out)


def analyze_block_bays_and_banks(
    input_pack: dict[str, Any],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> dict[str, Any]:
    """Run Stage 1: exact-fit/movable Analog IP placement, disjoint rectilinear Bay carving, and SRAM Bank clustering."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.analyze_block_bays_and_banks_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def run_b2b_bay_placement(
    input_pack: dict[str, Any],
    analysis: dict[str, Any],
    plan: dict[str, Any],
    request: dict[str, Any] | AutoPlacementRequest | None = None,
) -> dict[str, Any]:
    """Run Stage 3: deterministic B2B Bank-in-Bay placement enforcing D7 rules & returning structured diagnostics."""
    rs = _load_rs()
    req_dict = request.model_dump(mode="python") if isinstance(request, AutoPlacementRequest) else (request or {})
    out = rs.run_b2b_bay_placement_rs(
        json.dumps(input_pack, separators=(",", ":")),
        json.dumps(analysis, separators=(",", ":")),
        json.dumps(plan, separators=(",", ":")),
        json.dumps(req_dict, separators=(",", ":")),
    )
    return json.loads(out)


def rank_golden_profiles(
    target_analysis: dict[str, Any],
    golden_entries: list[dict[str, Any]],
    *,
    target_project_id: str | None = None,
) -> list[dict[str, Any]]:
    """Rank cross-project Golden FP profiles by structural, hierarchy-token, and macro-ratio similarity."""
    rs = _load_rs()
    out = rs.rank_golden_profiles_rs(
        json.dumps(target_analysis, separators=(",", ":")),
        json.dumps(golden_entries, separators=(",", ":")),
        target_project_id,
    )
    return json.loads(out)


def build_deterministic_b2b_plans(
    analysis: dict[str, Any],
    golden_profiles: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Build 3 diverse Golden-guided deterministic B2B Bay/Bank plans (baseline & D16 VLM-outage fallback)."""
    rs = _load_rs()
    out = rs.build_deterministic_b2b_plans_rs(
        json.dumps(analysis, separators=(",", ":")),
        json.dumps(golden_profiles, separators=(",", ":")) if golden_profiles else None,
    )
    return json.loads(out)


def _points_bbox(points: list[tuple[float, float]] | None) -> list[float] | None:
    if not points:
        return None
    xs: list[float] = []
    ys: list[float] = []
    for pt in points:
        if len(pt) >= 2:
            xs.append(float(pt[0]))
            ys.append(float(pt[1]))
    if not xs:
        return None
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    if x1 <= x0 or y1 <= y0:
        return None
    return [x0, y0, x1, y1]


def synthesize_input_pack_from_scene(
    scene: FloorplanScene,
    *,
    graph: Any = None,
    pin_templates: dict[str, Any] | None = None,
    pdn_spec: dict[str, Any] | None = None,
    timing_weights: dict[str, Any] | None = None,
    locked_macro_names: list[str] | None = None,
    ignore_existing_cells: bool = True,
    max_fanout: int = 200,
    num_hop_thr: int = 4,
) -> dict[str, Any]:
    """Build a valid 7-domain `AutoPlacementInputPack` from an already-collected FloorplanScene
    (plus optional RsNetlistGraph / PinPack / PDN / SDC), enforcing `Unplace` for Clean-Slate mode."""
    x0, y0, x1, y1 = scene.die_bbox
    die_poly = [[float(px), float(py)] for px, py in (scene.die_polygon or [(x0, y0), (x1, y0), (x1, y1), (x0, y1)])]

    # Derive core bbox/polygon from scene regions or inset die polygon slightly if core absent
    core_bbox = [float(x0), float(y0), float(x1), float(y1)]
    core_poly = list(die_poly)
    blockages: list[dict[str, Any]] = []
    for reg in scene.regions:
        kind_l = (reg.kind or "").lower()
        bound_l = (reg.bound_type or "").lower()
        bbox = _points_bbox(reg.points)
        if bbox is None:
            continue
        if kind_l in ("blockage", "hard_blockage", "placement_blockage") or bound_l == "blockage":
            blockages.append({"name": reg.name, "kind": "hard", "bbox": bbox})
        elif kind_l in ("soft_blockage", "partial_blockage") or bound_l in ("soft_blockage", "partial_blockage"):
            blk_kind = "soft" if ("soft" in kind_l or "soft" in bound_l) else "partial"
            blockages.append({"name": reg.name, "kind": blk_kind, "bbox": bbox})

    # Build macro masters & instances
    masters: dict[str, dict[str, Any]] = {}
    macros_list: list[dict[str, Any]] = []
    locked_set = set(locked_macro_names or [])
    for m in scene.macros:
        if m.master not in masters:
            pins_for_master: list[dict[str, Any]] = []
            if pin_templates and m.master in pin_templates:
                for p in pin_templates[m.master]:
                    pins_for_master.append({
                        "name": str(p.get("name", "")),
                        "direction": str(p.get("direction", "")),
                        "role": str(p.get("role", "")),
                        "layer": str(p.get("layer", "")),
                        "rel_x_um": float(p.get("rel_x_um", p.get("x", 0.0))),
                        "rel_y_um": float(p.get("rel_y_um", p.get("y", 0.0))),
                        "edge": str(p.get("edge", "")),
                    })
            masters[m.master] = {
                "master": m.master,
                "width_um": float(m.width),
                "height_um": float(m.height),
                "class_name": m.kind,
                "pins": pins_for_master,
                "obs_rects": [],
            }
        hier = m.inst_name.rsplit("/", 1)[0] if "/" in m.inst_name else "(top)"
        macros_list.append({
            "inst_name": m.inst_name,
            "master": m.master,
            "width_um": float(m.width),
            "height_um": float(m.height),
            "kind": m.kind,
            "hier_group": hier,
            "bist_group": m.bist_group,
            "llx": float(m.llx),
            "lly": float(m.lly),
            "orient": normalize_ui_orient(m.orient),
            "halo_um": [float(v) for v in m.halo_um],
            "polygon": [[float(px), float(py)] for px, py in (m.polygon or [])],
            "locked": m.inst_name in locked_set,
        })

    # Boundary pins
    boundary_pins: list[dict[str, Any]] = []
    for p in scene.pins:
        px, py = float(p.x), float(p.y)
        dl, dr, db, dt = abs(px - x0), abs(x1 - px), abs(py - y0), abs(y1 - py)
        md = min(dl, dr, db, dt)
        edge = "left" if md == dl else ("right" if md == dr else ("bottom" if md == db else "top"))
        base = p.name.split("[", 1)[0].split("<", 1)[0]
        boundary_pins.append({
            "name": p.name,
            "bus_name": base,
            "x_um": px,
            "y_um": py,
            "layer": p.layer or "",
            "direction": p.direction or "INOUT",
            "edge": edge,
        })

    # Soft clusters from module_regions (never keeping std-cell coordinates!)
    std_groups: list[dict[str, Any]] = []
    for mr in scene.module_regions:
        hier_name = (mr.hier_path or "").strip() or "(top)"
        est_area = float(mr.area_um2 or 0.0)
        if est_area <= 0.0:
            span_area = max(
                0.0,
                (float(mr.p90_x) - float(mr.p10_x)) * (float(mr.p90_y) - float(mr.p10_y)),
            ) * 0.55
            est_area = max(span_area, float(mr.cell_count) * 1.2 if mr.cell_count > 0 else 0.0)
        std_groups.append({
            "hier_name": hier_name,
            "parent_hier": hier_name.rsplit("/", 1)[0] if "/" in hier_name else "(top)",
            "std_cell_count": int(mr.cell_count),
            "ff_count": int(round(mr.cell_count * 0.18)),
            "total_std_area_um2": round(est_area, 3),
            "pin_count": int(mr.cell_count * 3),
        })

    # Convert scene top_bus_links into summary hyperedges when present
    macro_names = {m.inst_name for m in scene.macros}
    existing_hyperedges: list[dict[str, Any]] = []
    for idx, link in enumerate(scene.top_bus_links or []):
        src = (link.src_inst or "").strip()
        dst = (link.dst_inst or "").strip()
        bus_name = (link.bus_name or link.id or f"bus_{idx}").strip()
        if not src or not dst or src == dst:
            continue

        def _node_ref(inst: str) -> str:
            if inst == "__TOP_IO__":
                return f"port:{bus_name}"
            if inst in macro_names:
                return f"macro:{inst}"
            return f"sc:{inst}"

        nodes = [_node_ref(src), _node_ref(dst)]
        if nodes[0] != nodes[1]:
            existing_hyperedges.append({
                "net_id": f"top_bus_{idx}_{bus_name}",
                "weight": float(max(1, link.bit_width)),
                "timing_weight": 1.0,
                "is_virtual_ff_hop": False,
                "ff_hops": 0,
                "nodes": nodes,
            })

    build_payload = {
        "design_name": scene.design_name,
        "tech_spec": {
            "manufacturing_grid_um": 0.005,
            "site_width_um": 0.2,
            "site_height_um": 1.8,
            "layers": [],
        },
        "macro_masters": masters,
        "canvas": {
            "die_bbox": [float(x0), float(y0), float(x1), float(y1)],
            "die_polygon": die_poly,
            "core_bbox": core_bbox,
            "core_polygon": core_poly,
            "site_rows": [],
            "tracks": [],
            "blockages": blockages,
        },
        "boundary_pins": boundary_pins,
        "pdn_spec": pdn_spec or {},
        "timing_weights": timing_weights or {},
        "macros": macros_list,
        "std_cell_groups": std_groups,
        "existing_hyperedges": existing_hyperedges,
        "locked_macro_names": list(locked_set),
        "ignore_existing_cells": bool(ignore_existing_cells),
        "max_fanout": int(max_fanout),
        "num_hop_thr": int(num_hop_thr),
        "hier_depth": 2,
    }
    return build_auto_placement_input(build_payload, graph=graph)
