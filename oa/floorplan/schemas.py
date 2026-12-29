"""Floorplan domain constants and Pydantic request schemas (Layer 0)."""
from __future__ import annotations

from datetime import timedelta, timezone
from math import isfinite
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from common.floorplan import (
    DatapathFlow,
    MacroOverride,
    Orient,
    PinMarker,
    ReviewPin,
    TopBusLink,
    TopVisioExportOptions,
    VisioInternalMacroInput,
    VisioRoutedBusInput,
    drop_legacy_top_bus_links,
)

KST = timezone(timedelta(hours=9))

DEFAULT_CORPORATE_CHECKLIST: list[dict[str, Any]] = [
    {
        "id": "chk_data_chain_mem",
        "title": "Data chain에 맞게 Memory가 잘 배치되어 있는가",
        "description": "Data chain(입력 → 연산/로직 → 메모리 → 출력) 흐름에 맞게 Memory 및 Data Memory 그룹이 역류·우회 없이 순서대로 배치되어 있는지 확인하고 근거를 작성합니다.",
        "active": True,
    },
    {
        "id": "chk_bist_group_mem",
        "title": "Memory들은 BIST Group 별로 가깝게 잘 배치되어 있는가",
        "description": "동일 Memory BIST Group 소속 SRAM들이 서로 가깝게 응집 배치되어 있는지(최대 이격 거리·분산 경고 여부) 확인하고 근거를 작성합니다.",
        "active": True,
    },
    {
        "id": "chk_cmu_clock_skew",
        "title": "CMU는 Clock Skew가 최소화되게 배치가 잘 되어 있는가",
        "description": "CMU(Clock Management Unit)가 주요 클럭 도메인·하위 모듈·메모리까지의 배선 균형과 Clock Skew 최소화에 유리하게 배치되어 있는지 확인하고 근거를 작성합니다.",
        "active": True,
    },
    {
        "id": "chk_async_ahb_sram",
        "title": "Async Bridge 포트 배치 및 AHB Bus Access 필요 SRAM 근접 배치 여부",
        "description": "Async Bridge들의 포트 배치가 적절한지, Async Bridge와 AHB Bus Access가 필요한 SRAM들이 포트에 가깝게 배치되었는지 확인합니다. AHB Access가 필요한 SRAM은 Memory List 정보를 함께 등록합니다.",
        "active": True,
    },
    {
        "id": "chk_macro_screenshots",
        "title": "각 Hard Macro 위치가 첨부된 Screenshot 첨부",
        "description": "Cell 뷰어에 각 Hard Macro(SRAM · Macro · Sub-block)의 위치와 이름이 식별되도록 뷰를 구성합니다(+ 뷰 추가로 확대 뷰 구성 가능).",
        "active": True,
    },
]

DEFAULT_TOP_CHECKLIST: list[dict[str, Any]] = [dict(x) for x in DEFAULT_CORPORATE_CHECKLIST]
DEFAULT_SUBBLOCK_CHECKLIST: list[dict[str, Any]] = [dict(x) for x in DEFAULT_CORPORATE_CHECKLIST]

SLICE_BATCH_MAGIC = b"DAFPSL01"
MAX_SLICE_BATCH_COUNT = 512
MAX_SLICE_BATCH_BYTES = 16 * 1024 * 1024


class AhbSramEntryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inst_name: str = Field(min_length=1, max_length=512)
    master: str = Field(default="", max_length=256)
    note: str = Field(default="", max_length=400)


class UserFloorplanBoundInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=256)
    source_tool: Literal["fusion_compiler", "innovus"] = "fusion_compiler"
    bound_type: Literal["fence", "guide", "soft", "exclusive", "movebound", "region"] = "fence"
    points: list[tuple[float, float]] = Field(min_length=3, max_length=256)
    extra_polygons: list[list[tuple[float, float]]] = Field(default_factory=list, max_length=32)
    member_patterns: list[str] = Field(default_factory=list, max_length=64)
    ff_only: bool = False
    command: str = Field(default="", max_length=4000)
    color: str = Field(default="", max_length=32)
    visible: bool = True
    note: str = Field(default="", max_length=400)


class EditableBlockageInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=120)
    source_key: str | None = Field(default=None, max_length=256)
    name: str = Field(min_length=1, max_length=256)
    kind: Literal["soft_blockage", "blockage", "partial_blockage"] = "soft_blockage"
    points: list[tuple[float, float]] = Field(min_length=3, max_length=256)
    max_density_pct: float | None = Field(default=None, ge=1.0, le=99.0)
    deleted: bool = False
    modified: bool = True
    note: str = Field(default="", max_length=400)


class ChecklistTemplateItemInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=600)
    active: bool = True


class ChecklistCopiedFromInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_kind: Literal["project", "preset", "json"]
    source_label: str = Field(min_length=1, max_length=200)
    source_ref: str | None = Field(default=None, max_length=120)
    copied_at: str | None = Field(default=None, max_length=64)


class SaveChecklistTemplateInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    top_items: list[ChecklistTemplateItemInput] = Field(min_length=1, max_length=50)
    subblock_items: list[ChecklistTemplateItemInput] = Field(min_length=1, max_length=50)
    copied_from: ChecklistCopiedFromInput | None = None


class ChecklistVerdictInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item_id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=600)
    verdict: Literal["PENDING", "PASS", "WARN", "ACTION", "N/A"] = "PENDING"
    comment: str = Field(default="", max_length=2000)
    include_in_export: bool = True


class SaveFloorplanReviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    overall_verdict: Literal["PENDING", "PASS", "WARN", "ACTION"] = "PENDING"
    summary_note: str = Field(default="", max_length=4000)
    checklist: list[ChecklistVerdictInput] = Field(default_factory=list, max_length=80)
    review_pins: list[ReviewPin] = Field(default_factory=list, max_length=200)
    datapaths: list[DatapathFlow] = Field(default_factory=list, max_length=30)
    ahb_sram_list: list[AhbSramEntryInput] = Field(default_factory=list, max_length=400)
    user_bounds: list[UserFloorplanBoundInput] = Field(default_factory=list, max_length=100)
    user_blockages: list[EditableBlockageInput] = Field(default_factory=list, max_length=200)
    checklist_views: dict[str, list[dict[str, Any]]] = Field(default_factory=dict)
    custom_views: list[dict[str, Any]] = Field(default_factory=list, max_length=16)


class SavePlacementProposalInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    proposal_id: UUID | None = None
    title: str = Field(min_length=1, max_length=200)
    note: str = Field(default="", max_length=2000)
    overrides: list[MacroOverride] = Field(min_length=1, max_length=4000)


class SaveConfluenceConfigInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    block_id: UUID | None = None
    space_key: str = Field(default="", max_length=120)
    parent_url_or_id: str = Field(default="", max_length=1000)


class SaveBlockSettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    block_id: UUID
    target_lvt_pct: float | None = Field(default=None, ge=0.1, le=100.0)


class ConfluenceCapturedSnapshotInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    filename: str = Field(min_length=1, max_length=120)
    caption: str = Field(default="", max_length=240)
    mime_type: Literal["image/png", "image/webp"] = "image/png"
    content_base64: str = Field(min_length=8, max_length=9_000_000)
    checklist_item_id: str | None = Field(default=None, max_length=80)


class ConfluencePublishOptionsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    include_overview: bool = False
    include_bist: bool = False
    include_datapath: bool = False
    include_metrics: bool = False
    include_memory_groups: bool = False
    include_instances: bool = False
    include_cts_summary: bool = False
    include_step_progression: bool = False
    include_pins: bool = False
    screenshot_layout: Literal["grid", "stack"] = "grid"
    proposal_id: UUID | None = None
    extra_artifact_ids: list[UUID] = Field(default_factory=list, max_length=10)
    title_suffix: str = Field(default="", max_length=80)
    captured_snapshots: list[ConfluenceCapturedSnapshotInput] = Field(default_factory=list, max_length=30)
    live_review: SaveFloorplanReviewInput | None = None
    memory_groups_summary: list[dict[str, Any]] = Field(default_factory=list, max_length=40)
    active_instances_summary: list[dict[str, Any]] = Field(default_factory=list, max_length=60)
    cts_clocks_summary: list[dict[str, Any]] = Field(default_factory=list, max_length=40)
    user_bounds_summary: list[dict[str, Any]] = Field(default_factory=list, max_length=100)


class ArtifactSliceItemInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artifact_id: UUID
    slices: list[tuple[int, int]] = Field(min_length=1, max_length=MAX_SLICE_BATCH_COUNT)


class ReadMultiArtifactSlicesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[ArtifactSliceItemInput] = Field(min_length=1, max_length=128)


class SearchVersionCellsInput(BaseModel):
    """Server-side streaming search across `DAFPNAME` v1 blocks (Rust-accelerated, low-RAM)."""

    model_config = ConfigDict(extra="forbid")
    query: str = Field(default="", max_length=512)
    kind_filter: Literal["all", "std", "ff", "lat", "seq"] = "all"
    scope_prefix: str | None = Field(default=None, max_length=512)
    bbox_um: tuple[float, float, float, float] | None = None
    limit: int = Field(default=80, ge=1, le=500)
    include_modules: bool = True

    @model_validator(mode="after")
    def _validate_bbox(self) -> "SearchVersionCellsInput":
        if self.bbox_um is not None:
            for v in self.bbox_um:
                if not isfinite(v):
                    raise ValueError("bbox_um coordinates must be finite.")
        return self


class QueryNetRoutesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    net_names: list[str] | None = Field(default=None, max_length=2000)
    net_prefix: str | None = Field(default=None, max_length=512)
    bbox_um: tuple[float, float, float, float] | None = None
    layers: list[str] | None = Field(default=None, max_length=64)
    include_vias: bool = True
    max_nets: int = Field(default=200, ge=1, le=2000)
    max_segments: int = Field(default=50_000, ge=1, le=200_000)

    @model_validator(mode="after")
    def _validate_bbox(self) -> "QueryNetRoutesInput":
        if self.bbox_um is not None:
            x0, y0, x1, y1 = self.bbox_um
            if not all(isfinite(v) for v in (x0, y0, x1, y1)):
                raise ValueError("bbox_um coordinates must be finite.")
            if x0 > x1 or y0 > y1:
                self.bbox_um = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        return self


class QueryNetRoutesBinaryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    net_names: list[str] | None = Field(default=None, max_length=5000)
    net_prefix: str | None = Field(default=None, max_length=512)
    bbox_um: tuple[float, float, float, float] | None = None
    layers: list[str] | None = Field(default=None, max_length=64)
    include_vias: bool = True
    include_net_names: bool | None = None
    max_nets: int = Field(default=15_000, ge=1, le=50_000)
    max_segments: int = Field(default=200_000, ge=1, le=500_000)

    @model_validator(mode="after")
    def _validate_bbox(self) -> "QueryNetRoutesBinaryInput":
        if self.bbox_um is not None:
            x0, y0, x1, y1 = self.bbox_um
            if not all(isfinite(v) for v in (x0, y0, x1, y1)):
                raise ValueError("bbox_um coordinates must be finite.")
            if x0 > x1 or y0 > y1:
                self.bbox_um = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        return self


class QueryNetRouteInfoInput(BaseModel):
    """Net-route inspector lookup: exact `net_name`, or the nearest visible wire to (`x_um`, `y_um`)."""

    model_config = ConfigDict(extra="forbid")
    net_name: str | None = Field(default=None, max_length=2048)
    x_um: float | None = None
    y_um: float | None = None
    radius_um: float = Field(default=0.5, gt=0.0, le=50.0)
    layers: list[str] | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def _require_target(self) -> "QueryNetRouteInfoInput":
        has_name = bool(self.net_name and self.net_name.strip())
        has_point = self.x_um is not None and self.y_um is not None
        if not has_name and not has_point:
            raise ValueError("net_name or (x_um, y_um) is required.")
        for v in (self.x_um, self.y_um):
            if v is not None and not isfinite(v):
                raise ValueError("x_um/y_um must be finite.")
        return self


class QueryConnectivityFlylinesInput(BaseModel):
    """On-demand Data Flyline query for selected Macros / Flip-Flops / Latches / Combi cells / IO Ports."""

    model_config = ConfigDict(extra="forbid")
    targets: list[str] = Field(min_length=1, max_length=200)
    mode: Literal["through_combi", "direct_1hop", "multi_hop"] = "through_combi"
    direction: Literal["both", "fanin", "fanout"] = "both"
    max_depth: int = Field(default=16, ge=1, le=32)
    max_fanout: int = Field(default=512, ge=1, le=8192)
    max_lines: int = Field(default=600, ge=10, le=20000)
    include_clock: bool = False
    include_port: bool = True
    endpoint_kinds: list[Literal["macro", "ff", "lat", "std", "port"]] | None = None
    min_distance_um: float = Field(default=0.0, ge=0.0, le=1_000_000.0)
    bundle_by_module: bool = False


class QueryPlacementAnchorsInput(BaseModel):
    """Per-macro data connectivity anchors used by flyline-driven macro auto placement."""

    model_config = ConfigDict(extra="forbid")
    targets: list[str] = Field(min_length=1, max_length=4000)
    direction: Literal["fanin", "fanout"] = "fanin"
    pins: Literal["data", "all"] = "data"
    data_pins: list[Annotated[str, Field(min_length=1, max_length=64)]] | None = Field(default=None, max_length=24)
    near_um: float = Field(default=30.0, ge=0.0, le=1000.0)
    max_fanout: int = Field(default=512, ge=1, le=8192)


class QueryMacroDataflowInput(BaseModel):
    """Position-free macro/port dataflow links used by the flow diagram and grouped macro placement."""

    model_config = ConfigDict(extra="forbid")
    targets: list[str] = Field(min_length=1, max_length=4000)
    data_in_pins: list[Annotated[str, Field(min_length=1, max_length=64)]] | None = Field(default=None, max_length=24)
    data_out_pins: list[Annotated[str, Field(min_length=1, max_length=64)]] | None = Field(default=None, max_length=24)
    max_hops: int = Field(default=4, ge=0, le=6)
    max_fanout: int = Field(default=512, ge=1, le=8192)


class QueryConnectivityConeInput(BaseModel):
    """On-demand structural schematic cone & Verdi-style step expansion query over unified `DAFPNETL`."""

    model_config = ConfigDict(extra="forbid")
    target: str | None = Field(default=None, max_length=500)
    targets: list[str] = Field(default_factory=list, max_length=64)
    direction: Literal["auto", "fanin", "fanout", "both"] = "both"
    fanin_depth: int | None = Field(default=0, ge=0, le=24)
    fanout_depth: int | None = Field(default=0, ge=0, le=12)
    max_nodes: int = Field(default=120, ge=12, le=220)
    max_pins_per_node: int = Field(default=24, ge=4, le=128)
    collapse_buffers: bool = True
    stop_at_seq: bool = True
    pull_control_hops: int = Field(default=0, ge=0, le=4)
    expand_node_id: str | None = Field(default=None, max_length=120)
    expand_direction: Literal["fanin", "fanout", "both"] = "fanin"
    expand_depth: int | None = Field(default=1, ge=1, le=8)
    max_branch: int = Field(default=12, ge=1, le=64)
    existing_node_ids: list[str] = Field(default_factory=list, max_length=220)
    add_node_ids: list[str] = Field(default_factory=list, max_length=64)
    exclude_node_ids: list[str] = Field(default_factory=list, max_length=220)
    pin_filter: str | None = Field(default=None, max_length=120)


class TopSubblockEntryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=120)
    inst_name: str = Field(min_length=1, max_length=512)
    master: str = Field(default="", max_length=256)
    kind: Literal["subblock", "macro"] = "subblock"
    mode: Literal["blackbox", "real_db"] = "blackbox"

    @field_validator("kind", mode="before")
    @classmethod
    def _normalize_legacy_kind(cls, v: Any) -> Any:
        return "macro" if v == "ip" else v

    llx: float
    lly: float
    width: float = Field(gt=0, le=1_000_000)
    height: float = Field(gt=0, le=1_000_000)
    orient: Orient = "N"
    halo_um: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    core_margin_um: float = Field(default=0.0, ge=0.0, le=5000.0)
    polygon: list[tuple[float, float]] | None = Field(default=None, max_length=256)
    color: str = Field(default="", max_length=32)
    locked: bool = False
    bound_block_id: str | None = Field(default=None, max_length=120)
    bound_block_name: str | None = Field(default=None, max_length=256)
    bound_fp_version_id: str | None = Field(default=None, max_length=120)
    bound_fp_ver: str | None = Field(default=None, max_length=160)
    bound_area_upload_id: str | None = Field(default=None, max_length=120)
    orig_db_width: float | None = Field(default=None, gt=0)
    orig_db_height: float | None = Field(default=None, gt=0)
    est_std_area_um2: float = Field(default=0.0, ge=0.0)
    est_macro_area_um2: float = Field(default=0.0, ge=0.0)
    area_source: Literal["manual", "fp_db", "area_db"] = "manual"
    target_util_pct: float | None = Field(default=None, ge=1.0, le=100.0)
    custom_pins: list[PinMarker] = Field(default_factory=list, max_length=256)
    note: str = Field(default="", max_length=500)


class TopPadInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=120)
    name: str = Field(min_length=1, max_length=200)
    llx: float
    lly: float
    width: float = Field(gt=0, le=1_000_000)
    height: float = Field(gt=0, le=1_000_000)


class DrawingShapeInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    kind: Literal["area", "line", "text", "picture"]
    paths: list[list[float]] = Field(min_length=1, max_length=2000)
    fill: str | None = Field(default=None, max_length=16)
    line: str | None = Field(default=None, max_length=16)
    text: str | None = Field(default=None, max_length=400)
    font: float | None = Field(default=None, ge=0)
    turn: int | None = None
    layer: str | None = Field(default=None, max_length=80)
    hidden: bool | None = None


class DrawingDieInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[str] = Field(min_length=1, max_length=200)
    dx: float = 0.0
    dy: float = 0.0


class DrawingScaleInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: str | None = Field(default=None, max_length=64)
    width_um: float = Field(gt=0, le=1_000_000)
    height_um: float = Field(gt=0, le=1_000_000)


class TopDrawingInput(BaseModel):
    """Source drawing under a TOP plan: shapes as drawn plus what people said each one is."""

    model_config = ConfigDict(extra="forbid")
    v: Literal[1]
    source: str = Field(max_length=260)
    page: str = Field(max_length=200)
    width: float
    height: float
    shapes: list[DrawingShapeInput] = Field(max_length=6000)
    roles: dict[str, Literal["macro", "pad", "block", "hide"]] = Field(default_factory=dict, max_length=6000)
    die: DrawingDieInput | None = None
    scale: DrawingScaleInput | None = None


class SaveTopFloorplanPlanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan_id: UUID | None = None
    base_fp_version_id: UUID | None = None
    title: str = Field(min_length=1, max_length=200)
    note: str = Field(default="", max_length=2000)
    die_width_um: float = Field(gt=0, le=1_000_000)
    die_height_um: float = Field(gt=0, le=1_000_000)
    die_polygon: list[tuple[float, float]] | None = Field(default=None, max_length=256)
    target_util_pct: float = Field(default=70.0, ge=1.0, le=100.0)
    subblocks: list[TopSubblockEntryInput] = Field(default_factory=list, max_length=500)
    bus_links: list[TopBusLink] = Field(default_factory=list, max_length=2000)
    top_pins: list[PinMarker] = Field(default_factory=list, max_length=1000)
    pads: list[TopPadInput] = Field(default_factory=list, max_length=2000)
    drawing: TopDrawingInput | None = None
    keep_drawing: bool = False
    """The client has not loaded the saved drawing: carry it over from the previous version."""

    @field_validator("bus_links", mode="before")
    @classmethod
    def _drop_legacy_bus_links(cls, value: Any) -> Any:
        return drop_legacy_top_bus_links(value)


class ExportTopVisioInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: SaveTopFloorplanPlanInput
    options: TopVisioExportOptions = Field(default_factory=TopVisioExportOptions)
    routed_buses: list[VisioRoutedBusInput] = Field(default_factory=list, max_length=2000)
    internal_macros: dict[str, list[VisioInternalMacroInput]] = Field(default_factory=dict)
