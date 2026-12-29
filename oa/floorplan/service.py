"""OA Floorplan Review domain service: versions, metrics join, checklist, Designer sandbox, Confluence."""
from __future__ import annotations

from array import array
import base64
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import csv
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import gzip
from hashlib import sha256
import io
import json
from math import hypot, isfinite
import os
import re
import struct
import sys
import threading
import time
from typing import Annotated, Any, Literal, Sequence
from uuid import UUID, uuid4
import zlib

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.csv_input import _unpack as unpack_area_csv_bytes
from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.sanity_common import ReviewError
from common.area_power.jsonutil import digest
from common.area_power.layered_csv import load_base_upload
from common.area_power.tracking import is_project_top_block
from common.design_steps import (
    catalog_series_key,
    design_stages_match,
    design_step_order,
    is_internal_pack_view_name,
    is_vector_master_view_name,
    normalize_eco_stage,
    scoped_view_name,
    strip_step_view_prefix,
)
from common.circuit import extract_cone, list_instance_pins, list_net_endpoints, query_macro_dataflow, query_macro_placement_anchors, query_netlist_flylines
from common.circuit.storage_keys import NETLIST_INDEX_VIEW
from oa.circuit.service import load_circuit_bundle, search_circuit
from common.floorplan import (
    CELL_NAME_KIND_BY_CODE,
    CELL_NAME_KIND_TO_MASK,
    CELL_NAME_PACK_HEADER_SIZE,
    ConfluenceAttachment,
    ConfluenceCreateRequest,
    DatapathFlow,
    FloorplanScene,
    MacroOverride,
    NET_ROUTE_CODEC_RAW,
    NET_ROUTE_CODEC_ZLIB,
    NET_ROUTE_PACK_HEADER_SIZE,
    NET_ROUTE_TAG_ADDED,
    NET_ROUTE_TAG_MODIFIED_NEW,
    NET_ROUTE_TAG_MODIFIED_OLD,
    NET_ROUTE_TAG_NORMAL,
    NET_ROUTE_TAG_REMOVED,
    Orient,
    PinMarker,
    ReviewPin,
    TopBusLink,
    TopVisioExportOptions,
    TopVisioParseRequest,
    VisioInternalMacroInput,
    VisioRoutedBusInput,
    VisioVsdxError,
    export_top_plan_to_vsdx,
    parse_vsdx_for_top_plan,
    bitset_or_bytes,
    bitset_slice_all_dead,
    bitset_slice_any_set,
    build_confluence_storage_xhtml,
    chunk_flat_offsets,
    combine_overlay_tombstones,
    drop_legacy_top_bus_links,
    build_standalone_review_html,
    check_placement_collisions,
    decode_cell_name_index_artifact,
    decode_net_route_chunk,
    decode_net_route_chunk_into_arrays,
    decode_net_route_index_artifact,
    decode_net_route_tombstone_artifact,
    decompress_net_route_chunk_raw,
    dequantize_coord_u16,
    diff_net_route_indices,
    diff_net_routes_from_chunks,
    export_delta_csv,
    export_icc2_tcl,
    export_innovus_tcl,
    is_macro_modified,
    pack_net_route_render_binary,
    parse_confluence_parent_config,
    quantize_coord_u16,
    read_cas_chunk_bytes,
    read_visio_drawing,
    reject_raw_def_or_lef,
    render_scene_png,
    render_scene_svg,
    search_cell_name_blocks,
    select_cell_name_blocks_for_query,
    select_chunks_for_bbox,
    select_chunks_for_nets,
    select_chunks_for_prefix,
)
from common.floorplan.artifact_store import insert_design_artifact_row
from common.floorplan.cas_delta import (
    is_cas_delta_bytes,
    is_cas_delta_metadata,
    resolve_cas_artifact_bytes,
    resolve_cas_artifacts_batch,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.net_route_pack import (
    build_rust_layer_meta_for_unified,
    prepare_rust_chunk_payload,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    has_temp_artifacts_for_scope,
    is_temp_fallback_enabled,
    should_write_temp_fallback,
    temp_get_artifact,
    temp_list_version_artifacts,
)
from oa.integration.corporate_confluence import create_confluence_publisher
from .preset_store import (
    sanitize_ahb_sram_list,
    sanitize_checklist_views,
    sanitize_custom_views,
    summarize_reusable_settings,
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


class UploadWebAttachmentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artifact_kind: str = Field(default="screenshot", max_length=40)
    view_name: str = Field(min_length=1, max_length=120)
    title: str = Field(default="", max_length=240)
    caption: str = Field(default="", max_length=1000)
    filename: str = Field(min_length=1, max_length=255)
    mime_type: Literal["image/png", "image/webp", "image/jpeg", "image/svg+xml"] = "image/png"
    content_base64: str = Field(min_length=4, max_length=24_000_000)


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


_INTERNAL_PACK_VIEW_REGEX = (
    r"^(?:[^:]+:)?(cell_pack|cell_name_pack|pin_pack|pmk_pack|cts_pack|routing_pack|scan_pack|net_route_pack|circuit_netlist_pack|circuit_sdc_pack|cas_chunk):"
)


def _load_checklist_template(service: Any, conn: Any, project_id: UUID) -> dict[str, Any]:
    rows = service.db.records(conn, "fp_checklist_template", project_id=project_id, latest=True, limit=1)
    if rows:
        p = rows[0]["payload"]
        out: dict[str, Any] = {
            "top_items": list(p.get("top_items") or DEFAULT_TOP_CHECKLIST),
            "subblock_items": list(p.get("subblock_items") or DEFAULT_SUBBLOCK_CHECKLIST),
        }
        if isinstance(p.get("copied_from"), dict):
            out["copied_from"] = p["copied_from"]
        return out
    return {
        "top_items": [dict(x) for x in DEFAULT_TOP_CHECKLIST],
        "subblock_items": [dict(x) for x in DEFAULT_SUBBLOCK_CHECKLIST],
    }


_MAX_FLOORPLAN_METRICS_DEPTH = 4
_MAX_FLOORPLAN_METRICS_INSTANCES = 1000
_DRIVE_BIN_KEYS = (
    "D0P5",
    "D0P7",
    "D1",
    "D2",
    "D3",
    "D4",
    "D5",
    "D6",
    "D7",
    "D8",
    "D10",
    "D12",
    "D14",
    "D16",
    "other",
)
_DRIVE_SUB1X_KEYS = ("D0P5", "D0P7")
_DRIVE_D1_D3_KEYS = ("D1", "D2", "D3")
_DRIVE_D4_PLUS_KEYS = ("D4", "D5", "D6", "D7", "D8", "D10", "D12", "D14", "D16")
_FLOORPLAN_CSV_AREA_KEYS = (
    "total_area",
    "logic_area",
    "sram_area",
    "cts_area",
    "cts_area_pct",
    "io_area",
    "others_area",
    "total_cells",
    "sram_cells",
)
_FLOORPLAN_CSV_VTH_KEYS = (
    "vt_slvt_pct",
    "vt_lvt_pct",
    "vt_rvt_pct",
    "vt_hvt_pct",
    "vt_slvt_llp_pct",
    "vt_lvt_llp_pct",
    "vt_rvt_llp_pct",
    "vt_hvt_llp_pct",
)
_FLOORPLAN_CSV_DRIVE_KEYS = tuple(f"drv_{k}_pct" for k in _DRIVE_BIN_KEYS) + (
    "drv_sub1x_pct",
    "drv_d1_d3_pct",
    "drv_d4_plus_pct",
)
_FLOORPLAN_CSV_POWER_KEYS = (
    "pwr_all_internal_mw",
    "pwr_all_switching_mw",
    "pwr_all_leakage_mw",
    "pwr_all_total_mw",
    "pwr_logic_total_mw",
    "pwr_sram_total_mw",
    "pwr_io_total_mw",
    "pwr_others_total_mw",
)
_FLOORPLAN_CSV_PCT_KEYS = frozenset(("cts_area_pct",) + _FLOORPLAN_CSV_VTH_KEYS + _FLOORPLAN_CSV_DRIVE_KEYS)
_FLOORPLAN_CSV_METRIC_KEYS = _FLOORPLAN_CSV_AREA_KEYS + _FLOORPLAN_CSV_VTH_KEYS + _FLOORPLAN_CSV_DRIVE_KEYS + _FLOORPLAN_CSV_POWER_KEYS


def _sum_drive_group_pct(src: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    total = Decimal(0)
    found = False
    for k in keys:
        raw = src.get(f"drv_{k}_pct")
        if raw is None:
            continue
        s = str(raw).strip()
        if not s:
            continue
        try:
            val = Decimal(s)
        except InvalidOperation:
            continue
        if val.is_finite():
            total += val
            found = True
    if not found:
        return None
    if total < 0:
        total = Decimal(0)
    elif total > 100:
        total = Decimal(100)
    return "0" if total == 0 else format(total.normalize(), "f")


def _read_area_csv_hierarchy_metrics(
    area_row: dict[str, Any],
    max_uncompressed_bytes: int,
    fallback_root_path: str,
) -> tuple[str | None, list[tuple[str, str, int, dict[str, Any]]]]:
    """Stream-extract Area/Vth/Drive metrics per hierarchy node (depth 1..4) from stored Area CSV."""
    csv_gzip = area_row.get("csv_gzip")
    if not csv_gzip:
        return (fallback_root_path or None), []
    original, _ = unpack_area_csv_bytes(bytes(csv_gzip), max_uncompressed_bytes)
    orig_len = area_row.get("original_byte_length")
    orig_sha = area_row.get("original_sha256")
    if orig_len is not None and len(original) != int(orig_len):
        raise DomainError("Stored upload no longer matches validated snapshot", code="stored_upload_mismatch")
    if orig_sha is not None and sha256(original).digest() != bytes(orig_sha):
        raise DomainError("Stored upload no longer matches validated snapshot", code="stored_upload_mismatch")

    reader = csv.reader(io.StringIO(original.decode("utf-8-sig"), newline=""), strict=True)
    header = next(reader, None)
    if not header:
        return (fallback_root_path or None), []
    col_idx = {name: i for i, name in enumerate(header)}
    hier_idx = col_idx.get("hier_name")
    level_idx = col_idx.get("level")
    if hier_idx is None or level_idx is None:
        return (fallback_root_path or None), []

    contract_meta = (area_row.get("input_contract") or {}).get("metadata")
    sep = str((contract_meta or {}).get("hierarchy_separator") or "/") if isinstance(contract_meta, dict) else "/"
    if not sep:
        sep = "/"

    metric_cols = [(k, col_idx[k]) for k in _FLOORPLAN_CSV_METRIC_KEYS if k in col_idx]
    csv_root_path = ""
    collected: list[tuple[int, int, float, str, dict[str, Any]]] = []
    for row_idx, row in enumerate(reader):
        if len(row) <= max(hier_idx, level_idx):
            continue
        raw_path = row[hier_idx].strip()
        if not raw_path:
            continue
        try:
            depth = int(row[level_idx].strip())
        except (ValueError, TypeError):
            continue
        if depth == 0:
            if not csv_root_path:
                csv_root_path = raw_path
            continue
        if depth < 1 or depth > _MAX_FLOORPLAN_METRICS_DEPTH:
            continue
        src: dict[str, Any] = {}
        row_len = len(row)
        for key, idx in metric_cols:
            if idx < row_len:
                val = row[idx].strip()
                if val != "":
                    src[key] = val
        logic_val: float | None = None
        if "logic_area" in src:
            try:
                logic_val = float(src["logic_area"])
            except (ValueError, TypeError):
                logic_val = None
        if logic_val is not None and logic_val <= 0.0:
            for pk in _FLOORPLAN_CSV_PCT_KEYS:
                src.pop(pk, None)
        sort_area = 0.0
        if logic_val is not None and isfinite(logic_val) and logic_val > 0.0:
            sort_area = logic_val
        elif "total_area" in src:
            try:
                tv = float(src["total_area"])
                if isfinite(tv) and tv > 0.0:
                    sort_area = tv
            except (ValueError, TypeError):
                pass
        collected.append((row_idx, depth, sort_area, raw_path, src))

    if len(collected) > _MAX_FLOORPLAN_METRICS_INSTANCES:
        # Keep all shallow modules first (depth 1, then depth 2, ...), breaking ties by largest area,
        # then restore original CSV hierarchy order for dropdown readability.
        collected.sort(key=lambda item: (item[1], -item[2], item[0]))
        collected = collected[:_MAX_FLOORPLAN_METRICS_INSTANCES]
        collected.sort(key=lambda item: item[0])

    root_prefix = csv_root_path or fallback_root_path
    root_prefix_sep = (root_prefix + sep) if root_prefix else ""
    out: list[tuple[str, str, int, dict[str, Any]]] = []
    for _row_idx, depth, _sort_area, raw_path, src in collected:
        rel_raw = raw_path[len(root_prefix_sep):] if (root_prefix_sep and raw_path.startswith(root_prefix_sep)) else raw_path
        rel_path = "/".join(rel_raw.split(sep)) if sep != "/" else rel_raw
        rel_path = rel_path.strip("/")
        if not rel_path:
            continue
        leaf_name = rel_path.rsplit("/", 1)[-1]
        out.append((rel_path, leaf_name, depth, src))
    return (root_prefix or None), out


def _read_power_layer_by_path(
    power_row: dict[str, Any],
    max_uncompressed_bytes: int,
    root_prefix: str,
    *,
    base_data: bytes | None = None,
) -> dict[str, dict[str, Any]]:
    """Stream-extract Power columns per normalized relative path from a 26-col power_layer CSV."""
    csv_gzip = power_row.get("csv_gzip")
    if not csv_gzip:
        return {}
    original, _ = unpack_area_csv_bytes(bytes(csv_gzip), max_uncompressed_bytes, base_data=base_data)
    reader = csv.reader(io.StringIO(original.decode("utf-8-sig"), newline=""), strict=True)
    header = next(reader, None)
    if not header:
        return {}
    col_idx = {name: i for i, name in enumerate(header)}
    hier_idx = col_idx.get("hier_name")
    level_idx = col_idx.get("level")
    if hier_idx is None:
        return {}
    power_cols = [(k, col_idx[k]) for k in _FLOORPLAN_CSV_POWER_KEYS if k in col_idx]
    if not power_cols:
        return {}
    contract_meta = (power_row.get("input_contract") or {}).get("metadata")
    sep = str((contract_meta or {}).get("hierarchy_separator") or "/") if isinstance(contract_meta, dict) else "/"
    if not sep:
        sep = "/"
    csv_root = root_prefix
    out: dict[str, dict[str, Any]] = {}
    for row in reader:
        if len(row) <= hier_idx:
            continue
        raw_path = row[hier_idx].strip()
        if not raw_path:
            continue
        if level_idx is not None and len(row) > level_idx:
            try:
                depth = int(row[level_idx].strip())
            except (ValueError, TypeError):
                continue
            if depth == 0:
                if not csv_root:
                    csv_root = raw_path
                continue
            if depth < 1 or depth > _MAX_FLOORPLAN_METRICS_DEPTH:
                continue
        prefix_sep = (csv_root + sep) if csv_root else ""
        rel_raw = raw_path[len(prefix_sep):] if (prefix_sep and raw_path.startswith(prefix_sep)) else raw_path
        rel_path = ("/".join(rel_raw.split(sep)) if sep != "/" else rel_raw).strip("/")
        if not rel_path:
            continue
        vals: dict[str, Any] = {}
        row_len = len(row)
        for key, idx in power_cols:
            if idx < row_len:
                val = row[idx].strip()
                if val != "":
                    vals[key] = val
        if vals:
            out[rel_path] = vals
    return out


_FP_UPLOAD_METRICS_LOCK = threading.Lock()
_FP_UPLOAD_METRICS_CACHE: OrderedDict[tuple[str, str, str], tuple[str | None, list[tuple[str, str, int, dict[str, Any]]], bool]] = OrderedDict()
_FP_UPLOAD_METRICS_MAX_ITEMS = 8


def _upload_sha_hex(upload_row: dict[str, Any]) -> str:
    val = upload_row.get("original_sha256")
    if isinstance(val, (bytes, bytearray, memoryview)):
        return bytes(val).hex()
    return str(val or "")


def _extract_upload_metrics(
    service: Any,
    conn: Any,
    upload_row: dict[str, Any] | None,
    unit_area: float | None = None,
    *,
    fp_design_stage: str | None = None,
    fallback_block_latest: bool = False,
) -> dict[str, Any] | None:
    if not upload_row:
        return None
    root_summary = upload_row.get("root_summary") or {}
    root_metrics = root_summary.get("metrics") or {}
    fallback_root_path = str(root_summary.get("hier_name") or "").strip()

    def _pick(src: dict[str, Any]) -> dict[str, Any]:
        tot_area = src.get("total_area")
        logic_area = src.get("logic_area")
        cts_area = src.get("cts_area")
        cts_area_pct = src.get("cts_area_pct")
        if cts_area_pct is None and cts_area is not None and logic_area is not None:
            try:
                la = float(logic_area)
                ca = float(cts_area)
                if la > 0.0 and isfinite(la) and isfinite(ca):
                    cts_area_pct = round(100.0 * ca / la, 2)
            except (ValueError, TypeError):
                cts_area_pct = None
        gc = None
        if unit_area and unit_area > 0 and logic_area is not None:
            try:
                gc = round(float(logic_area) / unit_area)
            except (ValueError, TypeError):
                gc = None
        drv_sub1x = src.get("drv_sub1x_pct")
        if drv_sub1x is None:
            drv_sub1x = _sum_drive_group_pct(src, _DRIVE_SUB1X_KEYS)
        drv_d1_d3 = src.get("drv_d1_d3_pct")
        if drv_d1_d3 is None:
            drv_d1_d3 = _sum_drive_group_pct(src, _DRIVE_D1_D3_KEYS)
        drv_d4_plus = src.get("drv_d4_plus_pct")
        if drv_d4_plus is None:
            drv_d4_plus = _sum_drive_group_pct(src, _DRIVE_D4_PLUS_KEYS)
        return {
            "area": {
                "total_area": tot_area,
                "logic_area": logic_area,
                "sram_area": src.get("sram_area"),
                "cts_area": cts_area,
                "cts_area_pct": cts_area_pct,
                "io_area": src.get("io_area"),
                "others_area": src.get("others_area"),
                "total_cells": src.get("total_cells"),
                "sram_cells": src.get("sram_cells"),
                "gate_count": gc,
            },
            "vth": {
                "vt_slvt_pct": src.get("vt_slvt_pct"),
                "vt_lvt_pct": src.get("vt_lvt_pct"),
                "vt_rvt_pct": src.get("vt_rvt_pct"),
                "vt_hvt_pct": src.get("vt_hvt_pct"),
                "vt_slvt_llp_pct": src.get("vt_slvt_llp_pct"),
                "vt_lvt_llp_pct": src.get("vt_lvt_llp_pct"),
                "vt_rvt_llp_pct": src.get("vt_rvt_llp_pct"),
                "vt_hvt_llp_pct": src.get("vt_hvt_llp_pct"),
            },
            "drive": {
                "drv_sub1x_pct": drv_sub1x,
                "drv_d1_d3_pct": drv_d1_d3,
                "drv_d4_plus_pct": drv_d4_plus,
                "bins": {
                    k: src.get(f"drv_{k}_pct")
                    for k in _DRIVE_BIN_KEYS
                    if src.get(f"drv_{k}_pct") is not None
                },
            },
            "power": {
                "total_mw": src.get("pwr_all_total_mw"),
                "internal_mw": src.get("pwr_all_internal_mw"),
                "switching_mw": src.get("pwr_all_switching_mw"),
                "leakage_mw": src.get("pwr_all_leakage_mw"),
                "logic_mw": src.get("pwr_logic_total_mw"),
                "sram_mw": src.get("pwr_sram_total_mw"),
                "io_mw": src.get("pwr_io_total_mw"),
                "others_mw": src.get("pwr_others_total_mw"),
            },
        }

    resolved_root_path: str | None = fallback_root_path or None
    hierarchy_items: list[dict[str, Any]] = []
    has_power = root_metrics.get("pwr_all_total_mw") is not None
    schema = getattr(getattr(getattr(service, "db", None), "raw", None), "settings", None)
    schema_name = str(getattr(schema, "db_schema", "") or "")
    sha_hex = _upload_sha_hex(upload_row)
    cache_key = (schema_name, str(upload_row["id"]), sha_hex) if sha_hex else None
    cached_entry = None
    if cache_key is not None:
        with _FP_UPLOAD_METRICS_LOCK:
            cached_entry = _FP_UPLOAD_METRICS_CACHE.get(cache_key)
            if cached_entry is not None:
                _FP_UPLOAD_METRICS_CACHE.move_to_end(cache_key)
    try:
        if cached_entry is not None:
            resolved_root_path, merged_rows, cached_has_power = cached_entry
            if cached_has_power:
                has_power = True
        else:
            merged_rows: list[tuple[str, str, int, dict[str, Any]]] = []
            parsed_has_power = False
            blob_row = service.db.upload(conn, upload_row["id"], include_blob=True)
            layered = is_layered_needed(blob_row)
            area_row = load_base_upload(service.db, conn, blob_row) if layered else blob_row
            if area_row is not None:
                resolved_root_path, parsed_rows = _read_area_csv_hierarchy_metrics(
                    area_row,
                    service.db.raw.settings.max_uncompressed_bytes,
                    fallback_root_path,
                )
                power_by_path: dict[str, dict[str, Any]] = {}
                if layered:
                    power_by_path = _read_power_layer_by_path(
                        blob_row,
                        service.db.raw.settings.max_uncompressed_bytes,
                        resolved_root_path or fallback_root_path,
                        base_data=bytes(area_row["csv_gzip"]) if area_row.get("csv_gzip") else None,
                    )
                    if power_by_path:
                        parsed_has_power = True
                for rel_path, leaf_name, depth, m in parsed_rows:
                    merged = {**m, **power_by_path[rel_path]} if rel_path in power_by_path else m
                    if merged.get("pwr_all_total_mw") is not None:
                        parsed_has_power = True
                    merged_rows.append((rel_path, leaf_name, depth, merged))
                if parsed_has_power:
                    has_power = True
                if cache_key is not None:
                    with _FP_UPLOAD_METRICS_LOCK:
                        _FP_UPLOAD_METRICS_CACHE[cache_key] = (resolved_root_path, merged_rows, parsed_has_power)
                        _FP_UPLOAD_METRICS_CACHE.move_to_end(cache_key)
                        while len(_FP_UPLOAD_METRICS_CACHE) > _FP_UPLOAD_METRICS_MAX_ITEMS:
                            _FP_UPLOAD_METRICS_CACHE.popitem(last=False)
        for rel_path, leaf_name, depth, merged in merged_rows:
            hierarchy_items.append({
                "path": rel_path,
                "name": leaf_name,
                "depth": depth,
                **_pick(merged),
            })
    except Exception:
        hierarchy_items = []

    u_meta = (upload_row.get("input_contract") or {}).get("metadata") if isinstance(upload_row.get("input_contract"), dict) else None
    area_design_stage = str(u_meta.get("design_stage") or "").strip() if isinstance(u_meta, dict) else ""
    stage_mismatch = bool(
        (fp_design_stage and area_design_stage and not design_stages_match(area_design_stage, fp_design_stage))
        or fallback_block_latest
    )

    return {
        "upload_id": str(upload_row["id"]),
        "version_id": str(upload_row["version_id"]),
        "original_filename": upload_row.get("original_filename"),
        "process_label": upload_row.get("process_label"),
        "has_power": has_power,
        "area_design_stage": area_design_stage or None,
        "fp_design_stage": fp_design_stage or None,
        "stage_mismatch": stage_mismatch,
        "fallback_block_latest": fallback_block_latest,
        "root_path": resolved_root_path,
        "root": _pick(root_metrics),
        "instances": hierarchy_items,
    }


def is_layered_needed(upload_row: dict[str, Any]) -> bool:
    contract = upload_row.get("input_contract") or {}
    return contract.get("storage_mode") == "power_layer"


def _row_stage_key(payload: dict[str, Any]) -> str | None:
    """Resolve effective stage/ECO key (`syn`..`chip_finish`, `eco00`..`eco99`, or custom `eco_num`)."""
    return normalize_eco_stage(
        payload.get("design_stage")
        or payload.get("step")
        or payload.get("eco_num")
        or payload.get("linked_eco_num")
    )


def _row_area_vid(row: dict[str, Any]) -> str:
    p = row.get("payload") or {}
    return str(p.get("area_version_id") or p.get("linked_area_version_id") or (row.get("version_id") or "")).strip()


def _normalize_scene_legacy_kinds(scene: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(scene, dict):
        return scene
    raw_macros = scene.get("macros")
    if not isinstance(raw_macros, list) or not any(isinstance(m, dict) and m.get("kind") == "ip" for m in raw_macros):
        return scene
    return {
        **scene,
        "macros": [
            ({**m, "kind": "macro"} if isinstance(m, dict) and m.get("kind") == "ip" else m)
            for m in raw_macros
        ],
    }


def _select_sibling_fp_rows(fp_row: dict[str, Any], block_fp_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return active `fp_version` rows belonging to the same progression series, ordered syn..chip_finish..ecoNN.

    - Legacy multi-step DBs (multiple active rows sharing the exact same `area_version_id`): stay scoped to that `area_version_id`.
    - Unified `eco_num` model (1 snapshot per catalog version): group across the same `(net_ver, revision, layout)` series.
    """
    active_rows = [r for r in block_fp_rows if r.get("state") != "archived"]
    p = fp_row.get("payload") or {}
    cur_avid = _row_area_vid(fp_row)
    same_avid = [r for r in active_rows if cur_avid and _row_area_vid(r) == cur_avid]
    if len(same_avid) > 1:
        candidates = same_avid
    else:
        cur_series = catalog_series_key(
            net_ver=p.get("net_ver") or p.get("linked_net_ver"),
            revision=p.get("revision") or p.get("linked_revision"),
            layout=p.get("layout") or p.get("linked_layout"),
        )
        if cur_series is not None:
            candidates = [
                r for r in active_rows
                if catalog_series_key(
                    net_ver=(r.get("payload") or {}).get("net_ver") or (r.get("payload") or {}).get("linked_net_ver"),
                    revision=(r.get("payload") or {}).get("revision") or (r.get("payload") or {}).get("linked_revision"),
                    layout=(r.get("payload") or {}).get("layout") or (r.get("payload") or {}).get("linked_layout"),
                ) == cur_series
            ]
        else:
            candidates = same_avid
    candidates = [r for r in candidates if _row_stage_key(r.get("payload") or {})]
    candidates.sort(key=lambda r: design_step_order(_row_stage_key(r.get("payload") or {})))
    return candidates


def _authorize_joined_project(
    service: Any,
    conn: Any,
    area_project_id: UUID | None,
    proj_row: dict[str, Any] | None,
) -> None:
    if area_project_id:
        if proj_row is None:
            raise DomainError("Record not found", "not_found", 404)
        cache = getattr(service.db, "_record_cache", None)
        if isinstance(cache, dict):
            cache[(id(conn), str(area_project_id))] = proj_row
        service.authorize(conn, proj_row, write=False)
    elif service.access is not None and not service.access.development:
        raise DomainError("Artifact not found.", code="not_found", status_code=404)


def _authorize_visible_batch(service: Any, conn: Any, rows: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Bulk-prefetch referenced records and filter rows through live Read RBAC identically to `_visible`."""
    if not rows:
        return []
    prefetch = getattr(service.db, "prefetch_references", None)
    if prefetch is not None:
        prefetch(conn, rows, upload=False)
    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            out.append(service.authorize(conn, row, write=False))
        except ReviewError as exc:
            if exc.code != "RESOURCE_NOT_FOUND":
                raise
        except DomainError as exc:
            if exc.code != "not_found":
                raise
    return out


def get_block_overview(service: Any) -> dict[str, Any]:
    """Newest floorplan version and version count of every block the caller can read."""
    with service.db.connect() as conn:
        rows = conn.execute(
            sql.SQL(
                "SELECT DISTINCT ON (project_id, block_id) *, "
                "count(*) OVER (PARTITION BY project_id, block_id) AS version_count "
                "FROM {} WHERE record_type = 'fp_version' AND state IS DISTINCT FROM 'archived' "
                "ORDER BY project_id, block_id, created_at DESC, id DESC"
            ).format(service.db.table("di_area_power_tracking_record"))
        ).fetchall()
        blocks = []
        for row in _authorize_visible_batch(service, conn, rows):
            p = row["payload"]
            blocks.append({
                "project_id": str(row["project_id"]),
                "block_id": str(row["block_id"]),
                "version_count": row["version_count"],
                "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
                "step": _row_stage_key(p),
                "uploaded_at": row["created_at"].isoformat() if row.get("created_at") else None,
            })
    return {"blocks": blocks}


def get_workspace_overview(service: Any, project_id: UUID, block_id: UUID | None = None, pat_status: dict | None = None) -> dict[str, Any]:
    with service.db.connect() as conn:
        schema = service.db.raw.settings.db_schema
        tr_tbl = service.db.table("di_area_power_tracking_record")
        table_ready = _artifact_table_exists(conn, schema)
        if block_id is not None:
            refs_fn = getattr(service.db, "references", None)
            if refs_fn is not None:
                refs_fn(conn, {"project_id": project_id, "block_id": block_id})
            batch_rows = conn.execute(
                sql.SQL(
                    "SELECT * FROM ("
                    "  SELECT * FROM {} WHERE id = %s AND record_type = 'project' "
                    "  UNION ALL "
                    "  SELECT * FROM {} WHERE record_type = 'fp_version' AND project_id = %s AND block_id = %s "
                    "  UNION ALL "
                    "  (SELECT DISTINCT ON (record_type, entity_id) * FROM {} "
                    "   WHERE project_id = %s AND ("
                    "     record_type IN ('fp_confluence_config', 'fp_block_settings', 'fp_checklist_template') "
                    "     OR (record_type = 'fp_review' AND block_id = %s)"
                    "   ) "
                    "   ORDER BY record_type, entity_id, revision DESC)"
                    ") AS batch ORDER BY created_at DESC, id DESC"
                ).format(tr_tbl, tr_tbl, tr_tbl),
                (project_id, project_id, block_id, project_id, block_id),
            ).fetchall()
        else:
            batch_rows = conn.execute(
                sql.SQL(
                    "SELECT * FROM ("
                    "  SELECT * FROM {} WHERE id = %s AND record_type = 'project' "
                    "  UNION ALL "
                    "  SELECT * FROM {} WHERE record_type = 'fp_version' AND project_id = %s "
                    "  UNION ALL "
                    "  (SELECT DISTINCT ON (record_type, entity_id) * FROM {} "
                    "   WHERE project_id = %s AND record_type IN "
                    "     ('fp_review', 'fp_confluence_config', 'fp_block_settings', 'fp_checklist_template') "
                    "   ORDER BY record_type, entity_id, revision DESC)"
                    ") AS batch ORDER BY created_at DESC, id DESC"
                ).format(tr_tbl, tr_tbl, tr_tbl),
                (project_id, project_id, project_id),
            ).fetchall()

        proj_raw = next((r for r in batch_rows if r.get("record_type") == "project"), None)
        if proj_raw is None:
            raise DomainError("Record not found", "not_found", 404)
        prefetch = getattr(service.db, "prefetch_references", None)
        if prefetch is not None:
            prefetch(conn, batch_rows, upload=False)
        project = service.authorize(conn, proj_raw, write=False)
        other_rows = _authorize_visible_batch(
            service,
            conn,
            [r for r in batch_rows if r.get("record_type") != "project"],
        )

        fp_rows = [r for r in other_rows if r.get("record_type") == "fp_version"]
        fp_rows.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)

        review_by_fp: dict[str, dict[str, Any]] = {}
        for rv in other_rows:
            if rv.get("record_type") == "fp_review" and rv.get("parent_id"):
                review_by_fp[str(rv["parent_id"])] = rv["payload"]

        proj_conf_rows = [r for r in other_rows if r.get("record_type") == "fp_confluence_config"][:50]
        proj_conf = next((r["payload"] for r in proj_conf_rows if r.get("block_id") is None), None)
        block_confs = {
            str(r["block_id"]): r["payload"]
            for r in proj_conf_rows
            if r.get("block_id") is not None
        }
        block_settings = {
            str(r["block_id"]): {
                "target_lvt_pct": _normalize_target_lvt_pct((r.get("payload") or {}).get("target_lvt_pct")),
            }
            for r in other_rows
            if r.get("record_type") == "fp_block_settings" and r.get("block_id") is not None
        }

        tpl_row = next((r for r in other_rows if r.get("record_type") == "fp_checklist_template"), None)
        if tpl_row is not None:
            tp = tpl_row["payload"]
            checklist_tpl: dict[str, Any] = {
                "top_items": list(tp.get("top_items") or DEFAULT_TOP_CHECKLIST),
                "subblock_items": list(tp.get("subblock_items") or DEFAULT_SUBBLOCK_CHECKLIST),
            }
            if isinstance(tp.get("copied_from"), dict):
                checklist_tpl["copied_from"] = tp["copied_from"]
        else:
            checklist_tpl = {
                "top_items": [dict(x) for x in DEFAULT_TOP_CHECKLIST],
                "subblock_items": [dict(x) for x in DEFAULT_SUBBLOCK_CHECKLIST],
            }
        block_uploads = service.db.uploads(conn, project_id=project_id, **({"block_id": block_id} if block_id else {}), state="ready", limit=100)

        versions_out = []
        for row in fp_rows:
            if row.get("state") == "archived":
                continue
            p = row["payload"]
            rev = review_by_fp.get(str(row["id"])) or {}
            pins = rev.get("review_pins") or []
            action_open = sum(1 for pin in pins if pin.get("severity") == "ACTION" and not pin.get("resolved"))
            versions_out.append({
                "id": str(row["id"]),
                "project_id": str(row["project_id"]),
                "block_id": str(row["block_id"]),
                "fp_ver": p.get("fp_ver") or "",
                "prev_fp_ver": p.get("prev_fp_ver"),
                "step": _row_stage_key(p),
                "design_stage": p.get("design_stage") or _row_stage_key(p),
                "tool_name": p.get("tool_name"),
                "area_version_id": p.get("area_version_id") or p.get("linked_area_version_id") or (str(row["version_id"]) if row.get("version_id") else None),
                "native_version_id": p.get("native_version_id"),
                "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
                "revision": p.get("revision") or p.get("linked_revision"),
                "layout": p.get("layout") or p.get("linked_layout"),
                "eco_num": p.get("eco_num") or p.get("linked_eco_num"),
                "scope_kind": p.get("scope_kind") or "subblock",
                "title": p.get("title") or p.get("fp_ver") or "",
                "design_name": p.get("design_name") or "",
                "master_artifact_id": p.get("master_artifact_id"),
                "linked_net_ver": p.get("linked_net_ver") or p.get("net_ver"),
                "linked_revision": p.get("linked_revision") or p.get("revision"),
                "linked_layout": p.get("linked_layout") or p.get("layout"),
                "linked_eco_num": p.get("linked_eco_num") or p.get("eco_num"),
                "linked_area_upload_id": p.get("linked_area_upload_id"),
                "stats": p.get("stats") or {},
                "step_kpi": p.get("step_kpi"),
                "has_cell_pack": bool(p.get("cell_pack")),
                "has_cell_name_pack": bool(p.get("cell_name_pack")),
                "has_pin_pack": bool(p.get("pin_pack")),
                "has_pmk_pack": bool(p.get("pmk_pack")),
                "has_cts_pack": bool(p.get("cts_pack")),
                "has_routing_pack": bool(p.get("routing_pack")),
                "has_scan_pack": bool(p.get("scan_pack")),
                "has_net_route_pack": bool(p.get("net_route_pack")),
                "has_connectivity_pack": bool(p.get("connectivity_pack")),
                "overall_verdict": rev.get("overall_verdict") or "PENDING",
                "open_action_pins": action_open,
                "created_at": row.get("created_at"),
                "updated_at": row.get("updated_at"),
            })

        return {
            "project_id": str(project["id"]),
            "project_name": (project.get("payload") or {}).get("name") or "",
            "artifact_table_ready": table_ready or is_temp_fallback_enabled(),
            "storage_mode": "di_design_artifact" if table_ready else ("temp_tracking_fallback" if is_temp_fallback_enabled() else "unavailable"),  # [TEMP_ARTIFACT_FALLBACK]
            "versions": versions_out,
            "checklist_template": checklist_tpl,
            "project_confluence": proj_conf or {"space_key": "", "parent_page_id": "", "raw_url": ""},
            "block_confluence": block_confs,
            "block_settings": block_settings,
            "available_area_uploads": [
                {
                    "id": str(u["id"]),
                    "block_id": str(u["block_id"]),
                    "version_id": str(u["version_id"]),
                    "original_filename": u.get("original_filename") or "",
                    "process_label": u.get("process_label") or "",
                    "design_stage": ((u.get("input_contract") or {}).get("metadata") or {}).get("design_stage") if isinstance(u.get("input_contract"), dict) else None,
                    "step": normalize_eco_stage(
                        (((u.get("input_contract") or {}).get("metadata") or {}).get("eco_num")
                         or ((u.get("input_contract") or {}).get("metadata") or {}).get("design_stage"))
                        if isinstance(u.get("input_contract"), dict) else None
                    ),
                    "created_at": u.get("created_at"),
                }
                for u in block_uploads
            ],
            "confluence_pat": pat_status or {"registered": False, "revision": 0, "updated_at": None},
        }


def get_version_detail(
    service: Any,
    fp_version_id: UUID,
    *,
    compare_fp_version_id: UUID | None = None,
    area_upload_id: UUID | None = None,
    unit_area: float | None = None,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        p = fp_row["payload"]
        table_ready = _artifact_table_exists(conn, schema)

        scene: dict[str, Any] | None = None
        attachments: list[dict[str, Any]] = []
        step = p.get("design_stage") or p.get("step")
        version_tag = p.get("artifact_version_id") or f"fp:{p['fp_ver']}"
        art_rows: list[dict[str, Any]] = []
        if table_ready and not should_write_temp_fallback(True):
            if step:
                art_rows = list(
                    conn.execute(
                        sql.SQL(
                            "SELECT id, artifact_kind, design_stage, view_name, title, caption, mime_type, "
                            "width_px, height_px, byte_length, metadata, created_at "
                            "FROM {} WHERE project_id=%s AND block_id=%s AND version_id=%s "
                            "AND design_stage=%s AND state='active' "
                            "AND btrim(COALESCE(view_name, '')) !~ %s "
                            "ORDER BY created_at DESC"
                        ).format(tbl),
                        (p["native_project_id"], p["native_block_id"], version_tag, step, _INTERNAL_PACK_VIEW_REGEX),
                    ).fetchall()
                )
            else:
                art_rows = list(
                    conn.execute(
                        sql.SQL(
                            "SELECT id, artifact_kind, design_stage, view_name, title, caption, mime_type, "
                            "width_px, height_px, byte_length, metadata, created_at "
                            "FROM {} WHERE project_id=%s AND block_id=%s AND version_id=%s AND state='active' "
                            "AND btrim(COALESCE(view_name, '')) !~ %s "
                            "ORDER BY created_at DESC"
                        ).format(tbl),
                        (p["native_project_id"], p["native_block_id"], version_tag, _INTERNAL_PACK_VIEW_REGEX),
                    ).fetchall()
                )
        # [TEMP_ARTIFACT_FALLBACK] Skip scanning temp fallback table when di_design_artifact is active and no temp rows exist
        need_temp_scan = (
            not (table_ready and not should_write_temp_fallback(True))
            or has_temp_artifacts_for_scope(
                conn,
                schema,
                area_project_id=fp_row["project_id"],
                area_block_id=fp_row["block_id"],
            )
        )
        if need_temp_scan:
            seen_ids = {str(r["id"]) for r in art_rows}
            for tmp_row in temp_list_version_artifacts(
                conn,
                schema,
                native_project_id=p["native_project_id"],
                native_block_id=p["native_block_id"],
                version_tag=version_tag,
                design_stage=step,
                area_project_id=fp_row["project_id"],
                area_block_id=fp_row["block_id"],
                exclude_internal_packs=True,
            ):
                if str(tmp_row["id"]) not in seen_ids:
                    art_rows.append(tmp_row)

        for a in art_rows:
            vname = str(a.get("view_name") or "")
            if is_internal_pack_view_name(vname):
                continue
            if a["artifact_kind"] == "floorplan" and is_vector_master_view_name(vname, step) and scene is None:
                scene = a["metadata"]
            else:
                display_vname = strip_step_view_prefix(step, vname)
                attachments.append({
                    "id": str(a["id"]),
                    "artifact_kind": a["artifact_kind"],
                    "view_name": display_vname,
                    "title": a["title"] or display_vname or "",
                    "caption": a["caption"] or "",
                    "mime_type": a["mime_type"],
                    "byte_length": a["byte_length"],
                    "created_at": a["created_at"],
                })

        # Compare Floorplan version scene & summary if requested
        compare_scene: dict[str, Any] | None = None
        compare_fp_version: dict[str, Any] | None = None
        if compare_fp_version_id:
            cmp_row = service.db.record(conn, compare_fp_version_id, kind="fp_version")
            cp = cmp_row["payload"]
            cmp_rev_rows = service.db.records(conn, "fp_review", parent_id=compare_fp_version_id, latest=True, limit=1)
            cmp_rev = cmp_rev_rows[0]["payload"] if cmp_rev_rows else {}
            compare_fp_version = {
                "id": str(cmp_row["id"]),
                "project_id": str(cmp_row["project_id"]),
                "block_id": str(cmp_row["block_id"]),
                "fp_ver": cp.get("fp_ver") or "",
                "step": _row_stage_key(cp),
                "design_stage": cp.get("design_stage") or _row_stage_key(cp),
                "tool_name": cp.get("tool_name"),
                "net_ver": cp.get("net_ver") or cp.get("linked_net_ver"),
                "revision": cp.get("revision") or cp.get("linked_revision"),
                "layout": cp.get("layout") or cp.get("linked_layout"),
                "eco_num": cp.get("eco_num") or cp.get("linked_eco_num"),
                "scope_kind": cp.get("scope_kind") or "subblock",
                "title": cp.get("title") or cp.get("fp_ver") or "",
                "design_name": cp.get("design_name") or "",
                "stats": cp.get("stats") or {},
                "step_kpi": cp.get("step_kpi"),
                "cell_pack": cp.get("cell_pack"),
                "cell_name_pack": cp.get("cell_name_pack"),
                "pin_pack": cp.get("pin_pack"),
                "pmk_pack": cp.get("pmk_pack"),
                "cts_pack": cp.get("cts_pack"),
                "routing_pack": cp.get("routing_pack"),
                "scan_pack": cp.get("scan_pack"),
                "net_route_pack": cp.get("net_route_pack"),
                "connectivity_pack": cp.get("connectivity_pack"),
                "overall_verdict": cmp_rev.get("overall_verdict") or "PENDING",
                "open_action_pins": sum(1 for pin in (cmp_rev.get("review_pins") or []) if pin.get("severity") == "ACTION" and not pin.get("resolved")),
            }
            if cp.get("master_artifact_id"):
                cmp_aid = UUID(str(cp["master_artifact_id"]))
                crow = conn.execute(sql.SQL("SELECT metadata FROM {} WHERE id=%s").format(tbl), (cmp_aid,)).fetchone() if table_ready else None
                if crow:
                    compare_scene = crow["metadata"]
                else:
                    # [TEMP_ARTIFACT_FALLBACK]
                    t_cmp = temp_get_artifact(conn, schema, cmp_aid, include_bytes=False)
                    if t_cmp:
                        compare_scene = t_cmp["metadata"]

        # Load block reviews, sibling fp_versions, proposals, and publish history in 1 combined DB query.
        tr_tbl = service.db.table("di_area_power_tracking_record")
        detail_batch = conn.execute(
            sql.SQL(
                "SELECT * FROM ("
                "  SELECT * FROM {} WHERE record_type = 'fp_version' AND project_id = %s AND block_id = %s "
                "  UNION ALL "
                "  SELECT * FROM {} WHERE record_type = 'fp_confluence_publish' AND parent_id = %s "
                "  UNION ALL "
                "  (SELECT DISTINCT ON (record_type, entity_id) * FROM {} "
                "   WHERE (record_type = 'fp_review' AND project_id = %s AND block_id = %s) "
                "      OR (record_type = 'fp_proposal' AND parent_id = %s) "
                "   ORDER BY record_type, entity_id, revision DESC)"
                ") AS batch ORDER BY created_at DESC, id DESC"
            ).format(tr_tbl, tr_tbl, tr_tbl),
            (fp_row["project_id"], fp_row["block_id"], fp_version_id, fp_row["project_id"], fp_row["block_id"], fp_version_id),
        ).fetchall()
        authorized_detail = _authorize_visible_batch(service, conn, detail_batch)
        block_reviews: dict[str, dict[str, Any]] = {}
        block_fp_rows: list[dict[str, Any]] = []
        prop_rows: list[dict[str, Any]] = []
        pub_rows: list[dict[str, Any]] = []
        for row in authorized_detail:
            rtype = row.get("record_type")
            if rtype == "fp_review":
                if row.get("parent_id"):
                    block_reviews[str(row["parent_id"])] = row.get("payload") or {}
            elif rtype == "fp_version":
                block_fp_rows.append(row)
            elif rtype == "fp_proposal":
                prop_rows.append(row)
            elif rtype == "fp_confluence_publish":
                pub_rows.append(row)
        review = block_reviews.get(str(fp_version_id))
        carried_pins: list[dict[str, Any]] = []
        carried_actions: list[dict[str, Any]] = []
        carried_ahb_srams: list[dict[str, Any]] = []
        carried_user_bounds: list[dict[str, Any]] = []
        carried_user_blockages: list[dict[str, Any]] = []
        carried_views: dict[str, list[dict[str, Any]]] = {}
        carried_custom_views: list[dict[str, Any]] = []
        prev_ver_label = p.get("prev_fp_ver")
        prev_row: dict[str, Any] | None = None
        cur_stage = _row_stage_key(p)
        sib_rows = _select_sibling_fp_rows(fp_row, block_fp_rows)
        if prev_ver_label:
            prev_row = next(
                (r for r in block_fp_rows if r.get("state") != "archived" and (r.get("payload") or {}).get("fp_ver") == prev_ver_label),
                None,
            )
        else:
            prev_area_vid = p.get("previous_area_version_id")
            # 1) Explicit previous_area_version_id lineage (e.g. --previous-eco-num / --previous-revision)
            if prev_area_vid:
                prev_vid_rows = [
                    r for r in block_fp_rows
                    if r.get("state") != "archived"
                    and _row_area_vid(r) == str(prev_area_vid)
                ]
                if len(prev_vid_rows) == 1:
                    prev_row = prev_vid_rows[0]
                elif len(prev_vid_rows) > 1:
                    prev_row = next(
                        (r for r in prev_vid_rows if cur_stage and _row_stage_key(r.get("payload") or {}) == cur_stage),
                        prev_vid_rows[-1],
                    )
            # 2) Immediately preceding collected stage/ECO in the same (net_ver, revision, layout) series
            if prev_row is None and cur_stage and sib_rows:
                cur_ord = design_step_order(cur_stage)
                earlier = [
                    r for r in sib_rows
                    if str(r["id"]) != str(fp_row["id"])
                    and design_step_order(_row_stage_key(r.get("payload") or {})) < cur_ord
                ]
                if earlier:
                    prev_row = earlier[-1]
            if prev_row is not None:
                prev_ver_label = (prev_row.get("payload") or {}).get("fp_ver")
        if prev_row is not None:
            prp = block_reviews.get(str(prev_row["id"]))
            if prp:
                for pin in prp.get("review_pins") or []:
                    if pin.get("severity") in ("ACTION", "WARN") and not pin.get("resolved"):
                        carried_pins.append({**pin, "carried_from_fp_ver": prev_ver_label})
                for ci in prp.get("checklist") or []:
                    if ci.get("verdict") in ("ACTION", "WARN"):
                        carried_actions.append({**ci, "carried_from_fp_ver": prev_ver_label})
                carried_ahb_srams = list(prp.get("ahb_sram_list") or [])
                carried_user_bounds = list(prp.get("user_bounds") or [])
                carried_user_blockages = list(prp.get("user_blockages") or [])
                if isinstance(prp.get("checklist_views"), dict):
                    carried_views = dict(prp["checklist_views"])
                if isinstance(prp.get("custom_views"), list):
                    carried_custom_views = list(prp["custom_views"])

        # Proposals
        prop_rows.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)
        proposals = [
            {
                "id": str(r["id"]),
                "entity_id": str(r["entity_id"]),
                "row_version": r["row_version"],
                "created_by": r.get("created_by") or "",
                "created_at": r.get("created_at"),
                "updated_at": r.get("updated_at"),
                **r["payload"],
            }
            for r in prop_rows
            if r.get("state") != "archived"
        ]

        # Sibling stages/ECOs belonging to the same (net_ver, revision, layout) series (ordered syn -> chip_finish -> eco00..eco99)
        cur_area_vid_str = _row_area_vid(fp_row)
        sibling_steps: list[dict[str, Any]] = []
        if sib_rows:
            for sr in sib_rows:
                sp = sr.get("payload") or {}
                s_stage = _row_stage_key(sp)
                if not s_stage:
                    continue
                srev = block_reviews.get(str(sr["id"])) or {}
                spins = srev.get("review_pins") or []
                sibling_steps.append({
                    "id": str(sr["id"]),
                    "step": s_stage,
                    "eco_num": sp.get("eco_num") or sp.get("linked_eco_num"),
                    "native_version_id": sp.get("native_version_id"),
                    "area_version_id": _row_area_vid(sr) or None,
                    "fp_ver": sp.get("fp_ver") or "",
                    "tool_name": sp.get("tool_name"),
                    "overall_verdict": srev.get("overall_verdict") or "PENDING",
                    "open_action_pins": sum(1 for pin in spins if pin.get("severity") == "ACTION" and not pin.get("resolved")),
                    "has_cell_pack": bool(sp.get("cell_pack")),
                    "has_cell_name_pack": bool(sp.get("cell_name_pack")),
                    "has_pin_pack": bool(sp.get("pin_pack")),
                    "has_pmk_pack": bool(sp.get("pmk_pack")),
                    "has_cts_pack": bool(sp.get("cts_pack")),
                    "has_routing_pack": bool(sp.get("routing_pack")),
                    "has_scan_pack": bool(sp.get("scan_pack")),
                    "has_net_route_pack": bool(sp.get("net_route_pack")),
                    "has_connectivity_pack": bool(sp.get("connectivity_pack")),
                    "linked_area_upload_id": sp.get("linked_area_upload_id"),
                    "step_kpi": sp.get("step_kpi"),
                    "updated_at": sr.get("updated_at") or sr.get("created_at"),
                })

        # Linked Area/Power metrics (explicit -> stage-matched in same version -> linked -> latest in version -> latest in block)
        upload_row = None
        tried_linked_upload = False
        if area_upload_id:
            try:
                upload_row = service.db.upload(conn, area_upload_id)
            except Exception:
                upload_row = None
        if upload_row is None and cur_area_vid_str:
            try:
                ver_ups = service.db.uploads(
                    conn,
                    project_id=fp_row["project_id"],
                    block_id=fp_row["block_id"],
                    version_id=UUID(cur_area_vid_str),
                    state="ready",
                    limit=50,
                )
            except Exception:
                ver_ups = []
            if ver_ups and cur_stage:
                for u in ver_ups:
                    u_meta = (u.get("input_contract") or {}).get("metadata") if isinstance(u.get("input_contract"), dict) else None
                    u_stage = u_meta.get("design_stage") if isinstance(u_meta, dict) else None
                    if u_stage and design_stages_match(u_stage, cur_stage):
                        upload_row = u
                        break
            if upload_row is None and p.get("linked_area_upload_id"):
                tried_linked_upload = True
                try:
                    upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
                except Exception:
                    upload_row = None
            if upload_row is None and ver_ups:
                upload_row = ver_ups[0]
        if upload_row is None and not tried_linked_upload and p.get("linked_area_upload_id"):
            try:
                upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
            except Exception:
                upload_row = None
        fallback_block_latest = False
        if upload_row is None:
            fallback_ups = service.db.uploads(conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1)
            upload_row = fallback_ups[0] if fallback_ups else None
            fallback_block_latest = upload_row is not None
        metrics = _extract_upload_metrics(
            service,
            conn,
            upload_row,
            unit_area=unit_area,
            fp_design_stage=cur_stage,
            fallback_block_latest=fallback_block_latest,
        )

        # Publish history
        pub_rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
        publishes = [{"id": str(r["id"]), "created_at": r.get("created_at"), "created_by": r.get("created_by"), **r["payload"]} for r in pub_rows]

        connectivity_pack = _resolve_unified_netlist_pack_summary(conn, schema, fp_row)
        if connectivity_pack is not None:
            _schedule_connectivity_prewarm(service, schema, fp_row)

        return {
            "fp_version": {"id": str(fp_row["id"]), "project_id": str(fp_row["project_id"]), "block_id": str(fp_row["block_id"]), **p},
            "scene": _normalize_scene_legacy_kinds(scene),
            "compare_scene": _normalize_scene_legacy_kinds(compare_scene),
            "compare_fp_version": compare_fp_version,
            "cell_pack": p.get("cell_pack"),
            "cell_name_pack": p.get("cell_name_pack"),
            "pin_pack": p.get("pin_pack"),
            "pmk_pack": p.get("pmk_pack"),
            "cts_pack": p.get("cts_pack"),
            "routing_pack": p.get("routing_pack"),
            "scan_pack": p.get("scan_pack"),
            "net_route_pack": p.get("net_route_pack"),
            "connectivity_pack": connectivity_pack,
            "sibling_steps": sibling_steps,
            "attachments": attachments,
            "review": review or {
                "overall_verdict": "PENDING",
                "summary_note": "",
                "checklist": [],
                "review_pins": carried_pins,
                "datapaths": [],
                "ahb_sram_list": carried_ahb_srams,
                "user_bounds": carried_user_bounds,
                "user_blockages": carried_user_blockages,
                "checklist_views": carried_views,
                "custom_views": carried_custom_views,
            },
            "carried_over": {"prev_fp_ver": prev_ver_label, "pins": carried_pins, "checklist_issues": carried_actions},
            "proposals": proposals,
            "metrics": metrics,
            "publishes": publishes,
        }


def _decompress_gzip_bounded(data: bytes, max_bytes: int = 32 * 1024 * 1024) -> bytes:
    parts: list[bytes] = []
    total = 0
    with gzip.GzipFile(fileobj=io.BytesIO(data), mode="rb") as gz:
        while True:
            chunk = gz.read(min(65536, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise DomainError("Decompressed SVG artifact exceeds size limit.", code="file_too_large", status_code=413)
            parts.append(chunk)
    return b"".join(parts)


SLICE_BATCH_MAGIC = b"DAFPSL01"
MAX_SLICE_BATCH_COUNT = 512
MAX_SLICE_BATCH_BYTES = 16 * 1024 * 1024


class ReadArtifactSlicesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slices: list[tuple[int, int]] = Field(min_length=1, max_length=MAX_SLICE_BATCH_COUNT)


class ArtifactSliceItemInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artifact_id: UUID
    slices: list[tuple[int, int]] = Field(min_length=1, max_length=MAX_SLICE_BATCH_COUNT)


class ReadMultiArtifactSlicesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[ArtifactSliceItemInput] = Field(min_length=1, max_length=128)


def _coalesce_plain_slices(
    slices: Sequence[tuple[int, int]],
    total_len: int,
    *,
    merge_gap: int = 32_768,
    max_span: int = 2_097_152,
) -> tuple[list[tuple[int, int]], list[tuple[int, int, int]]]:
    """Coalesce nearby byte slices into minimal contiguous DB read spans."""
    clamped: list[tuple[int, int]] = []
    for off, length in slices:
        if off < 0 or length <= 0:
            raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
        if off >= total_len:
            raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
        eff_len = min(length, total_len - off)
        clamped.append((off, off + eff_len))
    ordered = sorted(set(clamped))
    spans: list[tuple[int, int]] = []
    for start, end in ordered:
        if not spans:
            spans.append((start, end))
            continue
        ps, pe = spans[-1]
        if start <= pe + merge_gap and max(pe, end) - ps <= max_span:
            spans[-1] = (ps, max(pe, end))
        else:
            spans.append((start, end))
    mapping: list[tuple[int, int, int]] = []
    for start, end in clamped:
        lo, hi = 0, len(spans) - 1
        found = 0
        while lo <= hi:
            mid = (lo + hi) >> 1
            ss, se = spans[mid]
            if start < ss:
                hi = mid - 1
            elif start >= se:
                lo = mid + 1
            else:
                found = mid
                break
        mapping.append((found, start - spans[found][0], end - start))
    return [(s, e - s) for s, e in spans], mapping


def _pack_slice_batch(slices: Sequence[bytes]) -> bytes:
    header = bytearray(SLICE_BATCH_MAGIC)
    header += struct.pack("<I", len(slices))
    parts: list[bytes] = [bytes(header)]
    for blob in slices:
        parts.append(struct.pack("<I", len(blob)))
        parts.append(blob)
    return b"".join(parts)


def read_multi_artifact_slices_packed(
    service: Any,
    items: Sequence[tuple[UUID, Sequence[tuple[int, int]]]],
) -> bytes:
    """Read byte slices across 1..N artifacts in one single PostgreSQL round-trip."""
    total_slices = 0
    total_req_bytes = 0
    for _, slist in items:
        if not slist:
            raise DomainError("Empty slice list.", code="invalid_range", status_code=416)
        for off, length in slist:
            if off < 0 or length <= 0 or length > 8 * 1024 * 1024:
                raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
            total_slices += 1
            total_req_bytes += length
    if total_slices == 0 or total_slices > MAX_SLICE_BATCH_COUNT or total_req_bytes > MAX_SLICE_BATCH_BYTES:
        raise DomainError("Slice batch exceeds size limits.", code="invalid_range", status_code=416)

    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    tr_tbl = service.db.table("di_area_power_tracking_record")
    unique_ids: list[UUID] = []
    seen_ids: set[UUID] = set()
    for aid, _ in items:
        if aid not in seen_ids:
            seen_ids.add(aid)
            unique_ids.append(aid)

    with service.db.connect() as conn:
        table_meta: dict[UUID, dict[str, Any]] = {}
        if _artifact_table_exists(conn, schema):
            rows = conn.execute(
                sql.SQL(
                    "SELECT a.id, a.project_id, a.block_id, a.area_project_id, a.metadata, "
                    "octet_length(a.artifact_bytes) AS total_length, "
                    "to_jsonb(p) AS _proj_row "
                    "FROM {} a "
                    "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                    "WHERE a.id = ANY(%s) AND a.state='active'"
                ).format(tbl, tr_tbl),
                (unique_ids,),
            ).fetchall()
            for r in rows:
                table_meta[r["id"]] = r

        fallback_blobs: dict[UUID, dict[str, Any]] = {}
        missing_ids = [aid for aid in unique_ids if aid not in table_meta]
        for aid in missing_ids:
            t_row = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if not t_row or t_row.get("state") != "active":
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            fallback_blobs[aid] = t_row

        # Authorize every unique project referenced by the batch (Read RBAC, fail-closed on NULL project in SSO).
        checked_projects: set[UUID] = set()
        for aid in unique_ids:
            from_tbl = aid in table_meta
            meta = table_meta.get(aid) if from_tbl else fallback_blobs.get(aid)
            if meta is None:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            pid = meta.get("area_project_id")
            if pid:
                if pid not in checked_projects:
                    if from_tbl:
                        _authorize_joined_project(service, conn, pid, meta.get("_proj_row"))
                    else:
                        proj = service.db.record(conn, pid, kind="project")
                        service.authorize(conn, proj, write=False)
                    checked_projects.add(pid)
            elif service.access is not None and not service.access.development:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)

        # Coalesce per-item slices into minimal TOAST spans across all table-backed non-delta artifacts;
        # transparently reconstruct DAFPDLT1 delta artifacts via bounded low-RAM LRU cache.
        delta_resolved: dict[UUID, bytes] = {}
        delta_table_ids = [
            aid for aid in unique_ids if aid in table_meta and is_cas_delta_metadata(table_meta[aid].get("metadata"))
        ]
        delta_batch_keys: list[UUID] = []
        delta_batch_items: list[dict[str, Any]] = []
        if delta_table_ids:
            drows = conn.execute(
                sql.SQL("SELECT id, project_id, block_id, metadata, artifact_bytes FROM {} WHERE id = ANY(%s) AND state='active'").format(tbl),
                (delta_table_ids,),
            ).fetchall()
            for dr in drows:
                delta_batch_keys.append(dr["id"])
                delta_batch_items.append(
                    {
                        "raw_bytes": bytes(dr["artifact_bytes"]),
                        "metadata": dr.get("metadata"),
                        "artifact_id": dr["id"],
                        "project_id": str(dr.get("project_id") or ""),
                        "block_id": str(dr.get("block_id") or ""),
                        "artifact_kind": "routing",
                    }
                )
        for aid, fblob in fallback_blobs.items():
            fb_raw = bytes(fblob["artifact_bytes"])
            if is_cas_delta_bytes(fb_raw):
                delta_batch_keys.append(aid)
                delta_batch_items.append(
                    {
                        "raw_bytes": fb_raw,
                        "metadata": fblob.get("metadata"),
                        "artifact_id": aid,
                    }
                )
        if delta_batch_items:
            resolved_batch = resolve_cas_artifacts_batch(conn, schema, delta_batch_items)
            for aid, rec_b in zip(delta_batch_keys, resolved_batch):
                delta_resolved[aid] = rec_b

        span_aids: list[UUID] = []
        span_offs_1: list[int] = []
        span_lens: list[int] = []
        item_plans: list[tuple[bool, UUID, list[tuple[int, int, int]]]] = []
        for aid, slist in items:
            if aid in delta_resolved:
                full_bytes = delta_resolved[aid]
                total_len = len(full_bytes)
                fb_mapping: list[tuple[int, int, int]] = []
                for off, ln in slist:
                    if off >= total_len:
                        raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                    fb_mapping.append((0, off, min(ln, total_len - off)))
                item_plans.append((False, aid, fb_mapping))
            elif aid in table_meta:
                total_len = int(table_meta[aid]["total_length"] or 0)
                merged_spans, mapping = _coalesce_plain_slices(slist, total_len)
                base_span_idx = len(span_aids)
                for off, ln in merged_spans:
                    span_aids.append(aid)
                    span_offs_1.append(int(off) + 1)
                    span_lens.append(int(ln))
                item_plans.append(
                    (True, aid, [(base_span_idx + si, rel, ln) for si, rel, ln in mapping])
                )
            else:
                full_bytes = bytes(fallback_blobs[aid]["artifact_bytes"])
                total_len = len(full_bytes)
                fb_mapping = []
                for off, ln in slist:
                    if off >= total_len:
                        raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                    fb_mapping.append((0, off, min(ln, total_len - off)))
                item_plans.append((False, aid, fb_mapping))

        span_blobs: list[bytes] = []
        if len(span_aids) == 1:
            srow = conn.execute(
                sql.SQL(
                    "SELECT substring(artifact_bytes FROM %s FOR %s) AS part_bytes "
                    "FROM {} WHERE id=%s AND state='active'"
                ).format(tbl),
                (span_offs_1[0], span_lens[0], span_aids[0]),
            ).fetchone()
            if not srow or srow.get("part_bytes") is None:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            span_blobs = [bytes(srow["part_bytes"])]
        elif len(span_aids) > 1:
            srows = conn.execute(
                sql.SQL(
                    "SELECT s.idx, substring(a.artifact_bytes FROM s.off FOR s.len) AS part_bytes "
                    "FROM unnest(%s::uuid[], %s::int[], %s::int[]) WITH ORDINALITY AS s(aid, off, len, idx) "
                    "JOIN {} a ON a.id = s.aid AND a.state = 'active' "
                    "ORDER BY s.idx"
                ).format(tbl),
                (span_aids, span_offs_1, span_lens),
            ).fetchall()
            if len(srows) != len(span_aids):
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            for sr in srows:
                pb = sr.get("part_bytes")
                if pb is None:
                    raise DomainError("Artifact not found.", code="not_found", status_code=404)
                span_blobs.append(bytes(pb))

    out_slices: list[bytes] = []
    for from_table, aid, mapping in item_plans:
        if from_table:
            for si, rel, ln in mapping:
                out_slices.append(span_blobs[si][rel : rel + ln])
        else:
            full_bytes = delta_resolved[aid] if aid in delta_resolved else bytes(fallback_blobs[aid]["artifact_bytes"])
            for _, off, ln in mapping:
                out_slices.append(full_bytes[off : off + ln])
    return _pack_slice_batch(out_slices)


def read_artifact_binary(
    service: Any,
    artifact_id: UUID,
    *,
    thumbnail: bool = False,
    byte_offset: int | None = None,
    byte_length: int | None = None,
    accept_gzip: bool = False,
    if_none_match: str | None = None,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    tr_tbl = service.db.table("di_area_power_tracking_record")
    want_slice = (not thumbnail) and (byte_offset is not None or byte_length is not None)
    clean_inm = (if_none_match or "").strip().strip('"')
    if want_slice:
        if byte_offset is None or byte_offset < 0 or byte_length is None or byte_length <= 0:
            raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
    with service.db.connect() as conn:
        row = None
        from_table = False
        already_authorized = False
        table_exists = _artifact_table_exists(conn, schema)
        if table_exists and clean_inm and not want_slice and not thumbnail:
            meta_row = conn.execute(
                sql.SQL(
                    "SELECT a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                    "octet_length(a.artifact_bytes) AS total_length, "
                    "to_jsonb(p) AS _proj_row "
                    "FROM {} a "
                    "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                    "WHERE a.id=%s AND a.state='active'"
                ).format(tbl, tr_tbl),
                (artifact_id,),
            ).fetchone()
            if meta_row is not None:
                _authorize_joined_project(service, conn, meta_row["area_project_id"], meta_row.get("_proj_row"))
                already_authorized = True
                rmeta = meta_row.get("metadata") or {}
                sha_hex = str(rmeta.get("sha256") or bytes(meta_row["sha256"]).hex()).lower() if isinstance(rmeta, dict) else bytes(meta_row["sha256"]).hex()
                eff_total = int(rmeta.get("logical_byte_length") or meta_row["total_length"] or 0) if isinstance(rmeta, dict) else int(meta_row["total_length"] or 0)
                if clean_inm == sha_hex or (accept_gzip and clean_inm == sha_hex + "-gz"):
                    return {
                        "not_modified": True,
                        "bytes": b"",
                        "mime_type": meta_row["mime_type"],
                        "etag": clean_inm,
                        "total_length": eff_total,
                    }
        if table_exists:
            if thumbnail:
                row = conn.execute(
                    sql.SQL(
                        "SELECT a.area_project_id, a.mime_type, a.sha256, "
                        "(a.thumbnail_bytes IS NOT NULL) AS has_thumb, "
                        "CASE WHEN %s <> '' AND (encode(a.sha256, 'hex') || '-thumb') = %s "
                        "     THEN NULL ELSE a.thumbnail_bytes END AS thumbnail_bytes, "
                        "to_jsonb(p) AS _proj_row "
                        "FROM {} a "
                        "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                        "WHERE a.id=%s AND a.state='active'"
                    ).format(tbl, tr_tbl),
                    (clean_inm, clean_inm, artifact_id),
                ).fetchone()
            elif want_slice:
                # `artifact_bytes` uses STORAGE EXTERNAL: PG `substring()` reads ONLY the requested slice for normal rows;
                # for DAFPDLT1 delta rows, fetch the compact delta frame and reconstruct transparently via Rust.
                row = conn.execute(
                    sql.SQL(
                        "SELECT a.project_id, a.block_id, a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                        "octet_length(a.artifact_bytes) AS total_length, "
                        "CASE WHEN a.metadata->>'delta_magic' = 'DAFPDLT1' THEN a.artifact_bytes "
                        "     ELSE substring(a.artifact_bytes FROM %s FOR %s) END AS artifact_bytes, "
                        "to_jsonb(p) AS _proj_row "
                        "FROM {} a "
                        "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                        "WHERE a.id=%s AND a.state='active'"
                    ).format(tbl, tr_tbl),
                    (byte_offset + 1, byte_length, artifact_id),
                ).fetchone()
            else:
                row = conn.execute(
                    sql.SQL(
                        "SELECT a.project_id, a.block_id, a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                        "octet_length(a.artifact_bytes) AS total_length, "
                        "a.artifact_bytes, to_jsonb(p) AS _proj_row "
                        "FROM {} a "
                        "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                        "WHERE a.id=%s AND a.state='active'"
                    ).format(tbl, tr_tbl),
                    (artifact_id,),
                ).fetchone()
            from_table = row is not None
        if not row:
            # [TEMP_ARTIFACT_FALLBACK]
            t_row = temp_get_artifact(conn, schema, artifact_id, include_bytes=True)
            if t_row and t_row.get("state") == "active":
                row = t_row
        if not row:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)
        if not already_authorized:
            if from_table:
                _authorize_joined_project(service, conn, row["area_project_id"], row.get("_proj_row"))
            elif row["area_project_id"]:
                proj = service.db.record(conn, row["area_project_id"], kind="project")
                service.authorize(conn, proj, write=False)
            elif service.access is not None and not service.access.development:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
        row_meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        sha_hex = str(row_meta.get("sha256") or bytes(row["sha256"]).hex()).lower() if row_meta else bytes(row["sha256"]).hex()
        is_delta_row = (not thumbnail) and (
            is_cas_delta_metadata(row_meta) or (row.get("artifact_bytes") is not None and is_cas_delta_bytes(bytes(row["artifact_bytes"])))
        )
        reconstructed_delta: bytes | None = None
        if is_delta_row:
            reconstructed_delta = resolve_cas_artifact_bytes(
                conn,
                schema,
                raw_bytes=bytes(row["artifact_bytes"]),
                metadata=row_meta,
                artifact_id=artifact_id,
                project_id=str(row.get("project_id") or "") or None,
                block_id=str(row.get("block_id") or "") or None,
                artifact_kind="routing" if from_table else None,
            )
        if thumbnail:
            has_thumb = bool(row["has_thumb"]) if from_table else bool(row.get("thumbnail_bytes"))
            if has_thumb:
                thumb_etag = sha_hex + "-thumb"
                if clean_inm == thumb_etag:
                    return {
                        "not_modified": True,
                        "bytes": b"",
                        "mime_type": "image/png",
                        "etag": thumb_etag,
                        "total_length": 0,
                    }
                raw_thumb = bytes(row["thumbnail_bytes"])
                return {
                    "bytes": raw_thumb,
                    "mime_type": "image/png",
                    "etag": thumb_etag,
                    "total_length": len(raw_thumb),
                }
            if from_table and row.get("artifact_bytes") is None:
                full_row = conn.execute(
                    sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
                    (artifact_id,),
                ).fetchone()
                if not full_row or full_row.get("artifact_bytes") is None:
                    raise DomainError("Artifact not found.", code="not_found", status_code=404)
                row["artifact_bytes"] = full_row["artifact_bytes"]
        if want_slice:
            assert byte_offset is not None and byte_length is not None
            if reconstructed_delta is not None:
                total_len = len(reconstructed_delta)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = reconstructed_delta[byte_offset : byte_offset + byte_length]
            elif from_table:
                total_len = int(row["total_length"] or 0)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = bytes(row["artifact_bytes"])
            else:
                full_bytes = bytes(row["artifact_bytes"])
                total_len = len(full_bytes)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = full_bytes[byte_offset : byte_offset + byte_length]
            end_inclusive = byte_offset + len(slice_bytes) - 1
            return {
                "bytes": slice_bytes,
                "mime_type": row["mime_type"],
                "etag": f"{sha_hex}-r{byte_offset}-{end_inclusive}",
                "total_length": total_len,
                "start": byte_offset,
                "end": end_inclusive,
            }
        full_bytes = reconstructed_delta if reconstructed_delta is not None else bytes(row["artifact_bytes"])
        if row["mime_type"] == "image/svg+xml" and full_bytes.startswith(b"\x1f\x8b"):
            if accept_gzip:
                return {
                    "bytes": full_bytes,
                    "mime_type": row["mime_type"],
                    "etag": sha_hex + "-gz",
                    "total_length": len(full_bytes),
                    "content_encoding": "gzip",
                }
            full_bytes = _decompress_gzip_bounded(full_bytes)
        return {
            "bytes": full_bytes,
            "mime_type": row["mime_type"],
            "etag": sha_hex,
            "total_length": len(full_bytes),
        }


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


_CELL_NAME_INDEX_CACHE_MAX = 16
_cell_name_index_cache: OrderedDict[tuple[str, str], Any] = OrderedDict()
_cell_name_index_cache_lock = threading.Lock()
_CELL_SEARCH_BATCH_BLOCKS = 64
_CELL_SEARCH_INLINE_PART_MAX_BYTES = 262_144
_CELL_SEARCH_DEADLINE_S = 12.0


def _load_cell_name_index_cached(
    conn: Any,
    schema: str,
    index_aid: UUID,
    *,
    table_exists: bool,
) -> Any:
    key = (schema, str(index_aid))
    with _cell_name_index_cache_lock:
        hit = _cell_name_index_cache.get(key)
        if hit is not None:
            _cell_name_index_cache.move_to_end(key)
            return hit

    raw_bytes: bytes | None = None
    row: dict[str, Any] | None = None
    from_table = False
    if table_exists:
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL(
                "SELECT project_id, block_id, metadata, artifact_bytes FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (index_aid,),
        ).fetchone()
        from_table = row is not None
    if row is None:
        row = temp_get_artifact(conn, schema, index_aid, include_bytes=True)
    if not row or row.get("artifact_bytes") is None:
        raise DomainError("Cell name index artifact not found.", code="not_found", status_code=404)
    raw_bytes = bytes(row["artifact_bytes"])
    rmeta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
    if is_cas_delta_metadata(rmeta) or is_cas_delta_bytes(raw_bytes):
        raw_bytes = resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=raw_bytes,
            metadata=rmeta,
            artifact_id=index_aid,
            project_id=str(row.get("project_id") or "") or None,
            block_id=str(row.get("block_id") or "") or None,
            artifact_kind="routing" if from_table else None,
        )
    parsed = decode_cell_name_index_artifact(raw_bytes)
    with _cell_name_index_cache_lock:
        _cell_name_index_cache[key] = parsed
        _cell_name_index_cache.move_to_end(key)
        while len(_cell_name_index_cache) > _CELL_NAME_INDEX_CACHE_MAX:
            _cell_name_index_cache.popitem(last=False)
    return parsed


def _fetch_cell_name_block_slices(
    conn: Any,
    schema: str,
    *,
    table_exists: bool,
    index: Any,
    part_aid_by_no: dict[int, UUID],
    block_indices: list[int],
) -> tuple[list[bytes], int]:
    """Read compressed `DAFPNAME` block payloads for a bounded batch in 1-2 SQL round-trips."""
    if not block_indices:
        return [], 0

    by_part: dict[int, list[int]] = {}
    missing_parts = 0
    for bi in block_indices:
        blk = index.blocks[bi]
        if blk.part_no not in part_aid_by_no:
            missing_parts += 1
            continue
        by_part.setdefault(blk.part_no, []).append(bi)

    if not by_part:
        return [], missing_parts

    unique_aids = list(dict.fromkeys(part_aid_by_no[pno] for pno in by_part))
    tbl = sql.Identifier(schema, "di_design_artifact")
    table_rows: dict[UUID, dict[str, Any]] = {}
    if table_exists and unique_aids:
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, metadata, octet_length(artifact_bytes) AS total_length, "
                "CASE WHEN metadata->>'delta_magic' = 'DAFPDLT1' OR octet_length(artifact_bytes) <= %s "
                "     THEN artifact_bytes ELSE NULL END AS artifact_bytes "
                "FROM {} WHERE id = ANY(%s) AND state='active'"
            ).format(tbl),
            (_CELL_SEARCH_INLINE_PART_MAX_BYTES, unique_aids),
        ).fetchall()
        for r in rows:
            table_rows[r["id"]] = r

    fallback_rows: dict[UUID, dict[str, Any]] = {}
    for aid in unique_aids:
        if aid not in table_rows:
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("state") == "active" and trow.get("artifact_bytes") is not None:
                fallback_rows[aid] = trow

    # Prepare full-bytes map (inline parts, deltas, fallback) and TOAST substring spans (large multi-block parts)
    full_by_aid: dict[UUID, bytes] = {}
    span_aids: list[UUID] = []
    span_offs_1: list[int] = []
    span_lens: list[int] = []
    span_plan: dict[int, list[tuple[int, int, int]]] = {}

    delta_fetch_aids: list[UUID] = []
    delta_pending: list[tuple[UUID, dict[str, Any]]] = []
    for pno, idxs in by_part.items():
        aid = part_aid_by_no[pno]
        trow = table_rows.get(aid)
        if trow is not None:
            rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {}
            inline_raw = trow.get("artifact_bytes")
            if is_cas_delta_metadata(rmeta) or (inline_raw is not None and is_cas_delta_bytes(bytes(inline_raw))):
                if inline_raw is None:
                    delta_fetch_aids.append(aid)
                else:
                    delta_pending.append(
                        (
                            aid,
                            {
                                "raw_bytes": bytes(inline_raw),
                                "metadata": rmeta,
                                "artifact_id": aid,
                                "project_id": str(trow.get("project_id") or "") or None,
                                "block_id": str(trow.get("block_id") or "") or None,
                                "artifact_kind": "routing",
                            },
                        )
                    )
            elif inline_raw is not None:
                full_by_aid[aid] = bytes(inline_raw)
            else:
                total_len = int(trow.get("total_length") or 0)
                req_slices = [
                    (CELL_NAME_PACK_HEADER_SIZE + index.blocks[bi].offset, index.blocks[bi].length)
                    for bi in idxs
                ]
                merged_spans, mapping = _coalesce_plain_slices(req_slices, total_len)
                base_si = len(span_aids)
                for off, ln in merged_spans:
                    span_aids.append(aid)
                    span_offs_1.append(int(off) + 1)
                    span_lens.append(int(ln))
                span_plan[pno] = [(base_si + si, rel, ln) for si, rel, ln in mapping]
        elif aid in fallback_rows:
            fb_raw = bytes(fallback_rows[aid]["artifact_bytes"])
            if is_cas_delta_bytes(fb_raw):
                delta_pending.append(
                    (
                        aid,
                        {
                            "raw_bytes": fb_raw,
                            "metadata": fallback_rows[aid].get("metadata"),
                            "artifact_id": aid,
                        },
                    )
                )
            else:
                full_by_aid[aid] = fb_raw

    if delta_fetch_aids:
        drows = conn.execute(
            sql.SQL("SELECT id, artifact_bytes FROM {} WHERE id = ANY(%s) AND state='active'").format(tbl),
            (list(dict.fromkeys(delta_fetch_aids)),),
        ).fetchall()
        raw_by_daid = {r["id"]: bytes(r["artifact_bytes"]) for r in drows if r.get("artifact_bytes") is not None}
        for aid in list(dict.fromkeys(delta_fetch_aids)):
            rb = raw_by_daid.get(aid)
            if rb is not None:
                trow = table_rows.get(aid) or {}
                rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {}
                delta_pending.append(
                    (
                        aid,
                        {
                            "raw_bytes": rb,
                            "metadata": rmeta,
                            "artifact_id": aid,
                            "project_id": str(trow.get("project_id") or "") or None,
                            "block_id": str(trow.get("block_id") or "") or None,
                            "artifact_kind": "routing",
                        },
                    )
                )
    if delta_pending:
        resolved_dp = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_pending])
        for (aid, _), rec_b in zip(delta_pending, resolved_dp):
            full_by_aid[aid] = rec_b

    span_blobs: list[bytes] = []
    if len(span_aids) == 1:
        srow = conn.execute(
            sql.SQL(
                "SELECT substring(artifact_bytes FROM %s FOR %s) AS part_bytes "
                "FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (span_offs_1[0], span_lens[0], span_aids[0]),
        ).fetchone()
        if srow and srow.get("part_bytes") is not None:
            span_blobs = [bytes(srow["part_bytes"])]
    elif len(span_aids) > 1:
        srows = conn.execute(
            sql.SQL(
                "SELECT s.idx, substring(a.artifact_bytes FROM s.off FOR s.len) AS part_bytes "
                "FROM unnest(%s::uuid[], %s::int[], %s::int[]) WITH ORDINALITY AS s(aid, off, len, idx) "
                "JOIN {} a ON a.id = s.aid AND a.state = 'active' "
                "ORDER BY s.idx"
            ).format(tbl),
            (span_aids, span_offs_1, span_lens),
        ).fetchall()
        span_blobs = [bytes(sr["part_bytes"]) for sr in srows if sr.get("part_bytes") is not None]

    out_blocks: list[bytes] = []
    failed = missing_parts
    for pno, idxs in by_part.items():
        aid = part_aid_by_no[pno]
        if aid in full_by_aid:
            buf = full_by_aid[aid]
            for bi in idxs:
                blk = index.blocks[bi]
                s0 = CELL_NAME_PACK_HEADER_SIZE + blk.offset
                s1 = s0 + blk.length
                if s1 <= len(buf):
                    out_blocks.append(buf[s0:s1])
                else:
                    failed += 1
        elif pno in span_plan and len(span_blobs) == len(span_aids):
            for si, rel, ln in span_plan[pno]:
                blob = span_blobs[si]
                if rel + ln <= len(blob):
                    out_blocks.append(blob[rel : rel + ln])
                else:
                    failed += 1
        else:
            failed += len(idxs)
    return out_blocks, failed


def search_version_cells(
    service: Any,
    fp_version_id: UUID,
    body: SearchVersionCellsInput,
) -> dict[str, Any]:
    """Server-side Rust-accelerated streaming search across all `DAFPNAME` v1 blocks.

    Reads compressed slices directly from PostgreSQL in bounded ~2-3 MiB batches, scans in-place
    inside `_floorplan_rs.search_cell_name_blocks_rs` (< 4 MiB RAM), ranks exact/leaf hits ahead of
    generic module descendants, aggregates deep hierarchy module bounding boxes, and falls back to
    stripping a trailing `/PIN` segment when an STA pin path is pasted.
    """
    t0 = time.monotonic()
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)

        cnp = (fp_row.get("payload") or {}).get("cell_name_pack")
        if not isinstance(cnp, dict) or not cnp.get("index_artifact_id"):
            return {
                "items": [],
                "modules": [],
                "total_matches": 0,
                "scanned_blocks": 0,
                "eligible_blocks": 0,
                "total_blocks": 0,
                "failed_blocks": 0,
                "truncated": False,
                "partial": False,
                "stripped_pin_suffix": None,
                "elapsed_ms": 0,
                "engine": "none",
            }

        table_exists = _artifact_table_exists(conn, schema)
        index_aid = UUID(str(cnp["index_artifact_id"]))
        index = _load_cell_name_index_cached(conn, schema, index_aid, table_exists=table_exists)
        total_blocks = len(index.blocks)
        if total_blocks == 0:
            return {
                "items": [],
                "modules": [],
                "total_matches": 0,
                "scanned_blocks": 0,
                "eligible_blocks": 0,
                "total_blocks": 0,
                "failed_blocks": 0,
                "truncated": False,
                "partial": False,
                "stripped_pin_suffix": None,
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "engine": "none",
            }

        part_aid_by_no: dict[int, UUID] = {}
        for part in cnp.get("parts") or []:
            if isinstance(part, dict) and part.get("artifact_id") is not None and part.get("part_no") is not None:
                part_aid_by_no[int(part["part_no"])] = UUID(str(part["artifact_id"]))

        sep = index.hier_separator or "/"
        dx0, dy0, dx1, dy1 = index.die_bbox_um
        kind_mask = CELL_NAME_KIND_TO_MASK.get(body.kind_filter, 7)
        scope_clean = (body.scope_prefix or "").strip().replace("\\", "").strip(sep)
        bbox_q: tuple[int, int, int, int] | None = None
        if body.bbox_um is not None:
            rx0 = min(body.bbox_um[0], body.bbox_um[2])
            ry0 = min(body.bbox_um[1], body.bbox_um[3])
            rx1 = max(body.bbox_um[0], body.bbox_um[2])
            ry1 = max(body.bbox_um[1], body.bbox_um[3])
            bbox_q = (
                quantize_coord_u16(rx0, dx0, dx1),
                quantize_coord_u16(ry0, dy0, dy1),
                quantize_coord_u16(rx1, dx0, dx1),
                quantize_coord_u16(ry1, dy0, dy1),
            )

        def _execute_query(active_query: str) -> dict[str, Any]:
            clean_q = active_query.strip().replace("\\", "")
            q_tokens = [p.lstrip(sep) for p in clean_q.split() if p.lstrip(sep) and p.lstrip(sep) != "*"]
            is_empty_q = len(q_tokens) == 0
            single_plain_path = (
                len(q_tokens) == 1
                and sep in q_tokens[0]
                and "*" not in q_tokens[0]
                and "?" not in q_tokens[0]
                and not q_tokens[0].endswith(sep)
            )
            priority_idxs, rest_idxs = select_cell_name_blocks_for_query(
                index,
                query=clean_q,
                kind_mask=kind_mask,
                scope_prefix=scope_clean,
                bbox_q=bbox_q,
            )
            eligible_blocks = len(priority_idxs) + len(rest_idxs)
            limit = int(body.limit)
            keep_cap = min(2000, max(200, limit * 2))
            max_per_parent = 0 if is_empty_q else 8

            merged_hits: list[tuple[int, str, str, int, int, int]] = []
            merged_mods: dict[str, list[int]] = {}
            total_matches = 0
            scanned_blocks = 0
            failed_blocks = 0
            partial = False
            engine = "none"

            def _scan_list(idx_list: list[int], *, first_batch_cap: int = _CELL_SEARCH_BATCH_BLOCKS) -> bool:
                nonlocal total_matches, scanned_blocks, failed_blocks, partial, engine
                pos = 0
                first = True
                while pos < len(idx_list):
                    if (time.monotonic() - t0) >= _CELL_SEARCH_DEADLINE_S and scanned_blocks > 0:
                        partial = True
                        return True
                    step = first_batch_cap if first else _CELL_SEARCH_BATCH_BLOCKS
                    first = False
                    batch = idx_list[pos : pos + step]
                    pos += len(batch)
                    slices, fetch_fail = _fetch_cell_name_block_slices(
                        conn,
                        schema,
                        table_exists=table_exists,
                        index=index,
                        part_aid_by_no=part_aid_by_no,
                        block_indices=batch,
                    )
                    failed_blocks += fetch_fail
                    scanned_blocks += len(batch)
                    if not slices:
                        continue
                    res, eng = search_cell_name_blocks(
                        slices,
                        query=clean_q,
                        hier_sep=sep,
                        scope_prefix=scope_clean,
                        kind_mask=kind_mask,
                        bbox_q=bbox_q,
                        limit=keep_cap,
                        max_per_parent_desc=max_per_parent,
                        collect_modules=bool(body.include_modules and not is_empty_q),
                    )
                    if eng != "none":
                        engine = eng
                    total_matches += int(res["total_matches"])
                    failed_blocks += int(res["failed_blocks"])
                    batch_hits = res["items"]
                    if batch_hits:
                        merged_hits.extend(batch_hits)
                        if len(merged_hits) >= keep_cap * 2:
                            merged_hits.sort(key=lambda h: (-h[0], len(h[1]) + len(h[2]), h[1], h[2]))
                            del merged_hits[keep_cap:]
                    for m_sc, m_path, m_cnt, mx0, my0, mx1, my1 in res["modules"]:
                        cur = merged_mods.get(m_path)
                        if cur is not None:
                            if m_sc > cur[0]:
                                cur[0] = m_sc
                            cur[1] += m_cnt
                            if mx0 < cur[2]:
                                cur[2] = mx0
                            if my0 < cur[3]:
                                cur[3] = my0
                            if mx1 > cur[4]:
                                cur[4] = mx1
                            if my1 > cur[5]:
                                cur[5] = my1
                        elif len(merged_mods) < 2048:
                            merged_mods[m_path] = [m_sc, m_cnt, mx0, my0, mx1, my1]
                    if is_empty_q and len(merged_hits) >= limit:
                        return True
                return False

            stopped = _scan_list(priority_idxs, first_batch_cap=32)
            # Fast early exit for exact full-path hit inside priority range (e.g. pasted instance path)
            has_exact_full = any(h[0] >= 500 for h in merged_hits)
            if not stopped and not (single_plain_path and has_exact_full):
                _scan_list(rest_idxs)

            merged_hits.sort(key=lambda h: (-h[0], len(h[1]) + len(h[2]), h[1], h[2]))
            top_hits = merged_hits[:limit]
            items_out = []
            for sc, p_str, l_str, xq, yq, kc in top_hits:
                full_p = f"{p_str}{sep}{l_str}" if p_str else l_str
                items_out.append({
                    "full_path": full_p,
                    "parent_path": p_str,
                    "leaf_name": l_str,
                    "x": round(dequantize_coord_u16(xq, dx0, dx1), 3),
                    "y": round(dequantize_coord_u16(yq, dy0, dy1), 3),
                    "kind": CELL_NAME_KIND_BY_CODE[kc] if 0 <= kc < len(CELL_NAME_KIND_BY_CODE) else "std",
                    "score": int(sc),
                })

            mods_sorted = sorted(
                merged_mods.items(),
                key=lambda kv: (-kv[1][0], -kv[1][1], len(kv[0]), kv[0]),
            )[:32]
            mods_out = [
                {
                    "path": m_path,
                    "cell_count": int(mv[1]),
                    "bbox": [
                        round(dequantize_coord_u16(mv[2], dx0, dx1), 3),
                        round(dequantize_coord_u16(mv[3], dy0, dy1), 3),
                        round(dequantize_coord_u16(mv[4], dx0, dx1), 3),
                        round(dequantize_coord_u16(mv[5], dy0, dy1), 3),
                    ],
                    "score": int(mv[0]),
                }
                for m_path, mv in mods_sorted
            ]
            return {
                "items": items_out,
                "modules": mods_out,
                "total_matches": int(total_matches),
                "scanned_blocks": int(scanned_blocks),
                "eligible_blocks": int(eligible_blocks),
                "total_blocks": int(total_blocks),
                "failed_blocks": int(failed_blocks),
                "truncated": bool(total_matches > len(items_out) or (is_empty_q and scanned_blocks < eligible_blocks) or partial),
                "partial": bool(partial),
                "stripped_pin_suffix": None,
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "engine": engine,
            }

        raw_q = body.query.strip().replace("\\", "")
        result = _execute_query(raw_q)

        # Automatic STA/log pin-suffix fallback (e.g. `u_top/u_alu/data_reg_0/Q` -> `u_top/u_alu/data_reg_0`)
        if (
            not result["items"]
            and not result["modules"]
            and not result["partial"]
            and raw_q
            and " " not in raw_q
            and "*" not in raw_q
            and "?" not in raw_q
            and sep in raw_q
            and not raw_q.endswith(sep)
            and (time.monotonic() - t0) < (_CELL_SEARCH_DEADLINE_S * 0.7)
        ):
            cut = raw_q.rfind(sep)
            base_q = raw_q[:cut].strip(sep)
            pin_suf = raw_q[cut + len(sep) :]
            if base_q and 1 <= len(pin_suf) <= 32:
                retry = _execute_query(base_q)
                if retry["items"] or retry["modules"]:
                    retry["stripped_pin_suffix"] = pin_suf
                    return retry

        return result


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


def _env_mib(name: str, default_mib: int, *, min_mib: int = 16, max_mib: int = 1024) -> int:
    try:
        val = int(os.environ.get(name, str(default_mib)).strip())
    except ValueError:
        val = default_mib
    return max(min_mib, min(max_mib, val)) * 1024 * 1024


_NET_ROUTE_RAW_CACHE_MAX_ITEMS = 2048
# Low-RAM OA default: cache compressed zlib frames directly (3-5x denser in RAM) with a 96 MiB cap (~350-450 MiB raw eq.)
_NET_ROUTE_RAW_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RAW_CACHE_MIB", 96)
_NET_ROUTE_CACHE_COMPRESSED = os.environ.get("NET_ROUTE_CACHE_COMPRESSED", "1").strip().lower() not in ("0", "false", "no", "off")
_NET_ROUTE_RESP_CACHE_MAX_ITEMS = 48
_NET_ROUTE_RESP_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RESP_CACHE_MIB", 32, min_mib=4, max_mib=256)
_NET_ROUTE_INDEX_CACHE_MAX_ITEMS = 48
_NET_ROUTE_TOMB_CACHE_MAX_ITEMS = 48
_NET_ROUTE_QUERY_CHUNK_BATCH = 64
_NET_ROUTE_PROGRESSIVE_BATCH_SIZES = (8, 16, 32, 64)
# Value is `(is_framed: bool, payload_bytes: bytes)` — zlib/raw chunks stay compressed in RAM; lzma chunks cache inflated raw.
_net_route_raw_cache: OrderedDict[tuple[str, str, str], tuple[bool, bytes]] = OrderedDict()
_net_route_raw_cache_bytes = 0
_net_route_raw_cache_lock = threading.Lock()
_net_route_resp_cache: OrderedDict[tuple[Any, ...], bytes] = OrderedDict()
_net_route_resp_cache_bytes = 0
_net_route_resp_cache_lock = threading.Lock()
_net_route_gz_resp_cache: OrderedDict[tuple[Any, ...], tuple[bytes, bool]] = OrderedDict()
_net_route_gz_resp_cache_bytes = 0
_net_route_gz_resp_cache_lock = threading.Lock()
_net_route_index_cache: OrderedDict[tuple[str, ...], tuple[Any, str]] = OrderedDict()
_net_route_index_cache_lock = threading.Lock()
_net_route_tomb_cache: OrderedDict[tuple[str, str, str], list[Any]] = OrderedDict()
_net_route_tomb_cache_lock = threading.Lock()
_net_route_pool: ThreadPoolExecutor | None = None
_net_route_pool_lock = threading.Lock()


@dataclass(frozen=True)
class _NetRouteOverlayChain:
    """Resolved bounded-depth overlay chain `[L0, L1, ..., Ld]` (oldest to newest) with merged skip masks."""

    indices: list[Any]
    index_shas: list[str]
    all_dead: list[bool]
    effective_tombs: list[bytes | None]
    layer_tombs: list[list[Any] | None]
    chunk_offsets: list[list[int]]
    native_pid: str
    native_bid: str
    unified_metal_layers: list[str]
    unified_default_widths_um: list[float]

    @property
    def top(self) -> Any:
        return self.indices[-1]

    @property
    def total_chunks(self) -> int:
        return sum(len(idx.chunks) for idx in self.indices)

    @property
    def layer_remap(self) -> list[list[int]]:
        u_by_name = {nm: i for i, nm in enumerate(self.unified_metal_layers)}
        return [
            [u_by_name.get(nm, i) for i, nm in enumerate(idx.metal_layers)]
            for idx in self.indices
        ]


def _get_net_route_pool() -> ThreadPoolExecutor:
    global _net_route_pool
    if _net_route_pool is not None:
        return _net_route_pool
    with _net_route_pool_lock:
        if _net_route_pool is None:
            workers = min(6, max(2, os.cpu_count() or 2))
            _net_route_pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="fp-netroute")
        return _net_route_pool


def _load_net_route_chunk_entries(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    sha256_hexes: list[str],
) -> tuple[dict[str, tuple[bool, bytes]], int]:
    """Load CAS `net_route` chunks into the bounded low-RAM LRU cache.

    When `NET_ROUTE_CACHE_COMPRESSED=1` (default), zlib/raw frames are kept compressed in RAM (3-5x RAM savings)
    and inflated directly inside the GIL-free Rust chunk decoder; slower lzma chunks are inflated once and cached raw.
    Returns `(sha256 -> (is_framed, payload_bytes), cache_hits)`.
    """
    global _net_route_raw_cache_bytes
    if not sha256_hexes:
        return {}, 0

    unique_shas = list(dict.fromkeys(sha256_hexes))
    entries_by_sha: dict[str, tuple[bool, bytes]] = {}
    misses: list[str] = []
    hits = 0

    with _net_route_raw_cache_lock:
        for sha in unique_shas:
            key = (project_id, block_id, sha)
            cached = _net_route_raw_cache.get(key)
            if cached is not None:
                _net_route_raw_cache.move_to_end(key)
                entries_by_sha[sha] = cached
                hits += 1
            else:
                misses.append(sha)

    if misses:
        framed_map = read_cas_chunk_bytes(
            conn,
            schema,
            project_id=project_id,
            block_id=block_id,
            pack_family="net_route",
            sha256_hexes=misses,
        )
        miss_items = list(framed_map.items())
        prepared: list[tuple[str, tuple[bool, bytes]]] = []
        need_inflate: list[tuple[str, bytes]] = []
        for sha, fbytes in miss_items:
            if (
                _NET_ROUTE_CACHE_COMPRESSED
                and len(fbytes) >= NET_ROUTE_PACK_HEADER_SIZE
                and fbytes[10] in (NET_ROUTE_CODEC_RAW, NET_ROUTE_CODEC_ZLIB)
            ):
                prepared.append((sha, (True, fbytes)))
            else:
                need_inflate.append((sha, fbytes))

        if need_inflate:
            if len(need_inflate) >= 2:
                pool = _get_net_route_pool()
                decompressed = list(pool.map(lambda kv: (kv[0], (False, decompress_net_route_chunk_raw(kv[1]))), need_inflate))
            else:
                decompressed = [(k, (False, decompress_net_route_chunk_raw(v))) for k, v in need_inflate]
            prepared.extend(decompressed)

        with _net_route_raw_cache_lock:
            for sha, entry in prepared:
                entries_by_sha[sha] = entry
                blen = len(entry[1])
                if blen <= _NET_ROUTE_RAW_CACHE_MAX_BYTES // 4:
                    key = (project_id, block_id, sha)
                    prev = _net_route_raw_cache.pop(key, None)
                    if prev is not None:
                        _net_route_raw_cache_bytes -= len(prev[1])
                    _net_route_raw_cache[key] = entry
                    _net_route_raw_cache_bytes += blen
                    while (
                        len(_net_route_raw_cache) > _NET_ROUTE_RAW_CACHE_MAX_ITEMS
                        or _net_route_raw_cache_bytes > _NET_ROUTE_RAW_CACHE_MAX_BYTES
                    ):
                        _, evicted = _net_route_raw_cache.popitem(last=False)
                        _net_route_raw_cache_bytes -= len(evicted[1])

    return entries_by_sha, hits


def _entry_to_raw_body(entry: tuple[bool, bytes]) -> bytes:
    is_framed, payload = entry
    return decompress_net_route_chunk_raw(payload) if is_framed else payload


def _load_raw_net_route_chunks(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    sha256_hexes: list[str],
) -> tuple[dict[str, bytes], int]:
    """Compatibility helper returning decompressed raw `NETC` chunk bodies."""
    entries, hits = _load_net_route_chunk_entries(
        conn, schema, project_id=project_id, block_id=block_id, sha256_hexes=sha256_hexes
    )
    return {sha: _entry_to_raw_body(ent) for sha, ent in entries.items()}, hits


def _load_net_route_index_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> tuple[Any, str, str]:
    idx, _sha, native_pid, native_bid = _load_net_route_index_with_sha_for_fp(conn, schema, fp_row)
    return idx, native_pid, native_bid


def _load_net_route_index_with_sha_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> tuple[Any, str, str, str]:
    p = fp_row["payload"] or {}
    nrp = p.get("net_route_pack")
    if not isinstance(nrp, dict) or not nrp.get("index_artifact_id"):
        raise DomainError("No DAFPNET1 net-route pack is attached to this floorplan version.", code="net_route_pack_not_found", status_code=404)
    idx_uid = UUID(str(nrp["index_artifact_id"]))
    native_pid = str(p.get("native_project_id") or fp_row["project_id"])
    native_bid = str(p.get("native_block_id") or fp_row["block_id"])
    cache_key = ("id", schema, str(idx_uid))
    with _net_route_index_cache_lock:
        cached = _net_route_index_cache.get(cache_key)
        if cached is not None:
            _net_route_index_cache.move_to_end(cache_key)
            return cached[0], cached[1], native_pid, native_bid

    idx_bytes: bytes | None = None
    idx_meta: dict[str, Any] | None = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        arow = conn.execute(
            sql.SQL("SELECT id, metadata, artifact_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
            (idx_uid,),
        ).fetchone()
        if arow and arow.get("artifact_bytes"):
            idx_bytes = bytes(arow["artifact_bytes"])
            idx_meta = arow.get("metadata") if isinstance(arow.get("metadata"), dict) else None
    if idx_bytes is None:
        trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
        if trow and trow.get("state") == "active" and trow.get("artifact_bytes"):
            idx_bytes = bytes(trow["artifact_bytes"])
            idx_meta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else None
    if idx_bytes is None:
        raise DomainError("Net-route pack index artifact not found.", code="net_route_pack_not_found", status_code=404)
    if is_cas_delta_bytes(idx_bytes):
        idx_bytes = resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=idx_bytes,
            metadata=idx_meta,
            artifact_id=idx_uid,
            project_id=native_pid,
            block_id=native_bid,
            pack_family="net_route",
        )
    idx_sha = sha256(idx_bytes).hexdigest()
    decoded_idx = decode_net_route_index_artifact(idx_bytes)
    with _net_route_index_cache_lock:
        _net_route_index_cache[cache_key] = (decoded_idx, idx_sha)
        _net_route_index_cache.move_to_end(cache_key)
        while len(_net_route_index_cache) > _NET_ROUTE_INDEX_CACHE_MAX_ITEMS:
            _net_route_index_cache.popitem(last=False)
    return decoded_idx, idx_sha, native_pid, native_bid


def _load_cas_net_route_index(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    index_sha256: str,
) -> Any:
    cache_key = ("cas", schema, project_id, block_id, index_sha256)
    with _net_route_index_cache_lock:
        cached = _net_route_index_cache.get(cache_key)
        if cached is not None:
            _net_route_index_cache.move_to_end(cache_key)
            return cached[0]
    found = read_cas_chunk_bytes(
        conn, schema, project_id=project_id, block_id=block_id, pack_family="net_route", sha256_hexes=[index_sha256]
    )
    raw = found.get(index_sha256)
    if raw is None:
        raise DomainError(
            f"Parent net-route overlay index {index_sha256[:12]} not found in CAS store.",
            code="net_route_overlay_incomplete",
            status_code=500,
        )
    decoded = decode_net_route_index_artifact(raw)
    with _net_route_index_cache_lock:
        _net_route_index_cache[cache_key] = (decoded, index_sha256)
        _net_route_index_cache.move_to_end(cache_key)
        while len(_net_route_index_cache) > _NET_ROUTE_INDEX_CACHE_MAX_ITEMS:
            _net_route_index_cache.popitem(last=False)
    return decoded


def _load_cas_tombstones(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    tomb_shas: list[str],
) -> dict[str, list[Any]]:
    if not tomb_shas:
        return {}
    unique = list(dict.fromkeys(tomb_shas))
    out: dict[str, list[Any]] = {}
    misses: list[str] = []
    with _net_route_tomb_cache_lock:
        for sh in unique:
            key = (project_id, block_id, sh)
            c = _net_route_tomb_cache.get(key)
            if c is not None:
                _net_route_tomb_cache.move_to_end(key)
                out[sh] = c
            else:
                misses.append(sh)
    if misses:
        raw_map = read_cas_chunk_bytes(
            conn, schema, project_id=project_id, block_id=block_id, pack_family="net_route", sha256_hexes=misses
        )
        with _net_route_tomb_cache_lock:
            for sh in misses:
                raw = raw_map.get(sh)
                if raw is None:
                    raise DomainError(
                        f"Overlay tombstone artifact {sh[:12]} not found in CAS store.",
                        code="net_route_overlay_incomplete",
                        status_code=500,
                    )
                dec = decode_net_route_tombstone_artifact(raw)
                out[sh] = dec
                key = (project_id, block_id, sh)
                _net_route_tomb_cache[key] = dec
                _net_route_tomb_cache.move_to_end(key)
                while len(_net_route_tomb_cache) > _NET_ROUTE_TOMB_CACHE_MAX_ITEMS:
                    _net_route_tomb_cache.popitem(last=False)
    return out


def _load_net_route_chain_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> _NetRouteOverlayChain:
    """Resolve full bounded-depth overlay chain `[L0, ..., Ld]` (or 1-element `[L0]` fast path for non-overlay)."""
    top_idx, top_sha, native_pid, native_bid = _load_net_route_index_with_sha_for_fp(conn, schema, fp_row)
    if top_idx.overlay is None:
        return _NetRouteOverlayChain(
            indices=[top_idx],
            index_shas=[top_sha],
            all_dead=[False],
            effective_tombs=[None],
            layer_tombs=[None],
            chunk_offsets=[chunk_flat_offsets(top_idx)],
            native_pid=native_pid,
            native_bid=native_bid,
            unified_metal_layers=list(top_idx.metal_layers),
            unified_default_widths_um=list(top_idx.layer_default_widths_um),
        )

    rev_indices: list[Any] = [top_idx]
    rev_shas: list[str] = [top_sha]
    tomb_shas: list[str] = []
    cur = top_idx
    seen_shas = {top_sha}
    while cur.overlay is not None:
        if len(rev_indices) > 16:
            raise DomainError("Net-route overlay chain exceeds maximum depth.", code="net_route_overlay_cycle", status_code=500)
        if cur.overlay.tombstone_sha256:
            tomb_shas.append(cur.overlay.tombstone_sha256)
        p_sha = cur.overlay.parent_index_sha256
        if p_sha in seen_shas:
            raise DomainError("Cycle detected in net-route overlay chain.", code="net_route_overlay_cycle", status_code=500)
        seen_shas.add(p_sha)
        p_idx = _load_cas_net_route_index(conn, schema, project_id=native_pid, block_id=native_bid, index_sha256=p_sha)
        rev_indices.append(p_idx)
        rev_shas.append(p_sha)
        cur = p_idx

    indices = list(reversed(rev_indices))
    index_shas = list(reversed(rev_shas))
    tomb_by_sha = _load_cas_tombstones(conn, schema, project_id=native_pid, block_id=native_bid, tomb_shas=tomb_shas)
    merged = combine_overlay_tombstones(indices, tomb_by_sha)
    all_dead = [m[0] for m in merged]
    eff_tombs = [m[1] for m in merged]
    layer_tombs = [
        tomb_by_sha.get(idx.overlay.tombstone_sha256) if (idx.overlay is not None and idx.overlay.tombstone_sha256) else None
        for idx in indices
    ]

    # Build unified metal layer list (preserving top index order, appending any ancestor-only layers)
    unified_layers = list(top_idx.metal_layers)
    unified_widths = list(top_idx.layer_default_widths_um)
    if len(unified_widths) < len(unified_layers):
        unified_widths.extend([0.05] * (len(unified_layers) - len(unified_widths)))
    seen_layers = {nm: i for i, nm in enumerate(unified_layers)}
    for idx in indices[:-1]:
        for li, nm in enumerate(idx.metal_layers):
            if nm not in seen_layers:
                seen_layers[nm] = len(unified_layers)
                unified_layers.append(nm)
                w = idx.layer_default_widths_um[li] if li < len(idx.layer_default_widths_um) else 0.05
                unified_widths.append(w)

    return _NetRouteOverlayChain(
        indices=indices,
        index_shas=index_shas,
        all_dead=all_dead,
        effective_tombs=eff_tombs,
        layer_tombs=layer_tombs,
        chunk_offsets=[chunk_flat_offsets(idx) for idx in indices],
        native_pid=native_pid,
        native_bid=native_bid,
        unified_metal_layers=unified_layers,
        unified_default_widths_um=unified_widths,
    )


def _select_chain_layer_candidates(
    chain: _NetRouteOverlayChain,
    *,
    target_set: set[str] | None,
    prefix_clean: str | None,
    bbox_um: tuple[float, float, float, float] | None,
    want_layer_names_up: set[str] | None,
) -> list[tuple[int, Any, int, set[int] | None]]:
    """Select live candidate `(layer_k, chunk_ref, flat_bit_offset, layer_idx_filter_k)` newest-to-oldest,
    pruning completely dead layers & completely tombstoned chunks BEFORE DB reads."""
    out: list[tuple[int, Any, int, set[int] | None]] = []
    for k in range(len(chain.indices) - 1, -1, -1):
        if chain.all_dead[k]:
            continue
        idx_k = chain.indices[k]
        if not idx_k.chunks:
            continue
        lfilt_k: set[int] | None = None
        if want_layer_names_up is not None:
            lfilt_k = {i for i, ln in enumerate(idx_k.metal_layers) if ln.upper() in want_layer_names_up}
            if not lfilt_k:
                continue
        if target_set is not None:
            cands = select_chunks_for_nets(idx_k, target_set)
        elif prefix_clean:
            cands = select_chunks_for_prefix(idx_k, prefix_clean)
        elif bbox_um is not None:
            cands = select_chunks_for_bbox(idx_k, bbox_um, layer_indices=lfilt_k)
        else:
            cands = idx_k.chunks[:8]
        if bbox_um is not None and (target_set is not None or prefix_clean):
            bx0, by0, bx1, by1 = bbox_um
            cands = [
                c for c in cands
                if not (c.bbox_um[2] < bx0 or c.bbox_um[0] > bx1 or c.bbox_um[3] < by0 or c.bbox_um[1] > by1)
            ]
        tomb_k = chain.effective_tombs[k]
        offs_k = chain.chunk_offsets[k]
        for cref in cands:
            off = offs_k[cref.chunk_no]
            if tomb_k is not None and bitset_slice_all_dead(tomb_k, off, cref.net_count):
                continue
            out.append((k, cref, off, lfilt_k))
    return out


def _remap_soa_layer_words(
    seg_f32: array,
    seg_start: int,
    via_f32: array,
    via_start: int,
    idx_k: Any,
    unified_layers: list[str],
) -> None:
    """Remap emitted float32 layer indices only when an ancestor layer's metal_layers order differs from unified."""
    if idx_k.metal_layers == unified_layers[: len(idx_k.metal_layers)]:
        return
    u_by_name = {nm: i for i, nm in enumerate(unified_layers)}
    remap = [u_by_name.get(nm, i) for i, nm in enumerate(idx_k.metal_layers)]
    n_r = len(remap)
    for i in range(seg_start + 5, len(seg_f32), 6):
        w = int(seg_f32[i])
        li = w & 0xFF
        if li < n_r:
            seg_f32[i] = float((remap[li] & 0xFF) | (w & ~0xFF))
    for i in range(via_start + 2, len(via_f32), 4):
        fl = int(via_f32[i])
        tw = int(via_f32[i + 1])
        tl = tw & 0xFF
        if fl < n_r:
            via_f32[i] = float(remap[fl] & 0xFF)
        if tl < n_r:
            via_f32[i + 1] = float((remap[tl] & 0xFF) | (tw & ~0xFF))


def _resolve_unified_netlist_pack_summary(conn: Any, schema: str, fp_row: dict[str, Any]) -> dict[str, Any] | None:
    """Resolve the active unified `DAFPNETL` netlist pack summary for a Floorplan version scope.

    Works identically whether the netlist pack was uploaded from DEF+LEF (`vwp.floorplan`) or
    from Gate-level Verilog (`vwp.circuit`).
    """
    p = fp_row.get("payload") or {}
    native_pid = str(p.get("native_project_id") or fp_row["project_id"])
    native_bid = str(p.get("native_block_id") or fp_row["block_id"])
    native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
    net_ver = p.get("net_ver") or p.get("linked_net_ver")
    revision = p.get("revision") or p.get("linked_revision")
    layout = p.get("layout") or p.get("linked_layout")

    row: dict[str, Any] | None = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        if native_vid:
            row = conn.execute(
                sql.SQL(
                    "SELECT id, metadata, byte_length FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND artifact_kind='other' AND view_name=%s AND state='active' "
                    "ORDER BY created_at DESC LIMIT 1"
                ).format(tbl),
                (native_pid, native_bid, native_vid, NETLIST_INDEX_VIEW),
            ).fetchone()
        if row is None and net_ver and revision:
            clauses = [
                "project_id=%s", "block_id=%s", "artifact_kind='other'",
                "view_name=%s", "state='active'", "net_ver=%s", "revision=%s",
            ]
            params: list[Any] = [native_pid, native_bid, NETLIST_INDEX_VIEW, str(net_ver), str(revision)]
            if layout:
                clauses.append("layout=%s")
                params.append(str(layout))
            row = conn.execute(
                sql.SQL("SELECT id, metadata, byte_length FROM {} WHERE " + " AND ".join(clauses) + " ORDER BY created_at DESC LIMIT 1").format(tbl),
                tuple(params),
            ).fetchone()
    if row is None and is_temp_fallback_enabled():
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        trow = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type='fp_temp_artifact' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'artifact_kind'='other' AND payload->>'view_name'=%s "
                "ORDER BY created_at DESC LIMIT 1"
            ).format(tr_tbl),
            (native_pid, native_bid, NETLIST_INDEX_VIEW),
        ).fetchone()
        if trow:
            tp = trow.get("payload") or {}
            row = {
                "id": trow["id"],
                "metadata": tp.get("metadata") or {},
                "byte_length": int(tp.get("byte_length") or 0),
            }
    if row is None:
        return None
    meta = row.get("metadata") or {}
    if not isinstance(meta, dict):
        return None
    s = meta.get("summary") or {}
    if not isinstance(s, dict):
        s = {}
    lks = s.get("logic_kind_counts") if isinstance(s.get("logic_kind_counts"), dict) else {}
    inst_cnt = int(s.get("instance_count") or 0)
    port_cnt = int(s.get("port_count") or 0)
    macro_cnt = int(lks.get("MACRO") or 0)
    ff_cnt = int(lks.get("FF") or 0)
    lat_cnt = int(lks.get("LATCH") or 0)
    std_cnt = max(0, inst_cnt - macro_cnt - ff_cnt - lat_cnt)
    return {
        "pack_id": str(meta.get("pack_id") or ""),
        "format_version": int(meta.get("format_version") or 2),
        "design_stage": p.get("design_stage"),
        "index_artifact_id": str(row["id"]),
        "source_kind": str(s.get("source_kind") or "verilog"),
        "has_coords": bool(s.get("has_coords")),
        "chunk_count": int(meta.get("part_count") or 0),
        "net_count": int(s.get("net_count") or 0),
        "node_count": inst_cnt + port_cnt,
        "macro_count": macro_cnt,
        "ff_count": ff_cnt,
        "lat_count": lat_cnt,
        "std_count": std_cnt,
        "port_count": port_cnt,
        "pin_conn_count": int(s.get("pin_connection_count") or 0),
        "compressed_bytes": int(row.get("byte_length") or 0),
        "raw_bytes": 0,
        "total_bytes": int(row.get("byte_length") or 0),
        "rust_accel": get_rust_accel() is not None,
    }


_PREWARM_SEM = threading.Semaphore(1)
_PREWARM_LOCK = threading.Lock()
_PREWARM_INFLIGHT: set[tuple[str, str, str, str, str, str]] = set()


def _schedule_connectivity_prewarm(service: Any, schema: str, fp_row: dict[str, Any]) -> None:
    """Best-effort background pre-warm of `DAFPNETL` so opening Schematic Trace hits warm RAM/NGSC cache."""
    if os.environ.get("DESIGN_ATLAS_DISABLE_PREWARM", "").strip().lower() in ("1", "true", "yes"):
        return
    if not hasattr(service, "db") or not hasattr(service.db, "connect"):
        return
    p = fp_row.get("payload") or {}
    native_pid = str(p.get("native_project_id") or fp_row.get("project_id") or "")
    native_bid = str(p.get("native_block_id") or fp_row.get("block_id") or "")
    native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
    net_ver = p.get("net_ver") or p.get("linked_net_ver")
    revision = p.get("revision") or p.get("linked_revision")
    layout = p.get("layout") or p.get("linked_layout")
    if not native_pid or not native_bid:
        return
    key = (native_pid, native_bid, native_vid, str(net_ver or ""), str(revision or ""), str(layout or ""))
    with _PREWARM_LOCK:
        if key in _PREWARM_INFLIGHT:
            return
        _PREWARM_INFLIGHT.add(key)

    def _run() -> None:
        acquired = _PREWARM_SEM.acquire(blocking=False)
        if not acquired:
            with _PREWARM_LOCK:
                _PREWARM_INFLIGHT.discard(key)
            return
        try:
            with service.db.connect() as conn:
                load_circuit_bundle(
                    conn,
                    schema,
                    project_id=native_pid,
                    block_id=native_bid,
                    version_id=native_vid,
                    net_ver=net_ver,
                    revision=revision,
                    layout=layout,
                )
        except Exception:
            pass
        finally:
            _PREWARM_SEM.release()
            with _PREWARM_LOCK:
                _PREWARM_INFLIGHT.discard(key)

    threading.Thread(target=_run, name="fp-netlist-prewarm", daemon=True).start()


def _load_floorplan_circuit_bundle(
    service: Any,
    fp_version_id: UUID,
    *,
    need_scene_fallback: bool = True,
) -> tuple[Any, dict[str, Any] | None]:
    """Authorize floorplan version scope and load its cached unified `DAFPNETL` CircuitBundle."""
    schema = service.db.raw.settings.db_schema
    scene_fallback: dict[str, Any] | None = None
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        p = fp_row["payload"] or {}
        native_pid = str(p.get("native_project_id") or fp_row["project_id"])
        native_bid = str(p.get("native_block_id") or fp_row["block_id"])
        native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
        bundle = load_circuit_bundle(
            conn,
            schema,
            project_id=native_pid,
            block_id=native_bid,
            version_id=native_vid,
            net_ver=p.get("net_ver") or p.get("linked_net_ver"),
            revision=p.get("revision") or p.get("linked_revision"),
            layout=p.get("layout") or p.get("linked_layout"),
        )
        if bundle.netlist_graph is None:
            raise DomainError(
                "No unified DAFPNETL netlist pack is attached to this floorplan version.",
                code="connectivity_pack_not_found",
                status_code=404,
            )
        if need_scene_fallback and not bundle.netlist_graph.has_coords and p.get("master_artifact_id"):
            master_aid = UUID(str(p["master_artifact_id"]))
            if _artifact_table_exists(conn, schema):
                tbl = sql.Identifier(schema, "di_design_artifact")
                arow = conn.execute(sql.SQL("SELECT metadata FROM {} WHERE id=%s").format(tbl), (master_aid,)).fetchone()
                if arow and isinstance(arow.get("metadata"), dict):
                    scene_fallback = arow["metadata"]
            if scene_fallback is None:
                trow = temp_get_artifact(conn, schema, master_aid, include_bytes=False)
                if trow and isinstance(trow.get("metadata"), dict):
                    scene_fallback = trow["metadata"]
    return bundle, scene_fallback


def query_version_connectivity_flylines(
    service: Any,
    fp_version_id: UUID,
    body: QueryConnectivityFlylinesInput,
) -> dict[str, Any]:
    """Server-side on-demand Data Flyline query over shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return query_netlist_flylines(
        bundle.netlist_graph,
        targets=body.targets,
        mode=body.mode,
        direction=body.direction,
        max_depth=body.max_depth,
        max_fanout=body.max_fanout,
        max_lines=body.max_lines,
        include_clock=body.include_clock,
        include_port=body.include_port,
        endpoint_kinds=body.endpoint_kinds,
        min_distance_um=body.min_distance_um,
        bundle_by_module=body.bundle_by_module,
        scene=scene_fallback,
    )


def query_version_placement_anchors(
    service: Any,
    fp_version_id: UUID,
    body: QueryPlacementAnchorsInput,
) -> dict[str, Any]:
    """Aggregate macro placement anchors over the shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    result = query_macro_placement_anchors(
        bundle.netlist_graph,
        targets=body.targets,
        direction=body.direction,
        pins=body.pins,
        data_pins=body.data_pins,
        near_um=body.near_um,
        max_fanout=body.max_fanout,
        scene=scene_fallback,
    )
    if result is None:
        raise DomainError(
            "The native netlist kernel required for flyline placement is not available on this server.",
            code="native_kernel_unavailable",
            status_code=503,
        )
    return result


def query_version_macro_dataflow(
    service: Any,
    fp_version_id: UUID,
    body: QueryMacroDataflowInput,
) -> dict[str, Any]:
    """Macro/port dataflow links over the shared unified `DAFPNETL` NetlistGraph."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    result = query_macro_dataflow(
        bundle.netlist_graph,
        targets=body.targets,
        data_in_pins=body.data_in_pins,
        data_out_pins=body.data_out_pins,
        max_hops=body.max_hops,
        max_fanout=body.max_fanout,
        scene=scene_fallback,
    )
    if result is None:
        raise DomainError(
            "The native netlist kernel required for macro dataflow is not available on this server.",
            code="native_kernel_unavailable",
            status_code=503,
        )
    return result


def query_version_connectivity_cone(
    service: Any,
    fp_version_id: UUID,
    body: QueryConnectivityConeInput,
) -> dict[str, Any]:
    """Server-side structural schematic trace & Verdi-style incremental cone query over `DAFPNETL`."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return extract_cone(
        bundle.netlist_graph,
        bundle.sdc_index,
        target=body.target,
        targets=body.targets,
        direction=body.direction,
        fanin_depth=body.fanin_depth,
        fanout_depth=body.fanout_depth,
        max_nodes=body.max_nodes,
        collapse_buffers=body.collapse_buffers,
        expand_node_id=body.expand_node_id,
        expand_direction=body.expand_direction,
        existing_node_ids=body.existing_node_ids,
        pin_filter=body.pin_filter,
        stop_at_seq=body.stop_at_seq,
        pull_control_hops=body.pull_control_hops,
        expand_depth=body.expand_depth,
        max_branch=body.max_branch,
        include_coords=True,
        scene=scene_fallback,
        add_node_ids=body.add_node_ids,
        exclude_node_ids=body.exclude_node_ids,
        max_pins_per_node=body.max_pins_per_node,
    )


def search_version_connectivity(
    service: Any,
    fp_version_id: UUID,
    *,
    q: str,
    kind: Literal["all", "instance", "net", "port", "sdc"] = "all",
    limit: int = 30,
) -> dict[str, Any]:
    """Search instances, nets, ports, and SDC objects inside a floorplan version's unified `DAFPNETL`."""
    bundle, _ = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=False)
    return search_circuit(bundle, q, kind=kind, limit=limit)


def query_version_connectivity_net_endpoints(
    service: Any,
    fp_version_id: UUID,
    *,
    net_name: str,
    query: str = "",
    sort_by: Literal["distance", "name"] = "distance",
    limit: int = 80,
) -> dict[str, Any]:
    """List drivers and loads of a net with physical coordinates and distance for high-fanout selective expansion."""
    bundle, scene_fallback = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=True)
    return list_net_endpoints(
        bundle.netlist_graph,
        net_name,
        scene=scene_fallback,
        query=query,
        sort_by=sort_by,
        limit=limit,
    )


def query_version_connectivity_inst_pins(
    service: Any,
    fp_version_id: UUID,
    *,
    inst_name: str,
    query: str = "",
    direction: Literal["all", "INPUT", "OUTPUT", "INOUT"] = "all",
    offset: int = 0,
    limit: int = 60,
) -> dict[str, Any]:
    """Fast paginated pin lookup for high-pin-count Macros/SRAMs over unified `DAFPNETL`."""
    bundle, _ = _load_floorplan_circuit_bundle(service, fp_version_id, need_scene_fallback=False)
    return list_instance_pins(
        bundle.netlist_graph,
        inst_name,
        query=query,
        direction=direction,
        offset=offset,
        limit=limit,
    )


def query_version_net_routes(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesInput,
) -> dict[str, Any]:
    """Server-side on-demand `DAFPNET1` chunk selector & LZMA decoder (exact nets, prefix, or spatial bbox)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top

        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        target_set: set[str] | None = None
        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
        prefix_clean = body.net_prefix.strip() if (body.net_prefix and target_set is None) else None

        cand_entries = _select_chain_layer_candidates(
            chain,
            target_set=target_set,
            prefix_clean=prefix_clean,
            bbox_um=body.bbox_um,
            want_layer_names_up=want_up,
        )

        nets_out: list[dict[str, Any]] = []
        seg_total = 0
        via_total = 0
        chunks_read = 0
        truncated = False

        for b_start in range(0, len(cand_entries), _NET_ROUTE_QUERY_CHUNK_BATCH):
            batch = cand_entries[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
            chunk_entries_map, _ = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=chain.native_pid,
                block_id=chain.native_bid,
                sha256_hexes=[c.sha256 for _, c, _, _ in batch],
            )
            chunks_read += len(chunk_entries_map)
            for layer_k, cref, bit_off, lfilt_k in batch:
                cent = chunk_entries_map.get(cref.sha256)
                if cent is None:
                    continue
                rem_nets = body.max_nets - len(nets_out)
                if rem_nets <= 0:
                    truncated = True
                    break
                decoded = decode_net_route_chunk(
                    b"",
                    chain.indices[layer_k],
                    raw_body=_entry_to_raw_body(cent),
                    target_nets=target_set,
                    net_prefix=prefix_clean,
                    bbox_um=body.bbox_um,
                    layer_indices=lfilt_k,
                    include_vias=body.include_vias,
                    max_nets=rem_nets,
                    skip_bitset=chain.effective_tombs[layer_k],
                    skip_bit_offset=bit_off,
                )
                lremap_k = chain.layer_remap[layer_k] if layer_k < len(chain.layer_remap) else None
                for nr in decoded:
                    if seg_total + len(nr.segments) > body.max_segments and nets_out:
                        truncated = True
                        break
                    seg_total += len(nr.segments)
                    via_total += len(nr.vias)
                    nets_out.append({
                        "name": nr.name,
                        "ndr_name": nr.ndr_name,
                        "segments": [
                            {
                                "layer": s.layer,
                                "layer_idx": lremap_k[s.layer_idx] if (lremap_k is not None and 0 <= s.layer_idx < len(lremap_k)) else s.layer_idx,
                                "x0": s.x0_um,
                                "y0": s.y0_um,
                                "x1": s.x1_um,
                                "y1": s.y1_um,
                                "width": s.width_um,
                                "o": s.orientation,
                            }
                            for s in nr.segments
                        ],
                        "vias": [
                            {
                                "master": v.via_master,
                                "from_layer": v.from_layer,
                                "to_layer": v.to_layer,
                                "x": v.x_um,
                                "y": v.y_um,
                                "implicit": v.implicit,
                            }
                            for v in nr.vias
                        ],
                    })
                if truncated:
                    break
            if truncated:
                break

    return {
        "fp_version_id": str(fp_version_id),
        "pack_id": index.pack_id,
        "fp_ver": index.fp_ver,
        "metal_layers": chain.unified_metal_layers,
        "chunks_total": chain.total_chunks,
        "chunks_read": chunks_read,
        "net_count": len(nets_out),
        "segment_count": seg_total,
        "via_count": via_total,
        "truncated": truncated,
        "nets": nets_out,
    }


def _seg_point_distance_um(seg: Any, px: float, py: float) -> float:
    dx = seg.x1_um - seg.x0_um
    dy = seg.y1_um - seg.y0_um
    ll = dx * dx + dy * dy
    t = 0.0 if ll <= 0.0 else max(0.0, min(1.0, ((px - seg.x0_um) * dx + (py - seg.y0_um) * dy) / ll))
    return hypot(seg.x0_um + t * dx - px, seg.y0_um + t * dy - py)


def _net_route_info_summary(
    name: str,
    ndr_name: str | None,
    segments: list[Any],
    vias: list[Any],
    *,
    unified_layer_by_name: dict[str, int] | None = None,
) -> dict[str, Any]:
    """Whole-net wire statistics (per-layer length / widths, vias, bbox) for the hover inspector and AI query."""
    by_layer: dict[str, dict[str, Any]] = {}
    total = 0.0
    bx0 = by0 = float("inf")
    bx1 = by1 = float("-inf")
    for sg in segments:
        ln = hypot(sg.x1_um - sg.x0_um, sg.y1_um - sg.y0_um)
        total += ln
        ent = by_layer.get(sg.layer)
        if ent is None:
            uni_idx = unified_layer_by_name.get(sg.layer, sg.layer_idx) if unified_layer_by_name else sg.layer_idx
            ent = {"layer": sg.layer, "layer_idx": uni_idx, "length_um": 0.0, "segment_count": 0, "widths_um": set()}
            by_layer[sg.layer] = ent
        ent["length_um"] += ln
        ent["segment_count"] += 1
        ent["widths_um"].add(round(sg.width_um, 5))
        bx0 = min(bx0, sg.x0_um, sg.x1_um)
        by0 = min(by0, sg.y0_um, sg.y1_um)
        bx1 = max(bx1, sg.x0_um, sg.x1_um)
        by1 = max(by1, sg.y0_um, sg.y1_um)
    for v in vias:
        bx0 = min(bx0, v.x_um)
        by0 = min(by0, v.y_um)
        bx1 = max(bx1, v.x_um)
        by1 = max(by1, v.y_um)
    layers_out = [
        {
            "layer": e["layer"],
            "layer_idx": e["layer_idx"],
            "length_um": round(e["length_um"], 3),
            "segment_count": e["segment_count"],
            "widths_um": sorted(e["widths_um"]),
        }
        for e in sorted(by_layer.values(), key=lambda e: e["layer_idx"])
    ]
    return {
        "name": name,
        "ndr_name": ndr_name,
        "total_length_um": round(total, 3),
        "segment_count": len(segments),
        "via_count": len(vias),
        "layers": layers_out,
        "bbox_um": [round(bx0, 4), round(by0, 4), round(bx1, 4), round(by1, 4)] if bx0 <= bx1 else None,
    }


def query_version_net_route_info(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRouteInfoInput,
) -> dict[str, Any]:
    """Net inspector: resolve an exact net or the nearest wire to a point, then summarize the whole net."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top
        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        entry_cache: dict[str, tuple[bool, bytes]] = {}
        raw_cache: dict[str, bytes] = {}

        def _load_entries(shas: list[str]) -> None:
            missing = [s for s in shas if s not in entry_cache]
            if missing:
                ent_map, _ = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain.native_pid,
                    block_id=chain.native_bid,
                    sha256_hexes=missing,
                )
                entry_cache.update(ent_map)

        def _get_raw(sha: str) -> bytes | None:
            rb = raw_cache.get(sha)
            if rb is not None:
                return rb
            ent = entry_cache.get(sha)
            if ent is None:
                return None
            rb = _entry_to_raw_body(ent)
            raw_cache[sha] = rb
            return rb

        rs_mod = get_rust_accel()
        use_rs_hit = rs_mod is not None and hasattr(rs_mod, "hit_test_net_route_chunks_rs")
        use_rs_sum = rs_mod is not None and hasattr(rs_mod, "summarize_net_route_chunks_rs")
        layer_metas_rs = (
            [build_rust_layer_meta_for_unified(idx_k, chain.unified_metal_layers) for idx_k in chain.indices]
            if (use_rs_hit or use_rs_sum)
            else None
        )

        net_name = body.net_name.strip() if body.net_name and body.net_name.strip() else None
        hit_out: dict[str, Any] | None = None
        if net_name is None:
            px = float(body.x_um)  # type: ignore[arg-type]
            py = float(body.y_um)  # type: ignore[arg-type]
            r = float(body.radius_um)
            widths: list[float] = [*chain.unified_default_widths_um]
            for idx_k in chain.indices:
                widths.extend(idx_k.taper_widths_um)
                for rule in idx_k.ndr_rules:
                    widths.extend(rule.layer_widths_um.values())
                    if rule.default_width_um:
                        widths.append(rule.default_width_um)
            pad = r + min(5.0, 0.5 * max(widths, default=0.0))
            bbox = (px - pad, py - pad, px + pad, py + pad)
            cand = _select_chain_layer_candidates(
                chain,
                target_set=None,
                prefix_clean=None,
                bbox_um=bbox,
                want_layer_names_up=want_up,
            )[:_NET_ROUTE_QUERY_CHUNK_BATCH]
            _load_entries([c.sha256 for _, c, _, _ in cand])
            if use_rs_hit and layer_metas_rs is not None:
                tasks = []
                for layer_k, cref, bit_off, lfilt_k in cand:
                    cent = entry_cache.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks.append(
                        (
                            layer_k,
                            cb,
                            is_fr,
                            sorted(lfilt_k) if lfilt_k is not None else None,
                            chain.effective_tombs[layer_k],
                            bit_off,
                        )
                    )
                if tasks:
                    rs_hit = rs_mod.hit_test_net_route_chunks_rs(
                        layer_metas_rs, tasks, px, py, r, bbox, 0
                    )
                    if rs_hit is not None:
                        net_name = rs_hit["net_name"]
                        hit_out = rs_hit["hit"]
            else:
                remaps = chain.layer_remap
                best_key: tuple[float, int, float] | None = None
                for layer_k, cref, bit_off, lfilt_k in cand:
                    raw_body = _get_raw(cref.sha256)
                    if raw_body is None:
                        continue
                    remap_k = remaps[layer_k]
                    for nr in decode_net_route_chunk(
                        b"",
                        chain.indices[layer_k],
                        raw_body=raw_body,
                        bbox_um=bbox,
                        layer_indices=lfilt_k,
                        include_vias=False,
                        skip_bitset=chain.effective_tombs[layer_k],
                        skip_bit_offset=bit_off,
                    ):
                        for sg in nr.segments:
                            d = _seg_point_distance_um(sg, px, py)
                            edge = max(0.0, d - 0.5 * sg.width_um)
                            if edge > r:
                                continue
                            uni_li = remap_k[sg.layer_idx] if 0 <= sg.layer_idx < len(remap_k) else sg.layer_idx
                            key = (edge, -uni_li, d)
                            if best_key is None or key < best_key:
                                best_key = key
                                net_name = nr.name
                                hit_out = {
                                    "layer": sg.layer,
                                    "layer_idx": uni_li,
                                    "width_um": sg.width_um,
                                    "orientation": sg.orientation,
                                    "x0": sg.x0_um,
                                    "y0": sg.y0_um,
                                    "x1": sg.x1_um,
                                    "y1": sg.y1_um,
                                    "length_um": round(hypot(sg.x1_um - sg.x0_um, sg.y1_um - sg.y0_um), 4),
                                    "distance_um": round(d, 4),
                                }

        net_out: dict[str, Any] | None = None
        if net_name is not None:
            cand_n = _select_chain_layer_candidates(
                chain,
                target_set={net_name},
                prefix_clean=None,
                bbox_um=None,
                want_layer_names_up=None,
            )[:_NET_ROUTE_QUERY_CHUNK_BATCH]
            _load_entries([c.sha256 for _, c, _, _ in cand_n])
            if use_rs_sum and layer_metas_rs is not None:
                tasks_n = []
                for layer_k, cref, bit_off, _ in cand_n:
                    cent = entry_cache.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks_n.append((layer_k, cb, is_fr, None, chain.effective_tombs[layer_k], bit_off))
                if tasks_n:
                    net_out = rs_mod.summarize_net_route_chunks_rs(layer_metas_rs, tasks_n, net_name, 0)
            else:
                segs: list[Any] = []
                vias: list[Any] = []
                ndr_name: str | None = None
                found_any = False
                for layer_k, cref, bit_off, _ in cand_n:
                    raw_body = _get_raw(cref.sha256)
                    if raw_body is None:
                        continue
                    for nr in decode_net_route_chunk(
                        b"",
                        chain.indices[layer_k],
                        raw_body=raw_body,
                        target_nets={net_name},
                        include_vias=True,
                        skip_bitset=chain.effective_tombs[layer_k],
                        skip_bit_offset=bit_off,
                    ):
                        found_any = True
                        segs.extend(nr.segments)
                        vias.extend(nr.vias)
                        ndr_name = ndr_name or nr.ndr_name
                    if found_any:
                        break
                if found_any:
                    uni_lmap = {nm: idx for idx, nm in enumerate(chain.unified_metal_layers)}
                    net_out = _net_route_info_summary(net_name, ndr_name, segs, vias, unified_layer_by_name=uni_lmap)
        chunks_read = len(entry_cache)

    return {
        "fp_version_id": str(fp_version_id),
        "fp_ver": index.fp_ver,
        "found": net_out is not None,
        "net": net_out,
        "hit": hit_out,
        "chunks_read": chunks_read,
    }


def _compress_net_route_gzip(payload: bytes) -> tuple[bytes, bool]:
    """Compress `DAFPNRB1` response using GIL-free Rust static-libz gzip (fallback Python zlib)."""
    if len(payload) < 4096:
        return payload, False
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "gzip_compress_rs"):
        gz = rs_mod.gzip_compress_rs(payload, 1)
    else:
        comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=31)
        gz = comp.compress(payload) + comp.flush()
    if len(gz) < len(payload):
        return gz, True
    return payload, False


def _iter_progressive_batches(items: Sequence[Any]) -> Any:
    """Yield progressively larger chunk slices (8 -> 16 -> 32 -> 64) so dense 2.5M-cell viewports
    hitting `max_segments` stop immediately without querying PostgreSQL for unneeded global chunks."""
    n = len(items)
    idx = 0
    step_idx = 0
    sizes = _NET_ROUTE_PROGRESSIVE_BATCH_SIZES
    while idx < n:
        sz = sizes[step_idx] if step_idx < len(sizes) else sizes[-1]
        yield items[idx : idx + sz]
        idx += sz
        if step_idx + 1 < len(sizes):
            step_idx += 1


def _pack_net_route_binary_fast(
    *,
    rs_mod: Any,
    rs_seg_chunks: list[bytes] | None,
    rs_via_chunks: list[bytes] | None,
    seg_f32: array | None,
    via_f32: array | None,
    net_count: int,
    chunks_read: int,
    chunks_total: int,
    truncated: bool,
    is_diff_mode: bool,
    meta: dict[str, Any],
) -> bytes:
    """Emit pre-bucketed `DAFPNRB1` binary via native Rust when available (zero JS sort on client),
    falling back transparently to pure Python `pack_net_route_render_binary`."""
    if (
        rs_mod is not None
        and sys.byteorder == "little"
        and rs_seg_chunks is not None
        and rs_via_chunks is not None
        and hasattr(rs_mod, "pack_net_route_render_binary_rs")
    ):
        meta_bytes = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return rs_mod.pack_net_route_render_binary_rs(
            rs_seg_chunks,
            rs_via_chunks,
            int(net_count),
            int(chunks_read),
            int(chunks_total),
            bool(truncated),
            bool(is_diff_mode),
            meta_bytes,
            True,
        )
    if seg_f32 is None:
        seg_f32 = array("f")
        for b in rs_seg_chunks or ():
            if b:
                seg_f32.frombytes(b)
        if sys.byteorder != "little" and seg_f32:
            seg_f32.byteswap()
    if via_f32 is None:
        via_f32 = array("f")
        for b in rs_via_chunks or ():
            if b:
                via_f32.frombytes(b)
        if sys.byteorder != "little" and via_f32:
            via_f32.byteswap()
    return pack_net_route_render_binary(
        seg_f32=seg_f32,
        via_f32=via_f32,
        net_count=net_count,
        chunks_read=chunks_read,
        chunks_total=chunks_total,
        truncated=truncated,
        meta=meta,
    )


def _query_version_net_routes_binary_impl(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
    *,
    accept_gzip: bool,
) -> tuple[bytes, bool]:
    """Zero-copy `DAFPNRB1` binary SoA endpoint for 60fps WebGL2 rendering (progressive spatial batching + Rust pre-bucketing + LRU caches)."""
    global _net_route_resp_cache_bytes, _net_route_gz_resp_cache_bytes
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        chain = _load_net_route_chain_for_fp(conn, schema, fp_row)
        index = chain.top

        want_up: set[str] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}

        target_set: set[str] | None = None
        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
        prefix_clean = body.net_prefix.strip() if body.net_prefix else None
        is_pure_viewport = body.bbox_um is not None and not body.net_names and not prefix_clean
        # Viewport pan/zoom does not need sample net names; skipping name decoding avoids huge UTF-8 overhead.
        want_net_names = body.include_net_names if body.include_net_names is not None else (not is_pure_viewport)

        resp_cache_key: tuple[Any, ...] | None = None
        if is_pure_viewport and body.bbox_um is not None:
            qbox = (
                round(body.bbox_um[0], 1),
                round(body.bbox_um[1], 1),
                round(body.bbox_um[2], 1),
                round(body.bbox_um[3], 1),
            )
            lkey = tuple(sorted(want_up)) if want_up is not None else None
            resp_cache_key = (
                schema,
                str(fp_version_id),
                index.pack_id,
                qbox,
                lkey,
                bool(body.include_vias),
                bool(want_net_names),
                body.max_nets,
                body.max_segments,
            )
            if accept_gzip:
                with _net_route_gz_resp_cache_lock:
                    cached_gz = _net_route_gz_resp_cache.get(resp_cache_key)
                    if cached_gz is not None:
                        _net_route_gz_resp_cache.move_to_end(resp_cache_key)
                        return cached_gz
            else:
                with _net_route_resp_cache_lock:
                    cached_resp = _net_route_resp_cache.get(resp_cache_key)
                    if cached_resp is not None:
                        _net_route_resp_cache.move_to_end(resp_cache_key)
                        return cached_resp, False

        cand_entries = _select_chain_layer_candidates(
            chain,
            target_set=target_set,
            prefix_clean=prefix_clean if target_set is None else None,
            bbox_um=body.bbox_um,
            want_layer_names_up=want_up,
        )

        rs_mod = get_rust_accel()
        use_rs_batch = rs_mod is not None and hasattr(rs_mod, "decode_net_route_chunks_batch_rs")
        rs_seg_chunks: list[bytes] = []
        rs_via_chunks: list[bytes] = []
        seg_f32 = array("f")
        via_f32 = array("f")
        sample_names: list[str] = []
        net_total = 0
        seg_total = 0
        via_total = 0
        chunks_read = 0
        cache_hits = 0
        truncated = False
        max_sample_names = 400 if want_net_names else 0
        # Cap viewport vias proportionally to segments so dense 2.5M-cell dies never ship 400K+ sub-pixel vias
        viewport_via_cap = max(200_000, body.max_segments) if is_pure_viewport else 0

        layer_metas_rs = (
            [build_rust_layer_meta_for_unified(idx_k, chain.unified_metal_layers) for idx_k in chain.indices]
            if use_rs_batch
            else None
        )
        want_data_bbox = body.bbox_um is None
        rs_min_x = rs_min_y = 1e30
        rs_max_x = rs_max_y = -1e30

        batch_iter = _iter_progressive_batches(cand_entries) if is_pure_viewport else (
            cand_entries[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
            for b_start in range(0, len(cand_entries), _NET_ROUTE_QUERY_CHUNK_BATCH)
        )
        for batch in batch_iter:
            rem_nets = body.max_nets - net_total
            rem_segs = body.max_segments - seg_total
            if rem_nets <= 0 or rem_segs <= 0:
                if is_pure_viewport:
                    truncated = True
                    break
                # Targeted query hit exact cap on previous batch: probe only without inflating counts if empty
                entries_map, batch_hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain.native_pid,
                    block_id=chain.native_bid,
                    sha256_hexes=[c.sha256 for _, c, _, _ in batch],
                )
                cache_hits += batch_hits
                if use_rs_batch and layer_metas_rs is not None:
                    probe_tasks = []
                    for layer_k, cref, bit_off, lfilt_k in batch:
                        cent = entries_map.get(cref.sha256)
                        if cent is None:
                            continue
                        cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                        probe_tasks.append(
                            (
                                layer_k,
                                cb,
                                is_fr,
                                sorted(lfilt_k) if lfilt_k is not None else None,
                                chain.effective_tombs[layer_k],
                                bit_off,
                            )
                        )
                    if probe_tasks:
                        p_out = rs_mod.decode_net_route_chunks_batch_rs(
                            layer_metas_rs,
                            probe_tasks,
                            target_set,
                            prefix_clean if target_set is None else None,
                            body.bbox_um,
                            False,
                            1,
                            1,
                            0,
                            None,
                            False,
                            0,
                            0,
                        )
                        if int(p_out["net_count"]) > 0 or int(p_out["segment_count"]) > 0 or bool(p_out["truncated"]):
                            truncated = True
                            break
                    continue
                truncated = True
                break
            entries_map, batch_hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=chain.native_pid,
                block_id=chain.native_bid,
                sha256_hexes=[c.sha256 for _, c, _, _ in batch],
            )
            chunks_read += len(entries_map)
            cache_hits += batch_hits
            if use_rs_batch and layer_metas_rs is not None:
                rem_vias = max(0, viewport_via_cap - via_total) if viewport_via_cap > 0 else 0
                want_vias_batch = bool(body.include_vias) and (viewport_via_cap == 0 or rem_vias > 0)
                tasks = []
                for layer_k, cref, bit_off, lfilt_k in batch:
                    cent = entries_map.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    tasks.append(
                        (
                            layer_k,
                            cb,
                            is_fr,
                            sorted(lfilt_k) if lfilt_k is not None else None,
                            chain.effective_tombs[layer_k],
                            bit_off,
                        )
                    )
                if tasks:
                    rs_out = rs_mod.decode_net_route_chunks_batch_rs(
                        layer_metas_rs,
                        tasks,
                        target_set,
                        prefix_clean if target_set is None else None,
                        body.bbox_um,
                        want_vias_batch,
                        int(rem_nets),
                        int(rem_segs),
                        int(max(0, max_sample_names - len(sample_names))),
                        None,
                        bool(want_data_bbox),
                        0,
                        int(rem_vias),
                    )
                    seg_b = rs_out["seg_f32_bytes"]
                    if seg_b:
                        rs_seg_chunks.append(seg_b)
                    via_b = rs_out["via_f32_bytes"]
                    if via_b:
                        rs_via_chunks.append(via_b)
                    net_total += int(rs_out["matched_nets"])
                    seg_total += int(rs_out["added_segs"])
                    via_total += int(rs_out["added_vias"])
                    if rs_out["sample_names"]:
                        sample_names.extend(rs_out["sample_names"])
                    bb = rs_out["data_bbox_um"]
                    if bb is not None:
                        rs_min_x = min(rs_min_x, bb[0])
                        rs_min_y = min(rs_min_y, bb[1])
                        rs_max_x = max(rs_max_x, bb[2])
                        rs_max_y = max(rs_max_y, bb[3])
                    if rs_out["truncated"]:
                        truncated = True
                        break
                continue

            for layer_k, cref, bit_off, lfilt_k in batch:
                cent = entries_map.get(cref.sha256)
                if cent is None:
                    continue
                rem_nets = body.max_nets - net_total
                rem_segs = body.max_segments - seg_total
                if rem_nets <= 0 or rem_segs <= 0:
                    truncated = True
                    break
                is_framed, cpayload = cent
                seg_start = len(seg_f32)
                via_start = len(via_f32)
                names_c, n_cnt, s_cnt, v_cnt, c_trunc = decode_net_route_chunk_into_arrays(
                    b"" if is_framed else cpayload,
                    chain.indices[layer_k],
                    seg_f32=seg_f32,
                    via_f32=via_f32,
                    target_nets=target_set,
                    net_prefix=prefix_clean if target_set is None else None,
                    bbox_um=body.bbox_um,
                    layer_indices=lfilt_k,
                    include_vias=body.include_vias and (viewport_via_cap == 0 or via_total < viewport_via_cap),
                    max_nets=rem_nets,
                    max_segments=rem_segs,
                    max_net_names=max(0, max_sample_names - len(sample_names)),
                    skip_bitset=chain.effective_tombs[layer_k],
                    skip_bit_offset=bit_off,
                    framed_bytes=cpayload if is_framed else None,
                )
                if len(seg_f32) > seg_start or len(via_f32) > via_start:
                    _remap_soa_layer_words(
                        seg_f32,
                        seg_start,
                        via_f32,
                        via_start,
                        chain.indices[layer_k],
                        chain.unified_metal_layers,
                    )
                net_total += n_cnt
                seg_total += s_cnt
                via_total += v_cnt
                if names_c:
                    sample_names.extend(names_c)
                if c_trunc:
                    truncated = True
                    break
            if truncated:
                break

    # Compute exact data bbox only for Net Search / Fit-to-Nets mode (Rust already computed it in batch mode)
    data_bbox: list[float] | None = None
    if want_data_bbox and (seg_total > 0 or seg_f32):
        if use_rs_batch and rs_min_x <= rs_max_x:
            data_bbox = [round(rs_min_x, 3), round(rs_min_y, 3), round(rs_max_x, 3), round(rs_max_y, 3)]
        elif seg_f32:
            min_x = min_y = 1e30
            max_x = max_y = -1e30
            for i in range(0, len(seg_f32), 6):
                x0, y0, x1, y1 = seg_f32[i], seg_f32[i + 1], seg_f32[i + 2], seg_f32[i + 3]
                if x0 < min_x:
                    min_x = x0
                if x1 < min_x:
                    min_x = x1
                if x0 > max_x:
                    max_x = x0
                if x1 > max_x:
                    max_x = x1
                if y0 < min_y:
                    min_y = y0
                if y1 < min_y:
                    min_y = y1
                if y0 > max_y:
                    max_y = y0
                if y1 > max_y:
                    max_y = y1
            data_bbox = [round(min_x, 3), round(min_y, 3), round(max_x, 3), round(max_y, 3)]

    meta_dict = {
        "mode": "routes",
        "fp_version_id": str(fp_version_id),
        "fp_ver": index.fp_ver,
        "pack_id": index.pack_id,
        "chunk_order": index.chunk_order,
        "metal_layers": chain.unified_metal_layers,
        "layer_default_widths_um": chain.unified_default_widths_um,
        "cache_hits": cache_hits,
        "overlay_depth": len(chain.indices) - 1,
        "data_bbox_um": data_bbox,
        "sample_nets": sample_names,
    }
    payload = _pack_net_route_binary_fast(
        rs_mod=rs_mod,
        rs_seg_chunks=rs_seg_chunks if use_rs_batch else None,
        rs_via_chunks=rs_via_chunks if use_rs_batch else None,
        seg_f32=None if use_rs_batch else seg_f32,
        via_f32=None if use_rs_batch else via_f32,
        net_count=net_total,
        chunks_read=chunks_read,
        chunks_total=chain.total_chunks,
        truncated=truncated,
        is_diff_mode=False,
        meta=meta_dict,
    )

    if accept_gzip:
        enc_bytes, is_gz = _compress_net_route_gzip(payload)
        if resp_cache_key is not None and len(enc_bytes) <= _NET_ROUTE_RESP_CACHE_MAX_BYTES // 3:
            with _net_route_gz_resp_cache_lock:
                prev_gz = _net_route_gz_resp_cache.pop(resp_cache_key, None)
                if prev_gz is not None:
                    _net_route_gz_resp_cache_bytes -= len(prev_gz[0])
                _net_route_gz_resp_cache[resp_cache_key] = (enc_bytes, is_gz)
                _net_route_gz_resp_cache_bytes += len(enc_bytes)
                while (
                    len(_net_route_gz_resp_cache) > _NET_ROUTE_RESP_CACHE_MAX_ITEMS * 3
                    or _net_route_gz_resp_cache_bytes > _NET_ROUTE_RESP_CACHE_MAX_BYTES
                ):
                    _, evicted_gz = _net_route_gz_resp_cache.popitem(last=False)
                    _net_route_gz_resp_cache_bytes -= len(evicted_gz[0])
        return enc_bytes, is_gz

    if resp_cache_key is not None and len(payload) <= _NET_ROUTE_RESP_CACHE_MAX_BYTES // 3:
        with _net_route_resp_cache_lock:
            prev = _net_route_resp_cache.pop(resp_cache_key, None)
            if prev is not None:
                _net_route_resp_cache_bytes -= len(prev)
            _net_route_resp_cache[resp_cache_key] = payload
            _net_route_resp_cache_bytes += len(payload)
            while (
                len(_net_route_resp_cache) > _NET_ROUTE_RESP_CACHE_MAX_ITEMS
                or _net_route_resp_cache_bytes > _NET_ROUTE_RESP_CACHE_MAX_BYTES
            ):
                _, evicted = _net_route_resp_cache.popitem(last=False)
                _net_route_resp_cache_bytes -= len(evicted)
    return payload, False


def query_version_net_routes_binary(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
) -> bytes:
    """Zero-copy `DAFPNRB1` binary SoA endpoint for 60fps WebGL2 rendering (uses spatial pruning + LRU caches)."""
    payload, _ = _query_version_net_routes_binary_impl(service, fp_version_id, body, accept_gzip=False)
    return payload


def query_version_net_routes_binary_encoded(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
    *,
    accept_gzip: bool,
) -> tuple[bytes, bool]:
    """HTTP transport helper returning `(payload_bytes, is_gzipped)` backed by pre-compressed viewport LRU cache."""
    return _query_version_net_routes_binary_impl(service, fp_version_id, body, accept_gzip=accept_gzip)


def _combine_chain_tomb_range(
    chain: _NetRouteOverlayChain, target_k: int, start_j: int, end_j: int
) -> tuple[bool, bytes | None]:
    """OR tombstones targeting layer `target_k` across descendant layers `start_j <= j < end_j`."""
    all_dead = False
    combined: bytes | None = None
    for j in range(start_j, end_j):
        tl_list = chain.layer_tombs[j]
        if not tl_list or target_k >= len(tl_list):
            continue
        tl = tl_list[target_k]
        if tl.mode == 2:
            return True, None
        if tl.mode == 1 and tl.bitset is not None:
            combined = bitset_or_bytes(combined, tl.bitset)
    return all_dead, combined


def _collect_overlay_diff_chunk_tasks(
    conn: Any,
    schema: str,
    chain_a: _NetRouteOverlayChain,
    chain_b: _NetRouteOverlayChain,
) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]], int, int, int, int]:
    """Collect minimal chunk decode tasks for Rust `diff_net_route_chunks_rs` using LCA tombstone pruning."""
    same_scope = (chain_a.native_pid == chain_b.native_pid) and (chain_a.native_bid == chain_b.native_bid)
    lca_len = 0
    if same_scope:
        max_lca = min(len(chain_a.indices), len(chain_b.indices))
        while lca_len < max_lca and chain_a.index_shas[lca_len] == chain_b.index_shas[lca_len]:
            lca_len += 1

    tasks_a: list[tuple[Any, ...]] = []
    tasks_b: list[tuple[Any, ...]] = []
    chunks_read = 0
    chunks_skipped = 0
    cache_hits = 0

    if lca_len > 0:
        for k in range(lca_len):
            idx_k = chain_a.indices[k]
            if not idx_k.chunks:
                continue
            net_cnt = sum(c.net_count for c in idx_k.chunks)
            n_bytes = (net_cnt + 7) // 8
            full_mask = (1 << net_cnt) - 1
            dead_lca, tomb_lca = _combine_chain_tomb_range(chain_a, k, k + 1, lca_len)
            if dead_lca:
                chunks_skipped += len(idx_k.chunks)
                continue
            dead_a, tomb_a = _combine_chain_tomb_range(chain_a, k, lca_len, len(chain_a.indices))
            dead_b, tomb_b = _combine_chain_tomb_range(chain_b, k, lca_len, len(chain_b.indices))

            live_lca = full_mask if tomb_lca is None else (full_mask & ~int.from_bytes(tomb_lca, "little"))
            alive_a = 0 if dead_a else (live_lca if tomb_a is None else (live_lca & ~int.from_bytes(tomb_a, "little")))
            alive_b = 0 if dead_b else (live_lca if tomb_b is None else (live_lca & ~int.from_bytes(tomb_b, "little")))
            need_a_int = alive_a & ~alive_b
            need_b_int = alive_b & ~alive_a
            if need_a_int == 0 and need_b_int == 0:
                chunks_skipped += len(idx_k.chunks)
                continue

            need_a_bs = need_a_int.to_bytes(n_bytes, "little") if need_a_int else None
            need_b_bs = need_b_int.to_bytes(n_bytes, "little") if need_b_int else None
            offs = chain_a.chunk_offsets[k]
            dirty_refs: list[tuple[Any, int, bool, bool]] = []
            for cref in idx_k.chunks:
                off = offs[cref.chunk_no]
                ha = bitset_slice_any_set(need_a_bs, off, cref.net_count) if need_a_bs is not None else False
                hb = bitset_slice_any_set(need_b_bs, off, cref.net_count) if need_b_bs is not None else False
                if ha or hb:
                    dirty_refs.append((cref, off, ha, hb))
                else:
                    chunks_skipped += 1
            if dirty_refs:
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain_a.native_pid,
                    block_id=chain_a.native_bid,
                    sha256_hexes=[c.sha256 for c, _, _, _ in dirty_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off, ha, hb in dirty_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    if ha:
                        tasks_a.append((k, cb, is_fr, None, None, 0, need_a_bs, off))
                    if hb:
                        tasks_b.append((k, cb, is_fr, None, None, 0, need_b_bs, off))

        for side_chain, dst_tasks in ((chain_a, tasks_a), (chain_b, tasks_b)):
            for k in range(lca_len, len(side_chain.indices)):
                if side_chain.all_dead[k]:
                    continue
                idx_k = side_chain.indices[k]
                if not idx_k.chunks:
                    continue
                tomb_k = side_chain.effective_tombs[k]
                offs_k = side_chain.chunk_offsets[k]
                live_refs = [
                    (c, offs_k[c.chunk_no])
                    for c in idx_k.chunks
                    if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
                ]
                if not live_refs:
                    continue
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=side_chain.native_pid,
                    block_id=side_chain.native_bid,
                    sha256_hexes=[c.sha256 for c, _ in live_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off in live_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                    dst_tasks.append((k, cb, is_fr, None, tomb_k, off, None, 0))
        return tasks_a, tasks_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits

    if len(chain_a.indices) == 1 and len(chain_b.indices) == 1:
        unchanged_shas, only_a, only_b = diff_net_route_indices(chain_a.top, chain_b.top)
        ea, ha = _load_net_route_chunk_entries(
            conn, schema, project_id=chain_a.native_pid, block_id=chain_a.native_bid, sha256_hexes=[c.sha256 for c in only_a]
        )
        eb, hb = _load_net_route_chunk_entries(
            conn, schema, project_id=chain_b.native_pid, block_id=chain_b.native_bid, sha256_hexes=[c.sha256 for c in only_b]
        )
        for cref in only_a:
            cent = ea.get(cref.sha256)
            if cent is not None:
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                tasks_a.append((0, cb, is_fr, None, None, 0, None, 0))
        for cref in only_b:
            cent = eb.get(cref.sha256)
            if cent is not None:
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                tasks_b.append((0, cb, is_fr, None, None, 0, None, 0))
        return tasks_a, tasks_b, len(only_a) + len(only_b), len(unchanged_shas), len(chain_b.top.chunks), ha + hb

    for side_chain, dst_tasks in ((chain_a, tasks_a), (chain_b, tasks_b)):
        for k in range(len(side_chain.indices)):
            if side_chain.all_dead[k]:
                continue
            idx_k = side_chain.indices[k]
            tomb_k = side_chain.effective_tombs[k]
            offs_k = side_chain.chunk_offsets[k]
            live_refs = [
                (c, offs_k[c.chunk_no])
                for c in idx_k.chunks
                if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
            ]
            if not live_refs:
                continue
            emap, hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=side_chain.native_pid,
                block_id=side_chain.native_bid,
                sha256_hexes=[c.sha256 for c, _ in live_refs],
            )
            cache_hits += hits
            chunks_read += len(emap)
            for cref, off in live_refs:
                cent = emap.get(cref.sha256)
                if cent is None:
                    continue
                cb, is_fr = prepare_rust_chunk_payload(cent[0], cent[1])
                dst_tasks.append((k, cb, is_fr, None, tomb_k, off, None, 0))
    return tasks_a, tasks_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits


def _collect_overlay_diff_nets(
    conn: Any,
    schema: str,
    chain_a: _NetRouteOverlayChain,
    chain_b: _NetRouteOverlayChain,
    *,
    include_vias: bool,
) -> tuple[dict[str, Any], dict[str, Any], int, int, int, int]:
    """Compute minimal `(nets_a, nets_b, chunks_read, chunks_skipped, total_chunks_b, cache_hits)`
    for comparing two overlay chains using Lowest Common Ancestor (LCA) 1-bit tombstone pruning."""
    same_scope = (chain_a.native_pid == chain_b.native_pid) and (chain_a.native_bid == chain_b.native_bid)
    lca_len = 0
    if same_scope:
        max_lca = min(len(chain_a.indices), len(chain_b.indices))
        while lca_len < max_lca and chain_a.index_shas[lca_len] == chain_b.index_shas[lca_len]:
            lca_len += 1

    nets_a: dict[str, Any] = {}
    nets_b: dict[str, Any] = {}
    chunks_read = 0
    chunks_skipped = 0
    cache_hits = 0

    if lca_len > 0:
        # Shared ancestor layers 0..lca_len-1: skip every net that stayed alive (or dead) in BOTH A and B!
        for k in range(lca_len):
            idx_k = chain_a.indices[k]
            if not idx_k.chunks:
                continue
            net_cnt = sum(c.net_count for c in idx_k.chunks)
            n_bytes = (net_cnt + 7) // 8
            full_mask = (1 << net_cnt) - 1
            dead_lca, tomb_lca = _combine_chain_tomb_range(chain_a, k, k + 1, lca_len)
            if dead_lca:
                chunks_skipped += len(idx_k.chunks)
                continue
            dead_a, tomb_a = _combine_chain_tomb_range(chain_a, k, lca_len, len(chain_a.indices))
            dead_b, tomb_b = _combine_chain_tomb_range(chain_b, k, lca_len, len(chain_b.indices))

            live_lca = full_mask if tomb_lca is None else (full_mask & ~int.from_bytes(tomb_lca, "little"))
            alive_a = 0 if dead_a else (live_lca if tomb_a is None else (live_lca & ~int.from_bytes(tomb_a, "little")))
            alive_b = 0 if dead_b else (live_lca if tomb_b is None else (live_lca & ~int.from_bytes(tomb_b, "little")))
            need_a_int = alive_a & ~alive_b
            need_b_int = alive_b & ~alive_a
            if need_a_int == 0 and need_b_int == 0:
                chunks_skipped += len(idx_k.chunks)
                continue

            need_a_bs = need_a_int.to_bytes(n_bytes, "little") if need_a_int else None
            need_b_bs = need_b_int.to_bytes(n_bytes, "little") if need_b_int else None
            offs = chain_a.chunk_offsets[k]
            dirty_refs: list[tuple[Any, int, bool, bool]] = []
            for cref in idx_k.chunks:
                off = offs[cref.chunk_no]
                ha = bitset_slice_any_set(need_a_bs, off, cref.net_count) if need_a_bs is not None else False
                hb = bitset_slice_any_set(need_b_bs, off, cref.net_count) if need_b_bs is not None else False
                if ha or hb:
                    dirty_refs.append((cref, off, ha, hb))
                else:
                    chunks_skipped += 1
            if dirty_refs:
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=chain_a.native_pid,
                    block_id=chain_a.native_bid,
                    sha256_hexes=[c.sha256 for c, _, _, _ in dirty_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off, ha, hb in dirty_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    rb = _entry_to_raw_body(cent)
                    if ha:
                        for nr in decode_net_route_chunk(
                            b"", idx_k, raw_body=rb, include_vias=include_vias, only_bitset=need_a_bs, only_bit_offset=off
                        ):
                            nets_a[nr.name] = nr
                    if hb:
                        for nr in decode_net_route_chunk(
                            b"", idx_k, raw_body=rb, include_vias=include_vias, only_bitset=need_b_bs, only_bit_offset=off
                        ):
                            nets_b[nr.name] = nr

        # Non-shared layers above LCA in A and B
        for side_chain, dst_map in ((chain_a, nets_a), (chain_b, nets_b)):
            for k in range(lca_len, len(side_chain.indices)):
                if side_chain.all_dead[k]:
                    continue
                idx_k = side_chain.indices[k]
                if not idx_k.chunks:
                    continue
                tomb_k = side_chain.effective_tombs[k]
                offs_k = side_chain.chunk_offsets[k]
                live_refs = [
                    (c, offs_k[c.chunk_no])
                    for c in idx_k.chunks
                    if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
                ]
                if not live_refs:
                    continue
                emap, hits = _load_net_route_chunk_entries(
                    conn,
                    schema,
                    project_id=side_chain.native_pid,
                    block_id=side_chain.native_bid,
                    sha256_hexes=[c.sha256 for c, _ in live_refs],
                )
                cache_hits += hits
                chunks_read += len(emap)
                for cref, off in live_refs:
                    cent = emap.get(cref.sha256)
                    if cent is None:
                        continue
                    for nr in decode_net_route_chunk(
                        b"",
                        idx_k,
                        raw_body=_entry_to_raw_body(cent),
                        include_vias=include_vias,
                        skip_bitset=tomb_k,
                        skip_bit_offset=off,
                    ):
                        dst_map[nr.name] = nr

        return nets_a, nets_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits

    # Disjoint roots (e.g. different revisions): fast chunk-SHA pruning when both are depth=0,
    # otherwise decode live nets from each chain skipping identical 100%-alive chunks.
    if len(chain_a.indices) == 1 and len(chain_b.indices) == 1:
        unchanged_shas, only_a, only_b = diff_net_route_indices(chain_a.top, chain_b.top)
        ea, ha = _load_net_route_chunk_entries(
            conn, schema, project_id=chain_a.native_pid, block_id=chain_a.native_bid, sha256_hexes=[c.sha256 for c in only_a]
        )
        eb, hb = _load_net_route_chunk_entries(
            conn, schema, project_id=chain_b.native_pid, block_id=chain_b.native_bid, sha256_hexes=[c.sha256 for c in only_b]
        )
        for cref in only_a:
            cent = ea.get(cref.sha256)
            if cent is not None:
                for nr in decode_net_route_chunk(b"", chain_a.top, raw_body=_entry_to_raw_body(cent), include_vias=include_vias):
                    nets_a[nr.name] = nr
        for cref in only_b:
            cent = eb.get(cref.sha256)
            if cent is not None:
                for nr in decode_net_route_chunk(b"", chain_b.top, raw_body=_entry_to_raw_body(cent), include_vias=include_vias):
                    nets_b[nr.name] = nr
        return nets_a, nets_b, len(only_a) + len(only_b), len(unchanged_shas), len(chain_b.top.chunks), ha + hb

    for side_chain, dst_map in ((chain_a, nets_a), (chain_b, nets_b)):
        for k in range(len(side_chain.indices)):
            if side_chain.all_dead[k]:
                continue
            idx_k = side_chain.indices[k]
            tomb_k = side_chain.effective_tombs[k]
            offs_k = side_chain.chunk_offsets[k]
            live_refs = [
                (c, offs_k[c.chunk_no])
                for c in idx_k.chunks
                if not (tomb_k is not None and bitset_slice_all_dead(tomb_k, offs_k[c.chunk_no], c.net_count))
            ]
            if not live_refs:
                continue
            emap, hits = _load_net_route_chunk_entries(
                conn,
                schema,
                project_id=side_chain.native_pid,
                block_id=side_chain.native_bid,
                sha256_hexes=[c.sha256 for c, _ in live_refs],
            )
            cache_hits += hits
            chunks_read += len(emap)
            for cref, off in live_refs:
                cent = emap.get(cref.sha256)
                if cent is None:
                    continue
                for nr in decode_net_route_chunk(
                    b"",
                    idx_k,
                    raw_body=_entry_to_raw_body(cent),
                    include_vias=include_vias,
                    skip_bitset=tomb_k,
                    skip_bit_offset=off,
                ):
                    dst_map[nr.name] = nr
    return nets_a, nets_b, chunks_read, chunks_skipped, chain_b.total_chunks, cache_hits


def diff_version_net_routes(
    service: Any,
    fp_version_id: UUID,
    compare_fp_version_id: UUID,
    *,
    max_changed_nets: int = 500,
    include_geometry: bool = False,
) -> dict[str, Any]:
    """Compute exact ECO routing diff between two versions (with LCA overlay pruning & CAS chunk skipping)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        row_b = service.db.record(conn, fp_version_id, kind="fp_version")
        row_a = service.db.record(conn, compare_fp_version_id, kind="fp_version")
        proj_b = service.db.record(conn, row_b["project_id"], kind="project")
        service.authorize(conn, proj_b, write=False)
        if row_a["project_id"] != row_b["project_id"]:
            proj_a = service.db.record(conn, row_a["project_id"], kind="project")
            service.authorize(conn, proj_a, write=False)

        chain_a = _load_net_route_chain_for_fp(conn, schema, row_a)
        chain_b = _load_net_route_chain_for_fp(conn, schema, row_b)
        if len(chain_a.indices) == 1 and len(chain_b.indices) == 1:
            idx_a, idx_b = chain_a.top, chain_b.top
            _, only_a, only_b = diff_net_route_indices(idx_a, idx_b)
            bytes_a = (
                read_cas_chunk_bytes(
                    conn, schema, project_id=chain_a.native_pid, block_id=chain_a.native_bid,
                    pack_family="net_route", sha256_hexes=[c.sha256 for c in only_a],
                )
                if only_a
                else {}
            )
            bytes_b = (
                read_cas_chunk_bytes(
                    conn, schema, project_id=chain_b.native_pid, block_id=chain_b.native_bid,
                    pack_family="net_route", sha256_hexes=[c.sha256 for c in only_b],
                )
                if only_b
                else {}
            )
            return diff_net_routes_from_chunks(
                idx_a,
                bytes_a,
                idx_b,
                bytes_b,
                max_changed_nets=max(1, min(5000, int(max_changed_nets))),
                include_geometry=bool(include_geometry),
            )

        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "diff_net_route_chunks_rs"):
            tasks_a, tasks_b, chunks_read, chunks_skipped, total_chunks_b, _ = _collect_overlay_diff_chunk_tasks(
                conn, schema, chain_a, chain_b
            )
            uni_layers = list(chain_b.unified_metal_layers)
            seen_u = set(uni_layers)
            for nm in chain_a.unified_metal_layers:
                if nm not in seen_u:
                    seen_u.add(nm)
                    uni_layers.append(nm)
            metas_a = [build_rust_layer_meta_for_unified(idx_k, uni_layers, include_via_masters=True) for idx_k in chain_a.indices]
            metas_b = [build_rust_layer_meta_for_unified(idx_k, uni_layers, include_via_masters=True) for idx_k in chain_b.indices]
            rs_res = rs_mod.diff_net_route_chunks_rs(
                uni_layers,
                metas_a,
                tasks_a,
                metas_b,
                tasks_b,
                True,
                max(1, min(5000, int(max_changed_nets))),
                250_000,
                False,
                bool(include_geometry),
                0,
            )
            return {
                "base_fp_ver": chain_a.top.fp_ver,
                "target_fp_ver": chain_b.top.fp_ver,
                "chunks_total_base": chain_a.total_chunks,
                "chunks_total_target": total_chunks_b,
                "chunks_unchanged_skipped": chunks_skipped,
                "chunks_decoded_base": chunks_read,
                "chunks_decoded_target": chunks_read,
                "chunks_read": chunks_read,
                "dedup_ratio_pct": round(100.0 * chunks_skipped / max(1, chunks_skipped + chunks_read), 2),
                "summary": {
                    "added_nets": int(rs_res["added_nets"]),
                    "removed_nets": int(rs_res["removed_nets"]),
                    "modified_nets": int(rs_res["modified_nets"]),
                    "unchanged_nets_in_dirty_chunks": int(rs_res["unchanged_nets_in_dirty_chunks"]),
                },
                "added": rs_res["added"],
                "removed": rs_res["removed"],
                "modified": rs_res["modified"],
            }

        nets_a, nets_b, chunks_read, chunks_skipped, total_chunks_b, _ = _collect_overlay_diff_nets(
            conn, schema, chain_a, chain_b, include_vias=True
        )

    idx_a = chain_a.top
    idx_b = chain_b.top
    limit = max(1, min(5000, int(max_changed_nets)))
    added: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    modified: list[dict[str, Any]] = []
    unchanged_in_dirty = 0
    total_added = 0
    total_removed = 0
    total_modified = 0

    def _net_sig(nr: Any) -> tuple[Any, ...]:
        return (
            nr.ndr_name,
            tuple((s.layer, s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um) for s in nr.segments),
            tuple((v.from_layer, v.to_layer, v.x_um, v.y_um, v.via_master) for v in nr.vias),
        )

    def _ser(nr: Any) -> dict[str, Any]:
        return {
            "ndr_name": nr.ndr_name,
            "segment_count": len(nr.segments),
            "via_count": len(nr.vias),
            "segments": [
                {
                    "layer": s.layer,
                    "x0": s.x0_um,
                    "y0": s.y0_um,
                    "x1": s.x1_um,
                    "y1": s.y1_um,
                    "width": s.width_um,
                    "o": s.orientation,
                }
                for s in nr.segments
            ],
            "vias": [
                {
                    "master": v.via_master,
                    "from_layer": v.from_layer,
                    "to_layer": v.to_layer,
                    "x": v.x_um,
                    "y": v.y_um,
                    "implicit": v.implicit,
                }
                for v in nr.vias
            ],
        }

    for name in sorted(set(nets_a.keys()) | set(nets_b.keys())):
        na = nets_a.get(name)
        nb = nets_b.get(name)
        if na is None and nb is not None:
            total_added += 1
            if len(added) < limit:
                item: dict[str, Any] = {
                    "net_name": name,
                    "after_segments": len(nb.segments),
                    "after_vias": len(nb.vias),
                }
                if include_geometry:
                    item["after"] = _ser(nb)
                added.append(item)
        elif nb is None and na is not None:
            total_removed += 1
            if len(removed) < limit:
                item = {
                    "net_name": name,
                    "before_segments": len(na.segments),
                    "before_vias": len(na.vias),
                }
                if include_geometry:
                    item["before"] = _ser(na)
                removed.append(item)
        elif na is not None and nb is not None:
            if _net_sig(na) == _net_sig(nb):
                unchanged_in_dirty += 1
                continue
            total_modified += 1
            if len(modified) < limit:
                item = {
                    "net_name": name,
                    "before_segments": len(na.segments),
                    "after_segments": len(nb.segments),
                    "before_vias": len(na.vias),
                    "after_vias": len(nb.vias),
                }
                if include_geometry:
                    item["before"] = _ser(na)
                    item["after"] = _ser(nb)
                modified.append(item)

    return {
        "base_fp_ver": idx_a.fp_ver,
        "target_fp_ver": idx_b.fp_ver,
        "chunks_total_base": chain_a.total_chunks,
        "chunks_total_target": total_chunks_b,
        "chunks_unchanged_skipped": chunks_skipped,
        "chunks_decoded_base": chunks_read,
        "chunks_decoded_target": chunks_read,
        "chunks_read": chunks_read,
        "dedup_ratio_pct": round(100.0 * chunks_skipped / max(1, chunks_skipped + chunks_read), 2),
        "summary": {
            "added_nets": total_added,
            "removed_nets": total_removed,
            "modified_nets": total_modified,
            "unchanged_nets_in_dirty_chunks": unchanged_in_dirty,
        },
        "added": added,
        "removed": removed,
        "modified": modified,
    }


def diff_version_net_routes_binary(
    service: Any,
    fp_version_id: UUID,
    compare_fp_version_id: UUID,
    *,
    max_changed_nets: int = 2000,
    max_segments: int = 250_000,
    include_vias: bool = True,
) -> bytes:
    """Compute ECO routing diff and emit packed `DAFPNRB1` binary SoA for instant WebGL2 ECO visualization.

    Tag mapping inside segment/via layer word (`layer_idx | (tag << 8)`):
      - `0` (NORMAL): unchanged context segment of a modified net
      - `1` (ADDED): segment/via of a newly added net
      - `2` (REMOVED): segment/via of a removed net
      - `3` (MODIFIED_NEW): new/rerouted segment/via in a modified net
      - `4` (MODIFIED_OLD): previous/replaced segment/via in a modified net
    """
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        row_b = service.db.record(conn, fp_version_id, kind="fp_version")
        row_a = service.db.record(conn, compare_fp_version_id, kind="fp_version")
        proj_b = service.db.record(conn, row_b["project_id"], kind="project")
        service.authorize(conn, proj_b, write=False)
        if row_a["project_id"] != row_b["project_id"]:
            proj_a = service.db.record(conn, row_a["project_id"], kind="project")
            service.authorize(conn, proj_a, write=False)

        chain_a = _load_net_route_chain_for_fp(conn, schema, row_a)
        chain_b = _load_net_route_chain_for_fp(conn, schema, row_b)
        idx_a = chain_a.top
        idx_b = chain_b.top

        # Unified metal layer index mapping (prefer target version order, append any base-only layers)
        metal_layers = list(chain_b.unified_metal_layers)
        layer_id_by_name = {nm: i for i, nm in enumerate(metal_layers)}
        for nm in chain_a.unified_metal_layers:
            if nm not in layer_id_by_name:
                layer_id_by_name[nm] = len(metal_layers)
                metal_layers.append(nm)

        seg_cap = max(1, min(500_000, int(max_segments)))
        net_cap = max(1, min(5000, int(max_changed_nets)))

        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "diff_net_route_chunks_rs"):
            tasks_a, tasks_b, chunks_read_diff, chunks_skipped_diff, chunks_total_b, cache_hits_diff = (
                _collect_overlay_diff_chunk_tasks(conn, schema, chain_a, chain_b)
            )
            metas_a = [build_rust_layer_meta_for_unified(idx_k, metal_layers, include_via_masters=True) for idx_k in chain_a.indices]
            metas_b = [build_rust_layer_meta_for_unified(idx_k, metal_layers, include_via_masters=True) for idx_k in chain_b.indices]
            rs_res = rs_mod.diff_net_route_chunks_rs(
                metal_layers,
                metas_a,
                tasks_a,
                metas_b,
                tasks_b,
                bool(include_vias),
                net_cap,
                seg_cap,
                True,
                False,
                0,
            )
            seg_b = rs_res["seg_f32_bytes"]
            via_b = rs_res["via_f32_bytes"]
            a_c = int(rs_res["added_nets"])
            r_c = int(rs_res["removed_nets"])
            m_c = int(rs_res["modified_nets"])
            return _pack_net_route_binary_fast(
                rs_mod=rs_mod,
                rs_seg_chunks=[seg_b] if seg_b else [],
                rs_via_chunks=[via_b] if via_b else [],
                seg_f32=None,
                via_f32=None,
                net_count=a_c + r_c + m_c,
                chunks_read=chunks_read_diff,
                chunks_total=chunks_total_b,
                truncated=bool(rs_res["truncated"]),
                is_diff_mode=True,
                meta={
                    "mode": "diff",
                    "base_fp_ver": idx_a.fp_ver,
                    "target_fp_ver": idx_b.fp_ver,
                    "metal_layers": metal_layers,
                    "layer_default_widths_um": chain_b.unified_default_widths_um,
                    "cache_hits": cache_hits_diff,
                    "chunks_unchanged_skipped": chunks_skipped_diff,
                    "dedup_ratio_pct": round(100.0 * chunks_skipped_diff / max(1, chunks_skipped_diff + chunks_read_diff), 2),
                    "data_bbox_um": rs_res["data_bbox_um"],
                    "summary": {
                        "added_nets": a_c,
                        "removed_nets": r_c,
                        "modified_nets": m_c,
                        "unchanged_nets_in_dirty_chunks": int(rs_res["unchanged_nets_in_dirty_chunks"]),
                    },
                    "changed_nets": rs_res["changed_nets"],
                },
            )

        nets_a, nets_b, chunks_read_diff, chunks_skipped_diff, chunks_total_b, cache_hits_diff = _collect_overlay_diff_nets(
            conn, schema, chain_a, chain_b, include_vias=include_vias
        )

    def _seg_key(s: Any) -> tuple[str, float, float, float, float, float]:
        return (s.layer, s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um)

    def _via_key(v: Any) -> tuple[str, str, float, float, str]:
        return (v.from_layer, v.to_layer, v.x_um, v.y_um, v.via_master)

    seg_f32 = array("f")
    via_f32 = array("f")
    truncated = False

    added_cnt = removed_cnt = modified_cnt = unchanged_in_dirty = 0
    changed_nets_meta: list[dict[str, Any]] = []
    g_min_x = g_min_y = 1e30
    g_max_x = g_max_y = -1e30

    def _emit_seg(s: Any, tag: int) -> None:
        nonlocal g_min_x, g_min_y, g_max_x, g_max_y
        li = layer_id_by_name.get(s.layer, s.layer_idx) & 0xFF
        seg_f32.extend((s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um, float(li | (tag << 8))))
        if s.x0_um < g_min_x:
            g_min_x = s.x0_um
        if s.x1_um < g_min_x:
            g_min_x = s.x1_um
        if s.x0_um > g_max_x:
            g_max_x = s.x0_um
        if s.x1_um > g_max_x:
            g_max_x = s.x1_um
        if s.y0_um < g_min_y:
            g_min_y = s.y0_um
        if s.y1_um < g_min_y:
            g_min_y = s.y1_um
        if s.y0_um > g_max_y:
            g_max_y = s.y0_um
        if s.y1_um > g_max_y:
            g_max_y = s.y1_um

    def _emit_via(v: Any, tag: int) -> None:
        fl = layer_id_by_name.get(v.from_layer, v.from_layer_idx) & 0xFF
        tl = layer_id_by_name.get(v.to_layer, v.to_layer_idx) & 0xFF
        via_f32.extend((v.x_um, v.y_um, float(fl), float(tl | (tag << 8))))

    def _net_bbox(segs: list[Any], vias: list[Any]) -> list[float] | None:
        lx = ly = 1e30
        hx = hy = -1e30
        for s in segs:
            if s.x0_um < lx:
                lx = s.x0_um
            if s.x1_um < lx:
                lx = s.x1_um
            if s.x0_um > hx:
                hx = s.x0_um
            if s.x1_um > hx:
                hx = s.x1_um
            if s.y0_um < ly:
                ly = s.y0_um
            if s.y1_um < ly:
                ly = s.y1_um
            if s.y0_um > hy:
                hy = s.y0_um
            if s.y1_um > hy:
                hy = s.y1_um
        for v in vias:
            if v.x_um < lx:
                lx = v.x_um
            if v.x_um > hx:
                hx = v.x_um
            if v.y_um < ly:
                ly = v.y_um
            if v.y_um > hy:
                hy = v.y_um
        return [round(lx, 3), round(ly, 3), round(hx, 3), round(hy, 3)] if lx <= hx else None

    for name in sorted(set(nets_a.keys()) | set(nets_b.keys())):
        na = nets_a.get(name)
        nb = nets_b.get(name)
        if na is None and nb is not None:
            added_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "added",
                    "before_segments": 0,
                    "after_segments": len(nb.segments),
                    "bbox_um": _net_bbox(nb.segments, nb.vias),
                })
            if not truncated:
                for s in nb.segments:
                    if len(seg_f32) // 6 >= seg_cap:
                        truncated = True
                        break
                    _emit_seg(s, NET_ROUTE_TAG_ADDED)
                if include_vias and not truncated:
                    for v in nb.vias:
                        _emit_via(v, NET_ROUTE_TAG_ADDED)
        elif nb is None and na is not None:
            removed_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "removed",
                    "before_segments": len(na.segments),
                    "after_segments": 0,
                    "bbox_um": _net_bbox(na.segments, na.vias),
                })
            if not truncated:
                for s in na.segments:
                    if len(seg_f32) // 6 >= seg_cap:
                        truncated = True
                        break
                    _emit_seg(s, NET_ROUTE_TAG_REMOVED)
                if include_vias and not truncated:
                    for v in na.vias:
                        _emit_via(v, NET_ROUTE_TAG_REMOVED)
        elif na is not None and nb is not None:
            keys_a = {_seg_key(s) for s in na.segments}
            keys_b = {_seg_key(s) for s in nb.segments}
            vkeys_a = {_via_key(v) for v in na.vias}
            vkeys_b = {_via_key(v) for v in nb.vias}
            if na.ndr_name == nb.ndr_name and keys_a == keys_b and vkeys_a == vkeys_b:
                unchanged_in_dirty += 1
                continue
            modified_cnt += 1
            if len(changed_nets_meta) < net_cap:
                changed_nets_meta.append({
                    "name": name,
                    "status": "modified",
                    "before_segments": len(na.segments),
                    "after_segments": len(nb.segments),
                    "bbox_um": _net_bbox(na.segments + nb.segments, na.vias + nb.vias),
                })
            if not truncated:
                # Emit unchanged context first, then old replaced segments, then new rerouted segments on top
                for s in nb.segments:
                    if _seg_key(s) in keys_a:
                        if len(seg_f32) // 6 >= seg_cap:
                            truncated = True
                            break
                        _emit_seg(s, NET_ROUTE_TAG_NORMAL)
                if not truncated:
                    for s in na.segments:
                        if _seg_key(s) not in keys_b:
                            if len(seg_f32) // 6 >= seg_cap:
                                truncated = True
                                break
                            _emit_seg(s, NET_ROUTE_TAG_MODIFIED_OLD)
                if not truncated:
                    for s in nb.segments:
                        if _seg_key(s) not in keys_a:
                            if len(seg_f32) // 6 >= seg_cap:
                                truncated = True
                                break
                            _emit_seg(s, NET_ROUTE_TAG_MODIFIED_NEW)
                if include_vias and not truncated:
                    for v in na.vias:
                        if _via_key(v) not in vkeys_b:
                            _emit_via(v, NET_ROUTE_TAG_MODIFIED_OLD)
                    for v in nb.vias:
                        if _via_key(v) not in vkeys_a:
                            _emit_via(v, NET_ROUTE_TAG_MODIFIED_NEW)

    data_bbox = [round(g_min_x, 3), round(g_min_y, 3), round(g_max_x, 3), round(g_max_y, 3)] if g_min_x <= g_max_x else None
    return pack_net_route_render_binary(
        seg_f32=seg_f32,
        via_f32=via_f32,
        net_count=added_cnt + removed_cnt + modified_cnt,
        chunks_read=chunks_read_diff,
        chunks_total=chunks_total_b,
        truncated=truncated,
        meta={
            "mode": "diff",
            "base_fp_ver": idx_a.fp_ver,
            "target_fp_ver": idx_b.fp_ver,
            "metal_layers": metal_layers,
            "layer_default_widths_um": chain_b.unified_default_widths_um,
            "cache_hits": cache_hits_diff,
            "chunks_unchanged_skipped": chunks_skipped_diff,
            "dedup_ratio_pct": round(100.0 * chunks_skipped_diff / max(1, chunks_skipped_diff + chunks_read_diff), 2),
            "data_bbox_um": data_bbox,
            "summary": {
                "added_nets": added_cnt,
                "removed_nets": removed_cnt,
                "modified_nets": modified_cnt,
                "unchanged_nets_in_dirty_chunks": unchanged_in_dirty,
            },
            "changed_nets": changed_nets_meta,
        },
    )


def save_checklist_template(service: Any, project_id: UUID, body: SaveChecklistTemplateInput, actor: str) -> dict[str, Any]:
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        service.lock(conn, ["fp_checklist_template", str(project_id)])
        existing = service.db.records(conn, "fp_checklist_template", project_id=project_id, latest=True, limit=1)
        payload = body.model_dump(mode="python", exclude_none=True)
        if isinstance(payload.get("copied_from"), dict) and not payload["copied_from"].get("copied_at"):
            payload["copied_from"]["copied_at"] = datetime.now(timezone.utc).isoformat()
        fields: dict[str, Any] = {"project_id": project_id, "state": "active"}
        if existing:
            prev = existing[0]
            fields.update(entity_id=prev["entity_id"], revision=prev["revision"] + 1, row_version=prev["row_version"] + 1, previous_id=prev["id"])
        saved = service.db.insert_record(conn, "fp_checklist_template", payload, actor, **fields)
        return saved["payload"]


def list_reusable_checklist_sources(
    service: Any,
    target_project_id: UUID | None = None,
) -> dict[str, Any]:
    """List authorized projects with their checklist templates and reusable version view summaries."""
    with service.db.connect() as conn:
        proj_rows = service.all_records(conn, "project")
        baseline_id: str | None = None
        if target_project_id is not None:
            try:
                target_proj = service.db.record(conn, target_project_id, kind="project")
                raw_base = (target_proj.get("payload") or {}).get("baseline_project_id")
                if raw_base:
                    baseline_id = str(raw_base)
            except (DomainError, ReviewError):
                baseline_id = None

        tpl_by_proj: dict[str, dict[str, Any]] = {}
        for row in service.all_records(conn, "fp_checklist_template", latest=True):
            pid = str(row.get("project_id") or "")
            if pid and pid not in tpl_by_proj:
                tpl_by_proj[pid] = row

        block_name_by_id: dict[str, str] = {}
        for brow in service.all_records(conn, "block"):
            block_name_by_id[str(brow["id"])] = str((brow.get("payload") or {}).get("name") or "")

        review_by_fp: dict[str, dict[str, Any]] = {}
        for rrow in service.all_records(conn, "fp_review", latest=True):
            fid = str(rrow.get("parent_id") or "")
            if fid and fid not in review_by_fp:
                review_by_fp[fid] = rrow

        versions_by_proj: dict[str, list[dict[str, Any]]] = {}
        for vrow in service.all_records(conn, "fp_version"):
            if vrow.get("state") == "archived":
                continue
            vid = str(vrow["id"])
            rev_row = review_by_fp.get(vid)
            if not rev_row:
                continue
            rpay = rev_row.get("payload") or {}
            cviews = sanitize_checklist_views(rpay.get("checklist_views"), strip_design_specific=False)
            custom = sanitize_custom_views(rpay.get("custom_views"), strip_design_specific=False)
            ahb = sanitize_ahb_sram_list(rpay.get("ahb_sram_list"), strip_design_specific=False)
            summary = summarize_reusable_settings(cviews, custom, ahb)
            if not (summary["total_view_count"] or summary["custom_view_count"] or summary["ahb_sram_count"]):
                continue
            vp = vrow.get("payload") or {}
            bid = str(vrow.get("block_id") or "")
            pid = str(vrow.get("project_id") or "")
            versions_by_proj.setdefault(pid, []).append({
                "fp_version_id": vid,
                "block_id": bid,
                "block_name": block_name_by_id.get(bid) or vp.get("design_name") or "",
                "fp_ver": vp.get("fp_ver") or "",
                "step": _row_stage_key(vp),
                "net_ver": vp.get("net_ver") or vp.get("linked_net_ver"),
                "revision": vp.get("revision") or vp.get("linked_revision"),
                "layout": vp.get("layout") or vp.get("linked_layout"),
                "eco_num": vp.get("eco_num") or vp.get("linked_eco_num"),
                "scope_kind": vp.get("scope_kind") or "subblock",
                "summary": summary,
                "updated_at": rev_row.get("updated_at") or rev_row.get("created_at"),
                "updated_by": rev_row.get("updated_by") or rev_row.get("created_by") or "",
            })

        projects_out: list[dict[str, Any]] = []
        for prow in proj_rows:
            if prow.get("state") == "archived":
                continue
            pid = str(prow["id"])
            pname = str((prow.get("payload") or {}).get("name") or "")
            trow = tpl_by_proj.get(pid)
            tp = (trow.get("payload") or {}) if trow else {}
            tpl_out: dict[str, Any] = {
                "top_items": list(tp.get("top_items") or DEFAULT_TOP_CHECKLIST),
                "subblock_items": list(tp.get("subblock_items") or DEFAULT_SUBBLOCK_CHECKLIST),
            }
            if isinstance(tp.get("copied_from"), dict):
                tpl_out["copied_from"] = tp["copied_from"]
            pvers = versions_by_proj.get(pid, [])
            pvers.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
            projects_out.append({
                "project_id": pid,
                "project_name": pname,
                "is_baseline": bool(baseline_id and pid == baseline_id),
                "is_current": bool(target_project_id and pid == str(target_project_id)),
                "has_custom_template": trow is not None,
                "template_updated_at": (trow.get("updated_at") or trow.get("created_at")) if trow else None,
                "template_updated_by": (trow.get("updated_by") or trow.get("created_by") or "") if trow else "",
                "checklist_template": tpl_out,
                "versions": pvers[:40],
            })

        projects_out.sort(
            key=lambda p: (
                0 if p["is_baseline"] else 1,
                1 if p["is_current"] else 0,
                0 if (p["has_custom_template"] or p["versions"]) else 1,
                p["project_name"].lower(),
            )
        )
        return {"projects": projects_out, "baseline_project_id": baseline_id}


def get_reusable_review_settings(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    """Return sanitized reusable checklist & view settings from an authorized source FP version.

    Review verdicts, comments, summary notes, pins, and absolute-coordinate datapaths are never returned.
    """
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        blk = service.db.record(conn, fp_row["block_id"], kind="block")
        vp = fp_row.get("payload") or {}
        tpl = _load_checklist_template(service, conn, fp_row["project_id"])
        rev_rows = service.db.records(conn, "fp_review", parent_id=fp_version_id, latest=True, limit=1)
        rpay = rev_rows[0]["payload"] if rev_rows else {}

        cviews = sanitize_checklist_views(rpay.get("checklist_views"), strip_design_specific=False)
        custom = sanitize_custom_views(rpay.get("custom_views"), strip_design_specific=False)
        ahb = sanitize_ahb_sram_list(rpay.get("ahb_sram_list"), strip_design_specific=False)
        return {
            "source_meta": {
                "project_id": str(fp_row["project_id"]),
                "project_name": (proj.get("payload") or {}).get("name") or "",
                "block_id": str(fp_row["block_id"]),
                "block_name": (blk.get("payload") or {}).get("name") or vp.get("design_name") or "",
                "fp_version_id": str(fp_row["id"]),
                "fp_ver": vp.get("fp_ver") or "",
                "step": _row_stage_key(vp),
                "net_ver": vp.get("net_ver") or vp.get("linked_net_ver"),
                "revision": vp.get("revision") or vp.get("linked_revision"),
                "layout": vp.get("layout") or vp.get("linked_layout"),
                "eco_num": vp.get("eco_num") or vp.get("linked_eco_num"),
                "scope_kind": vp.get("scope_kind") or "subblock",
            },
            "checklist_template": tpl,
            "checklist_views": cviews,
            "custom_views": custom,
            "ahb_sram_list": ahb,
            "summary": summarize_reusable_settings(cviews, custom, ahb),
        }


def save_review(service: Any, fp_version_id: UUID, body: SaveFloorplanReviewInput, actor: str) -> dict[str, Any]:
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        service.lock(conn, ["fp_review", str(fp_version_id)])
        existing = service.db.records(conn, "fp_review", parent_id=fp_version_id, latest=True, limit=1)
        payload = body.model_dump(mode="python")
        fields: dict[str, Any] = {
            "parent_id": fp_version_id,
            "project_id": fp_row["project_id"],
            "block_id": fp_row["block_id"],
            "state": body.overall_verdict.lower(),
        }
        if existing:
            prev = existing[0]
            fields.update(entity_id=prev["entity_id"], revision=prev["revision"] + 1, row_version=prev["row_version"] + 1, previous_id=prev["id"])
        saved = service.db.insert_record(conn, "fp_review", payload, actor, **fields)
        return {"id": str(saved["id"]), "row_version": saved["row_version"], **saved["payload"]}


def _load_master_scene(conn: Any, schema: str, fp_row: dict[str, Any]) -> FloorplanScene:
    p = fp_row["payload"]
    if not p.get("master_artifact_id"):
        raise DomainError("No vector floorplan scene is attached to this version.", code="scene_not_found", status_code=404)
    aid = UUID(str(p["master_artifact_id"]))
    row = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(sql.SQL("SELECT metadata FROM {} WHERE id=%s").format(tbl), (aid,)).fetchone()
    if not row:
        # [TEMP_ARTIFACT_FALLBACK]
        row = temp_get_artifact(conn, schema, aid, include_bytes=False)
    if not row or not row["metadata"]:
        raise DomainError("Master floorplan scene metadata not found.", code="scene_not_found", status_code=404)
    return FloorplanScene.model_validate(row["metadata"])


def save_proposal(service: Any, fp_version_id: UUID, body: SavePlacementProposalInput, actor: str) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        scene = _load_master_scene(conn, schema, fp_row)
        collisions = check_placement_collisions(scene, body.overrides)
        orig_by_name = {m.inst_name: m for m in scene.macros}
        changed_count = sum(
            1 for ov in body.overrides
            if ov.inst_name in orig_by_name and is_macro_modified(orig_by_name[ov.inst_name], ov)
        )
        payload = {
            "title": body.title.strip(),
            "note": body.note,
            "overrides": [ov.model_dump(mode="python") for ov in body.overrides],
            "changed_count": changed_count,
            "out_of_bounds_count": len(collisions["out_of_bounds"]),
            "overlap_count": len(collisions["overlaps"]),
            "collisions": collisions,
        }
        fields: dict[str, Any] = {
            "parent_id": fp_version_id,
            "project_id": fp_row["project_id"],
            "block_id": fp_row["block_id"],
            "state": "active",
        }
        if body.proposal_id:
            prev = service.db.record(conn, body.proposal_id, kind="fp_proposal")
            latest_prev = service.db.latest_record(conn, "fp_proposal", prev["entity_id"], lock=True)
            fields.update(
                entity_id=latest_prev["entity_id"],
                revision=latest_prev["revision"] + 1,
                row_version=latest_prev["row_version"] + 1,
                previous_id=latest_prev["id"],
            )
        saved = service.db.insert_record(conn, "fp_proposal", payload, actor, **fields)
        return {"id": str(saved["id"]), "entity_id": str(saved["entity_id"]), "row_version": saved["row_version"], **saved["payload"]}


def export_proposal_script(
    service: Any,
    proposal_id: UUID,
    *,
    fmt: Literal["innovus", "icc2", "csv"] = "innovus",
    only_changed: bool = False,
    clean_slate: bool = False,
) -> tuple[str, str, str]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        prop = service.db.record(conn, proposal_id, kind="fp_proposal")
        proj = service.db.record(conn, prop["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        fp_row = service.db.record(conn, prop["parent_id"], kind="fp_version")
        scene = _load_master_scene(conn, schema, fp_row)
        overrides = [MacroOverride.model_validate(item) for item in (prop["payload"].get("overrides") or [])]
        title = prop["payload"].get("title") or "proposal"
        fp_ver = fp_row["payload"].get("fp_ver") or "fp"
        safe_base = f"{scene.design_name}_{fp_ver}{'_clean_slate' if clean_slate else ''}"
        if fmt == "innovus":
            return (export_innovus_tcl(scene, overrides, proposal_title=title, only_changed=only_changed, clean_slate=clean_slate), f"{safe_base}_innovus.tcl", "text/plain; charset=utf-8")
        if fmt == "icc2":
            return (export_icc2_tcl(scene, overrides, proposal_title=title, only_changed=only_changed, clean_slate=clean_slate), f"{safe_base}_icc2.tcl", "text/plain; charset=utf-8")
        return (export_delta_csv(scene, overrides), f"{safe_base}_delta.csv", "text/csv; charset=utf-8")


def upload_web_attachment(service: Any, fp_version_id: UUID, body: UploadWebAttachmentInput, actor: str) -> dict[str, Any]:
    try:
        raw_bytes = base64.b64decode(body.content_base64, validate=True)
    except Exception as exc:
        raise DomainError("Invalid base64 image payload.", code="invalid_image", status_code=422) from exc
    reject_raw_def_or_lef(raw_bytes, body.filename)
    if not raw_bytes or len(raw_bytes) > 16 * 1024 * 1024:
        raise DomainError("Image size must be between 1 byte and 16 MiB.", code="file_too_large", status_code=413)

    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        if not _artifact_table_exists(conn, schema) and not is_temp_fallback_enabled():  # [TEMP_ARTIFACT_FALLBACK]
            raise DomainError("di_design_artifact table is not provisioned in PostgreSQL yet.", code="table_not_provisioned", status_code=503)
        p = fp_row["payload"]
        stage = p.get("design_stage") or _row_stage_key(p)
        raw_view_name = body.view_name.strip()
        is_legacy_scoped = str(p.get("master_view_name") or "").endswith(":vector_master")
        stored_view = scoped_view_name(stage, raw_view_name) if (is_legacy_scoped and stage) else raw_view_name
        stored_web_bytes = raw_bytes
        att_meta: dict[str, Any] = {
            "fp_ver": p.get("fp_ver") or "",
            "design_stage": stage,
            "logical_view_name": raw_view_name,
        }
        if body.mime_type == "image/svg+xml":
            if raw_bytes.startswith(b"\x1f\x8b"):
                raw_svg = _decompress_gzip_bounded(raw_bytes, 16 * 1024 * 1024)
                reject_raw_def_or_lef(raw_svg, body.filename)
                att_meta.update(svg_content_encoding="gzip", svg_uncompressed_bytes=len(raw_svg))
            else:
                gz_svg = gzip.compress(raw_bytes, compresslevel=6, mtime=0)
                if len(gz_svg) < len(raw_bytes):
                    stored_web_bytes = gz_svg
                    att_meta.update(svg_content_encoding="gzip", svg_uncompressed_bytes=len(raw_bytes))
        art = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=p["native_project_id"],
            block_id=p["native_block_id"],
            fp_ver=p.get("fp_ver"),
            version_id=p.get("artifact_version_id"),
            design_stage=stage,
            tool_name=p.get("tool_name"),
            net_ver=p.get("net_ver") or p.get("linked_net_ver"),
            revision=p.get("revision") or p.get("linked_revision"),
            eco_num=p.get("eco_num") or p.get("linked_eco_num"),
            layout=p.get("layout") or p.get("linked_layout"),
            area_project_id=fp_row["project_id"],
            area_block_id=fp_row["block_id"],
            area_version_id=UUID(str(p.get("area_version_id") or p["linked_area_version_id"])) if (p.get("area_version_id") or p.get("linked_area_version_id")) else None,
            area_upload_id=UUID(str(p["linked_area_upload_id"])) if p.get("linked_area_upload_id") else None,
            artifact_kind=body.artifact_kind,
            view_name=stored_view,
            title=body.title.strip() or raw_view_name,
            caption=body.caption.strip(),
            metadata=att_meta,
            original_filename=body.filename.strip(),
            mime_type=body.mime_type,
            width_px=None,
            height_px=None,
            artifact_bytes=stored_web_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )
    return {"artifact_id": str(art["id"]), "deduplicated": art["deduplicated"], "byte_length": art["byte_length"]}


def save_confluence_config(service: Any, project_id: UUID, body: SaveConfluenceConfigInput, actor: str) -> dict[str, Any]:
    space_key, parent_page_id = parse_confluence_parent_config(body.parent_url_or_id, body.space_key)
    if body.parent_url_or_id.strip() and not parent_page_id:
        raise DomainError(
            "Provide a numeric parent pageId or a Confluence URL containing ?pageId=... or /pages/<id> (GET lookup is disabled under Create-Only policy).",
            code="invalid_confluence_target",
            status_code=422,
        )
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        if body.block_id:
            blk = service.db.record(conn, body.block_id, kind="block")
            if blk["project_id"] != project_id:
                raise DomainError("Block does not belong to project.", code="scope_mismatch", status_code=422)
        ckey = digest(["fp_confluence_config", str(project_id), str(body.block_id or "project")])
        advisory_lock(conn, ckey)
        existing = existing_dedupe(service.db.raw, conn, "fp_confluence_config", ckey, lock=True)
        payload = {
            "space_key": space_key,
            "parent_page_id": parent_page_id,
            "raw_url": body.parent_url_or_id.strip(),
        }
        if existing:
            saved = service.db.update_record(conn, existing["id"], actor, payload=payload)
        else:
            saved = service.db.insert_record(
                conn, "fp_confluence_config", payload, actor,
                state="active", project_id=project_id, block_id=body.block_id, dedupe_key=ckey,
            )
        return saved["payload"]


def _normalize_target_lvt_pct(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    if not isfinite(val) or val < 0.1 or val > 100.0:
        return None
    return round(val, 1)


def save_block_settings(service: Any, project_id: UUID, body: SaveBlockSettingsInput, actor: str) -> dict[str, Any]:
    target_lvt: float | None = None
    if body.target_lvt_pct is not None:
        if not isfinite(body.target_lvt_pct):
            raise DomainError("target_lvt_pct must be a finite percentage between 0.1 and 100.", code="invalid_target_lvt_pct", status_code=422)
        target_lvt = round(float(body.target_lvt_pct), 1)
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        blk = service.db.record(conn, body.block_id, kind="block")
        if blk["project_id"] != project_id:
            raise DomainError("Block does not belong to project.", code="scope_mismatch", status_code=422)
        ckey = digest(["fp_block_settings", str(project_id), str(body.block_id)])
        advisory_lock(conn, ckey)
        existing = existing_dedupe(service.db.raw, conn, "fp_block_settings", ckey, lock=True)
        payload = dict(existing.get("payload") or {}) if existing else {}
        payload["target_lvt_pct"] = target_lvt
        if existing:
            saved = service.db.update_record(conn, existing["id"], actor, payload=payload)
        else:
            saved = service.db.insert_record(
                conn, "fp_block_settings", payload, actor,
                state="active", project_id=project_id, block_id=body.block_id, dedupe_key=ckey,
            )
        return {
            "block_id": str(body.block_id),
            "target_lvt_pct": _normalize_target_lvt_pct((saved.get("payload") or {}).get("target_lvt_pct")),
        }


def _build_confluence_package(
    service: Any,
    conn: Any,
    fp_row: dict[str, Any],
    opts: ConfluencePublishOptionsInput,
    reviewer: str,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    proj = service.db.record(conn, fp_row["project_id"], kind="project")
    blk = service.db.record(conn, fp_row["block_id"], kind="block")
    proj_name = (proj.get("payload") or {}).get("name") or "Project"
    blk_name = (blk.get("payload") or {}).get("name") or "Block"
    p = fp_row["payload"]
    is_top = p.get("scope_kind") == "top" or is_project_top_block(proj, blk)

    # Resolve block override -> project default Confluence parent
    conf_rows = service.db.records(conn, "fp_confluence_config", project_id=fp_row["project_id"], latest=True, limit=50)
    blk_conf = next((r["payload"] for r in conf_rows if str(r.get("block_id")) == str(fp_row["block_id"]) and (r["payload"].get("parent_page_id"))), None)
    proj_conf = next((r["payload"] for r in conf_rows if r.get("block_id") is None and (r["payload"].get("parent_page_id"))), None)
    effective_conf = blk_conf or proj_conf or {"space_key": "", "parent_page_id": "", "raw_url": ""}

    # Determine next local Rev.N (Create-Only never calls GET on Confluence)
    prior_pubs = service.all_records(conn, "fp_confluence_publish", parent_id=fp_row["id"])
    publish_rev = len(prior_pubs) + 1
    now_kst = datetime.now(KST).strftime("%Y-%m-%d %H:%M")
    suffix = f" · {opts.title_suffix.strip()}" if opts.title_suffix.strip() else ""
    title = f"[{proj_name}][{blk_name}] Floorplan Review - {p['fp_ver']}{suffix} (Rev.{publish_rev} · {now_kst})"

    if opts.live_review is not None:
        rev_payload = opts.live_review.model_dump(mode="python")
    else:
        rev_rows = service.db.records(conn, "fp_review", parent_id=fp_row["id"], latest=True, limit=1)
        rev_payload = rev_rows[0]["payload"] if rev_rows else {}

    # Merge project checklist template with current review verdicts so all active Confluence review items are present
    tpl_all = _load_checklist_template(service, conn, fp_row["project_id"])
    tpl_items = [x for x in (tpl_all["top_items"] if is_top else tpl_all["subblock_items"]) if x.get("active", True)]
    verdict_by_id = {
        str(row.get("item_id") or ""): dict(row)
        for row in (rev_payload.get("checklist") or [])
        if row.get("item_id")
    }
    merged_checklist: list[dict[str, Any]] = []
    seen_item_ids: set[str] = set()
    for tpl_item in tpl_items:
        iid = str(tpl_item["id"])
        seen_item_ids.add(iid)
        cur = verdict_by_id.get(iid) or {}
        merged_checklist.append({
            "item_id": iid,
            "title": cur.get("title") or tpl_item.get("title") or iid,
            "description": cur.get("description") or tpl_item.get("description") or "",
            "verdict": cur.get("verdict") or "PENDING",
            "comment": cur.get("comment") or "",
            "include_in_export": cur.get("include_in_export", True),
        })
    for row in rev_payload.get("checklist") or []:
        iid = str(row.get("item_id") or "")
        if iid and iid not in seen_item_ids:
            seen_item_ids.add(iid)
            merged_checklist.append({
                "item_id": iid,
                "title": row.get("title") or iid,
                "description": row.get("description") or "",
                "verdict": row.get("verdict") or "PENDING",
                "comment": row.get("comment") or "",
                "include_in_export": row.get("include_in_export", True),
            })

    pins_models = [ReviewPin.model_validate(pin) for pin in (rev_payload.get("review_pins") or [])]
    dp_models = [DatapathFlow.model_validate(dp) for dp in (rev_payload.get("datapaths") or [])]

    prop_summary = None
    prop_overrides = None
    if opts.proposal_id:
        prop_row = service.db.record(conn, opts.proposal_id, kind="fp_proposal")
        prop_summary = prop_row["payload"]
        prop_overrides = [MacroOverride.model_validate(ov) for ov in (prop_summary.get("overrides") or [])]

    attachments: list[ConfluenceAttachment] = []
    attachment_specs: list[tuple[str, str]] = []
    checklist_attachments: dict[str, list[tuple[str, str]]] = {}
    inline_svgs: list[tuple[str, str]] = []
    used_filenames: set[str] = set()

    def _unique_fname(raw_name: str, default_ext: str = ".png") -> str:
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", (raw_name or "").strip()).strip("._") or f"snapshot{default_ext}"
        if "." not in safe:
            safe += default_ext
        cand = safe
        seq = 2
        while cand in used_filenames:
            stem, ext = safe.rsplit(".", 1)
            cand = f"{stem}_{seq}.{ext}"
            seq += 1
        used_filenames.add(cand)
        return cand

    # Live browser canvas captures (WebGL2 cell view + Hard Macro colors + direct labels, or per-checklist captures)
    for snap in opts.captured_snapshots:
        try:
            raw_bytes = base64.b64decode(snap.content_base64, validate=True)
        except Exception as exc:
            raise DomainError("Invalid captured snapshot base64 payload.", code="invalid_image", status_code=422) from exc
        reject_raw_def_or_lef(raw_bytes, snap.filename)
        if not raw_bytes or len(raw_bytes) > 6 * 1024 * 1024:
            raise DomainError("Captured snapshot exceeds 6 MiB safety limit.", code="file_too_large", status_code=413)
        ext = ".webp" if snap.mime_type == "image/webp" else ".png"
        fname = _unique_fname(snap.filename, ext)
        cap = snap.caption.strip() or "실시간 도면 캡처"
        attachments.append(ConfluenceAttachment(fname, snap.mime_type, raw_bytes, cap))
        if snap.checklist_item_id:
            checklist_attachments.setdefault(snap.checklist_item_id, []).append((fname, cap))
        else:
            attachment_specs.append((fname, cap))

    scene_stats: dict[str, Any] | None = p.get("stats") or None
    scene_bist = p.get("bist_summary") or []
    loaded_scene: FloorplanScene | None = None
    table_ready = _artifact_table_exists(conn, schema)
    if p.get("master_artifact_id") and (table_ready or is_temp_fallback_enabled()):  # [TEMP_ARTIFACT_FALLBACK]
        scene = _load_master_scene(conn, schema, fp_row)
        loaded_scene = scene
        scene_stats = scene.stats or scene_stats
        if not scene_bist and scene.bist_summary:
            scene_bist = [b.model_dump(mode="python") for b in scene.bist_summary]
        if opts.include_overview:
            png = render_scene_png(scene, mode="overview", review_pins=pins_models)
            fn = _unique_fname("fp_01_overview.png")
            attachments.append(ConfluenceAttachment(fn, "image/png", png, "Floorplan Overview"))
            attachment_specs.append((fn, f"기본 Floorplan 배치 및 리뷰 핀 ({p['fp_ver']})"))
            inline_svgs.append((f"기본 Floorplan 배치 ({p['fp_ver']})", render_scene_svg(scene, mode="overview", review_pins=pins_models).decode("utf-8")))
        if opts.include_bist and scene.bist_summary and not checklist_attachments.get("chk_bist_group_mem"):
            png = render_scene_png(scene, mode="bist")
            fn = _unique_fname("fp_02_bist_groups.png")
            attachments.append(ConfluenceAttachment(fn, "image/png", png, "Memory BIST Groups"))
            attachment_specs.append((fn, "Memory BIST Group 색상 분포"))
            inline_svgs.append(("Memory BIST Group 분포", render_scene_svg(scene, mode="bist").decode("utf-8")))
        if opts.include_datapath and dp_models and not checklist_attachments.get("chk_data_chain_mem"):
            png = render_scene_png(scene, mode="overview", datapaths=dp_models)
            fn = _unique_fname("fp_03_datapath.png")
            attachments.append(ConfluenceAttachment(fn, "image/png", png, "Data-path Flow"))
            attachment_specs.append((fn, "Data-path 흐름 검토"))
            inline_svgs.append(("Data-path 흐름 검토", render_scene_svg(scene, mode="overview", datapaths=dp_models).decode("utf-8")))
        if prop_overrides and prop_summary:
            png = render_scene_png(scene, mode="bist" if scene.bist_summary else "overview", placement_overrides=prop_overrides)
            fn = _unique_fname("fp_04_designer_proposal.png")
            attachments.append(ConfluenceAttachment(fn, "image/png", png, "Designer Proposal"))
            attachment_specs.append((fn, f"Designer 제안 배치안: {prop_summary.get('title')}"))
            inline_svgs.append((f"Designer 제안 배치안: {prop_summary.get('title')}", render_scene_svg(scene, mode="overview", placement_overrides=prop_overrides).decode("utf-8")))

    if opts.extra_artifact_ids and (table_ready or is_temp_fallback_enabled()):  # [TEMP_ARTIFACT_FALLBACK]
        tbl = sql.Identifier(schema, "di_design_artifact")
        for idx, aid in enumerate(opts.extra_artifact_ids, start=1):
            arow = (
                conn.execute(
                    sql.SQL("SELECT title, view_name, mime_type, artifact_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
                    (aid,),
                ).fetchone()
                if table_ready
                else None
            )
            if not arow:
                # [TEMP_ARTIFACT_FALLBACK]
                t_extra = temp_get_artifact(conn, schema, aid, include_bytes=True)
                if t_extra and t_extra.get("state") == "active":
                    arow = t_extra
            if arow and not is_internal_pack_view_name(str(arow.get("view_name") or "")):
                ext = ".svg" if arow["mime_type"] == "image/svg+xml" else (".png" if arow["mime_type"] == "image/png" else (".webp" if arow["mime_type"] == "image/webp" else ".jpg"))
                fname = _unique_fname(f"fp_extra_{idx:02d}{ext}", ext)
                cap = arow["title"] or arow["view_name"] or fname
                att_bytes = bytes(arow["artifact_bytes"])
                if arow["mime_type"] == "image/svg+xml" and att_bytes.startswith(b"\x1f\x8b"):
                    att_bytes = _decompress_gzip_bounded(att_bytes)
                attachments.append(ConfluenceAttachment(fname, arow["mime_type"], att_bytes, cap))
                attachment_specs.append((fname, f"보조 뷰: {cap}"))

    # Metrics from linked Area CSV
    root_metrics = None
    metrics_instances = None
    if opts.include_metrics:
        upload_row = None
        if p.get("linked_area_upload_id"):
            try:
                upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
            except Exception:
                upload_row = None
        if upload_row is None:
            fallback_ups = service.db.uploads(conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1)
            upload_row = fallback_ups[0] if fallback_ups else None
        metrics_full = _extract_upload_metrics(service, conn, upload_row)
        root_metrics = metrics_full["root"] if metrics_full else None
        metrics_instances = metrics_full["instances"] if metrics_full else None

    # Enrich AHB Bus Access SRAM Memory List with live coordinates/BIST from scene.macros
    scene_macros_by_inst = {m.inst_name: m for m in (loaded_scene.macros if loaded_scene else [])}
    scene_macros_by_short: dict[str, Any] = {}
    for m in (loaded_scene.macros if loaded_scene else []):
        short = m.inst_name.rsplit("/", 1)[-1]
        scene_macros_by_short.setdefault(short, m)
    ahb_sram_rows: list[dict[str, Any]] = []
    for entry in (rev_payload.get("ahb_sram_list") or []):
        iname = str(entry.get("inst_name") or "").strip()
        if not iname:
            continue
        matched = scene_macros_by_inst.get(iname) or scene_macros_by_short.get(iname.rsplit("/", 1)[-1])
        ahb_sram_rows.append({
            "inst_name": matched.inst_name if matched else iname,
            "master": str(entry.get("master") or (matched.master if matched else "")),
            "llx": matched.llx if matched else None,
            "lly": matched.lly if matched else None,
            "orient": matched.orient if matched else None,
            "bist_group": matched.bist_group if matched else None,
            "matched": matched is not None,
            "note": str(entry.get("note") or ""),
        })

    # Enrich CMU User Command Bounds with optional live containment summary from frontend
    ub_summary_by_id = {
        str(s.get("id") or ""): s for s in (opts.user_bounds_summary or []) if isinstance(s, dict) and s.get("id")
    }
    ub_summary_by_name = {
        str(s.get("name") or ""): s for s in (opts.user_bounds_summary or []) if isinstance(s, dict) and s.get("name")
    }
    user_bound_rows: list[dict[str, Any]] = []
    for ub in (rev_payload.get("user_bounds") or []):
        if not isinstance(ub, dict):
            continue
        bname = str(ub.get("name") or "").strip()
        if not bname:
            continue
        pts = list(ub.get("points") or [])
        all_pts = list(pts)
        for ep in (ub.get("extra_polygons") or []):
            if isinstance(ep, list):
                all_pts.extend(ep)
        bbox: list[float] | None = None
        if all_pts:
            xs = [float(p[0]) for p in all_pts if isinstance(p, (list, tuple)) and len(p) >= 2]
            ys = [float(p[1]) for p in all_pts if isinstance(p, (list, tuple)) and len(p) >= 2]
            if xs and ys:
                bbox = [round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2)]
        live_s = ub_summary_by_id.get(str(ub.get("id") or "")) or ub_summary_by_name.get(bname) or {}
        user_bound_rows.append({
            "id": str(ub.get("id") or ""),
            "name": bname,
            "source_tool": str(ub.get("source_tool") or "fusion_compiler"),
            "bound_type": str(ub.get("bound_type") or "fence"),
            "ff_only": bool(ub.get("ff_only")),
            "bbox": bbox,
            "member_patterns": [str(mp) for mp in (ub.get("member_patterns") or []) if str(mp).strip()],
            "command": str(ub.get("command") or "").strip(),
            "inside_pct": live_s.get("inside_pct"),
            "total_cells": live_s.get("total_cells"),
            "outside_cells": live_s.get("outside_cells"),
            "outside_macros": live_s.get("outside_macros") or [],
            "note": str(ub.get("note") or ""),
        })

    step_progression_rows: list[dict[str, Any]] = []
    if opts.include_step_progression:
        blk_fps = service.all_records(conn, "fp_version", project_id=fp_row["project_id"], block_id=fp_row["block_id"])
        sib_fps = _select_sibling_fp_rows(fp_row, blk_fps)
        if sib_fps:
            rev_by_fp: dict[str, str] = {}
            for rv in service.all_records(conn, "fp_review", project_id=fp_row["project_id"], block_id=fp_row["block_id"], latest=True):
                if rv.get("parent_id"):
                    rev_by_fp[str(rv["parent_id"])] = str((rv.get("payload") or {}).get("overall_verdict") or "PENDING")
            for sr in sib_fps:
                sp = sr.get("payload") or {}
                s_stage = _row_stage_key(sp)
                if not s_stage:
                    continue
                step_progression_rows.append({
                    "step": s_stage,
                    "eco_num": sp.get("eco_num") or sp.get("linked_eco_num"),
                    "is_current": str(sr["id"]) == str(fp_row["id"]),
                    "overall_verdict": rev_by_fp.get(str(sr["id"]), "PENDING"),
                    "step_kpi": sp.get("step_kpi") or {},
                })

    dashboard_url = getattr(getattr(service.db, "settings", None), "dashboard_url", None)
    dash_link = f"{dashboard_url.rstrip('/')}/?page=floorplan" if dashboard_url else None

    xhtml = build_confluence_storage_xhtml(
        project_name=proj_name,
        block_name=blk_name,
        is_top=is_top,
        fp_ver=p["fp_ver"],
        prev_fp_ver=p.get("prev_fp_ver"),
        linked_net_ver=p.get("linked_net_ver"),
        overall_verdict=rev_payload.get("overall_verdict") or "PENDING",
        summary_note=rev_payload.get("summary_note") or "",
        reviewer=reviewer,
        published_at_display=now_kst,
        publish_rev=publish_rev,
        dashboard_link=dash_link,
        metrics=root_metrics,
        metrics_instances=metrics_instances,
        scene_stats=scene_stats,
        checklist_rows=merged_checklist,
        checklist_attachments=checklist_attachments,
        ahb_sram_rows=ahb_sram_rows,
        user_bound_rows=user_bound_rows,
        review_pins=(rev_payload.get("review_pins") or []) if opts.include_pins else [],
        bist_summary=scene_bist if opts.include_bist else [],
        memory_groups=opts.memory_groups_summary if opts.include_memory_groups else [],
        active_instances=opts.active_instances_summary if opts.include_instances else [],
        cts_clocks_summary=opts.cts_clocks_summary if opts.include_cts_summary else [],
        step_progression_rows=step_progression_rows,
        proposal_summary=prop_summary,
        attachment_specs=attachment_specs,
        screenshot_layout=opts.screenshot_layout,
    )
    inline_images = {att.filename: (att.mime_type, att.content_bytes) for att in attachments}
    standalone_html = build_standalone_review_html(
        title=title,
        body_xhtml=xhtml,
        inline_svgs=inline_svgs,
        inline_images=inline_images,
    )
    return {
        "title": title,
        "publish_rev": publish_rev,
        "space_key": effective_conf.get("space_key") or "",
        "parent_page_id": effective_conf.get("parent_page_id") or "",
        "storage_xhtml": xhtml,
        "standalone_html": standalone_html,
        "attachments": attachments,
        "total_attachment_bytes": sum(len(a.content_bytes) for a in attachments),
    }


def preview_confluence_publish(service: Any, fp_version_id: UUID, opts: ConfluencePublishOptionsInput, reviewer: str) -> dict[str, Any]:
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        pkg = _build_confluence_package(service, conn, fp_row, opts, reviewer)
        return {
            "title": pkg["title"],
            "publish_rev": pkg["publish_rev"],
            "space_key": pkg["space_key"],
            "parent_page_id": pkg["parent_page_id"],
            "attachment_count": len(pkg["attachments"]),
            "total_attachment_bytes": pkg["total_attachment_bytes"],
            "attachments": [{"filename": a.filename, "byte_length": len(a.content_bytes), "comment": a.comment} for a in pkg["attachments"]],
            "storage_xhtml": pkg["storage_xhtml"],
            "standalone_html": pkg["standalone_html"],
        }


def execute_confluence_publish(
    service: Any,
    fp_version_id: UUID,
    opts: ConfluencePublishOptionsInput,
    *,
    personal_pat: str,
    actor_user_id: str,
    reviewer: str,
) -> dict[str, Any]:
    if opts.live_review is not None:
        save_review(service, fp_version_id, opts.live_review, actor_user_id)

    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        pkg = _build_confluence_package(service, conn, fp_row, opts, reviewer)

    if not pkg["space_key"] or not pkg["parent_page_id"]:
        raise DomainError(
            "Configure the project or block Confluence Space Key and Parent Page ID before publishing.",
            code="confluence_target_missing",
            status_code=409,
        )

    publisher = create_confluence_publisher()
    req = ConfluenceCreateRequest(
        space_key=pkg["space_key"],
        parent_page_id=pkg["parent_page_id"],
        title=pkg["title"],
        storage_xhtml=pkg["storage_xhtml"],
        attachments=tuple(pkg["attachments"]),
        personal_pat=personal_pat,
        actor_user_id=actor_user_id,
    )
    receipt = publisher.create_review_page(req)

    with service.db.connect() as conn:
        saved = service.db.insert_record(
            conn,
            "fp_confluence_publish",
            {
                "publish_rev": pkg["publish_rev"],
                "title": pkg["title"],
                "space_key": pkg["space_key"],
                "parent_page_id": pkg["parent_page_id"],
                "page_id": receipt.page_id,
                "page_url": receipt.page_url,
                "attachment_count": len(receipt.uploaded_attachments),
                "total_attachment_bytes": pkg["total_attachment_bytes"],
            },
            actor_user_id,
            parent_id=fp_version_id,
            project_id=fp_row["project_id"],
            block_id=fp_row["block_id"],
            state="published",
        )
    return {"id": str(saved["id"]), **saved["payload"]}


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


def _upload_area_summary(upload_row: dict[str, Any], unit_area: float | None) -> dict[str, Any]:
    root = (upload_row.get("root_summary") or {}).get("metrics") or {}
    meta = ((upload_row.get("input_contract") or {}).get("metadata") or {}) if isinstance(upload_row.get("input_contract"), dict) else {}
    logic_area = root.get("logic_area")
    gc = None
    if unit_area and unit_area > 0 and logic_area is not None:
        try:
            gc = round(float(logic_area) / unit_area)
        except (ValueError, TypeError):
            gc = None
    return {
        "id": str(upload_row["id"]),
        "block_id": str(upload_row["block_id"]),
        "version_id": str(upload_row["version_id"]),
        "original_filename": upload_row.get("original_filename") or "",
        "process_label": upload_row.get("process_label") or "",
        "design_stage": meta.get("design_stage"),
        "step": normalize_eco_stage(meta.get("eco_num") or meta.get("design_stage")),
        "total_area": root.get("total_area"),
        "logic_area": logic_area,
        "sram_area": root.get("sram_area"),
        "io_area": root.get("io_area"),
        "others_area": root.get("others_area"),
        "total_cells": root.get("total_cells"),
        "sram_cells": root.get("sram_cells"),
        "gate_count": gc,
        "created_at": upload_row.get("created_at"),
    }


def _without_drawing(payload: dict[str, Any]) -> dict[str, Any]:
    """A source drawing can be large, so plans say only that they have one; `get_top_plan_drawing` loads it."""
    return {**{k: v for k, v in payload.items() if k != "drawing"}, "has_drawing": bool(payload.get("drawing"))}


def get_top_plan_drawing(service: Any, plan_id: UUID) -> dict[str, Any]:
    with service.db.connect() as conn:
        row = service.db.record(conn, plan_id, kind="fp_top_plan")
        service.authorize(conn, service.db.record(conn, row["project_id"], kind="project"), write=False)
        return {"drawing": row["payload"].get("drawing")}


def get_top_catalog(service: Any, project_id: UUID, *, unit_area: float | None = None) -> dict[str, Any]:
    """Return all project sub-blocks (FP versions + Area/Power summaries) and saved TOP floorplan plans."""
    with service.db.connect() as conn:
        project = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, project, write=False)
        proj_name = str((project.get("payload") or {}).get("name") or "")

        blk_rows = [
            b for b in service.all_records(conn, "block", project_id=project_id)
            if b.get("state") != "archived"
        ]
        fp_rows = [
            r for r in service.all_records(conn, "fp_version", project_id=project_id)
            if r.get("state") != "archived"
        ]
        fp_rows.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)
        uploads = service.db.uploads(conn, project_id=project_id, state="ready", limit=500)

        fps_by_block: dict[str, list[dict[str, Any]]] = {}
        for row in fp_rows:
            p = row.get("payload") or {}
            bid = str(row["block_id"])
            fps_by_block.setdefault(bid, []).append({
                "id": str(row["id"]),
                "block_id": bid,
                "fp_ver": p.get("fp_ver") or "",
                "step": _row_stage_key(p),
                "design_stage": p.get("design_stage") or _row_stage_key(p),
                "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
                "revision": p.get("revision") or p.get("linked_revision"),
                "layout": p.get("layout") or p.get("linked_layout"),
                "eco_num": p.get("eco_num") or p.get("linked_eco_num"),
                "scope_kind": p.get("scope_kind") or "subblock",
                "design_name": p.get("design_name") or "",
                "title": p.get("title") or p.get("fp_ver") or "",
                "stats": p.get("stats") or {},
                "updated_at": row.get("updated_at") or row.get("created_at"),
            })

        uploads_by_block: dict[str, list[dict[str, Any]]] = {}
        for u in uploads:
            bid = str(u["block_id"])
            uploads_by_block.setdefault(bid, []).append(_upload_area_summary(u, unit_area))

        blocks_out: list[dict[str, Any]] = []
        for b in blk_rows:
            bid = str(b["id"])
            bname = str((b.get("payload") or {}).get("name") or "")
            is_top = is_project_top_block(project, b)
            blocks_out.append({
                "block_id": bid,
                "block_name": bname,
                "is_top": is_top,
                "fp_versions": fps_by_block.get(bid, []),
                "area_uploads": uploads_by_block.get(bid, []),
            })
        blocks_out.sort(key=lambda x: (1 if x["is_top"] else 0, x["block_name"].lower()))

        plan_rows = [
            r for r in service.all_records(conn, "fp_top_plan", project_id=project_id, latest=True)
            if r.get("state") != "archived"
        ]
        plan_rows.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)
        top_plans = [
            {
                "id": str(r["id"]),
                "entity_id": str(r["entity_id"]),
                "row_version": r["row_version"],
                "created_by": r.get("created_by") or "",
                "created_at": r.get("created_at"),
                "updated_at": r.get("updated_at"),
                **_without_drawing(r["payload"]),
                "subblocks": [
                    ({**sb, "kind": "macro"} if isinstance(sb, dict) and sb.get("kind") == "ip" else sb)
                    for sb in (r["payload"].get("subblocks") or [])
                ],
                "bus_links": drop_legacy_top_bus_links(r["payload"].get("bus_links") or []),
            }
            for r in plan_rows
        ]

        return {
            "project_id": str(project["id"]),
            "project_name": proj_name,
            "unit_area": unit_area,
            "blocks": blocks_out,
            "top_plans": top_plans,
        }


def get_top_subblock_bundle(
    service: Any,
    fp_version_id: UUID,
    *,
    unit_area: float | None = None,
) -> dict[str, Any]:
    """Load a real sub-block Floorplan DB bundle (die polygon, internal macros, boundary pins, area stats) for TOP swap."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        blk = service.db.record(conn, fp_row["block_id"], kind="block")
        blk_name = str((blk.get("payload") or {}).get("name") or "")
        scene = _load_master_scene(conn, schema, fp_row)
        p = fp_row.get("payload") or {}

        # Also resolve matched Area/Power root metrics (optional fallback when DEF has no std_cell_area_um2)
        upload_row = None
        if p.get("linked_area_upload_id"):
            try:
                upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
            except Exception:
                upload_row = None
        if upload_row is None:
            ups = service.db.uploads(conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1)
            upload_row = ups[0] if ups else None

        area_summary = _upload_area_summary(upload_row, unit_area) if upload_row else None

        return {
            "fp_version_id": str(fp_row["id"]),
            "block_id": str(fp_row["block_id"]),
            "block_name": blk_name,
            "fp_ver": p.get("fp_ver") or scene.fp_ver,
            "step": _row_stage_key(p),
            "design_name": scene.design_name,
            "die_bbox": list(scene.die_bbox),
            "die_polygon": [list(pt) for pt in scene.die_polygon],
            "macros": [m.model_dump(mode="python") for m in scene.macros],
            "pins": [pin.model_dump(mode="python") for pin in scene.pins],
            "stats": dict(scene.stats or {}),
            "area_summary": area_summary,
        }


def save_top_plan(
    service: Any,
    project_id: UUID,
    body: SaveTopFloorplanPlanInput,
    actor: str,
) -> dict[str, Any]:
    """Create or update a TOP floorplan planning/review layout (supports both DEF-backed and blank What-if plans)."""
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        if body.base_fp_version_id is not None:
            base_fp = service.db.record(conn, body.base_fp_version_id, kind="fp_version")
            if base_fp["project_id"] != project_id:
                raise DomainError("Base floorplan version does not belong to project.", code="scope_mismatch", status_code=422)

        payload = body.model_dump(mode="python")
        payload["title"] = body.title.strip()
        payload["base_fp_version_id"] = str(body.base_fp_version_id) if body.base_fp_version_id else None
        payload.pop("plan_id", None)
        payload.pop("keep_drawing", None)
        payload["drawing"] = body.drawing.model_dump(mode="python", exclude_none=True) if body.drawing else None

        fields: dict[str, Any] = {
            "project_id": project_id,
            "parent_id": body.base_fp_version_id,
            "state": "active",
        }
        if body.plan_id is not None:
            prev = service.db.record(conn, body.plan_id, kind="fp_top_plan")
            if prev["project_id"] != project_id:
                raise DomainError("TOP plan does not belong to project.", code="scope_mismatch", status_code=422)
            latest_prev = service.db.latest_record(conn, "fp_top_plan", prev["entity_id"], lock=True)
            if body.keep_drawing:
                payload["drawing"] = latest_prev["payload"].get("drawing")
            fields.update(
                entity_id=latest_prev["entity_id"],
                revision=latest_prev["revision"] + 1,
                row_version=latest_prev["row_version"] + 1,
                previous_id=latest_prev["id"],
            )
        saved = service.db.insert_record(conn, "fp_top_plan", payload, actor, **fields)
        return {
            "id": str(saved["id"]),
            "entity_id": str(saved["entity_id"]),
            "row_version": saved["row_version"],
            "created_by": saved.get("created_by") or actor,
            "created_at": saved.get("created_at"),
            "updated_at": saved.get("updated_at"),
            **_without_drawing(saved["payload"]),
        }


def delete_top_plan(service: Any, plan_id: UUID, actor: str) -> dict[str, Any]:
    """Soft-archive a saved TOP floorplan plan."""
    with service.db.connect() as conn:
        prev = service.db.record(conn, plan_id, kind="fp_top_plan")
        proj = service.db.record(conn, prev["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        latest_prev = service.db.latest_record(conn, "fp_top_plan", prev["entity_id"], lock=True)
        saved = service.db.insert_record(
            conn,
            "fp_top_plan",
            dict(latest_prev["payload"]),
            actor,
            project_id=latest_prev["project_id"],
            parent_id=latest_prev.get("parent_id"),
            state="archived",
            entity_id=latest_prev["entity_id"],
            revision=latest_prev["revision"] + 1,
            row_version=latest_prev["row_version"] + 1,
            previous_id=latest_prev["id"],
        )
        return {"id": str(saved["id"]), "deleted": True}


class ExportTopVisioInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: SaveTopFloorplanPlanInput
    options: TopVisioExportOptions = Field(default_factory=TopVisioExportOptions)
    routed_buses: list[VisioRoutedBusInput] = Field(default_factory=list, max_length=2000)
    internal_macros: dict[str, list[VisioInternalMacroInput]] = Field(default_factory=dict)


def export_top_visio_vsdx(
    service: Any,
    project_id: UUID,
    body: ExportTopVisioInput,
) -> tuple[bytes, str]:
    """Authorize project read access and export a TOP Floorplan plan to a native Visio `.vsdx` binary."""
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=False)
    plan_dict = body.plan.model_dump(mode="python")
    if plan_dict.get("base_fp_version_id") is not None:
        plan_dict["base_fp_version_id"] = str(plan_dict["base_fp_version_id"])
    routed = [rb.model_dump(mode="python") for rb in body.routed_buses]
    int_macros = {
        k: [m.model_dump(mode="python") for m in v[:320]]
        for k, v in list(body.internal_macros.items())[:500]
    }
    try:
        return export_top_plan_to_vsdx(
            plan_dict,
            options=body.options,
            routed_buses=routed,
            internal_macros=int_macros,
        )
    except VisioVsdxError as exc:
        raise DomainError(str(exc), code="invalid_visio_export", status_code=422) from None


def parse_top_visio_vsdx(
    service: Any,
    project_id: UUID,
    body: TopVisioParseRequest,
) -> dict[str, Any]:
    """Authorize project read access and read an uploaded `.vsdx`.

    A page exported by Design Atlas comes back as a TOP Planning preview; any other page comes
    back as `drawing`, the plain shapes for people to sort on the screen.
    """
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=False)
    try:
        drawing = read_visio_drawing(body)
        return {"drawing": drawing} if drawing is not None else parse_vsdx_for_top_plan(body)
    except VisioVsdxError as exc:
        raise DomainError(str(exc), code=exc.code, status_code=422) from None


def _strip_hier_root(raw: str | None, root_prefix: str, sep: str) -> str:
    if not raw:
        return ""
    s = raw.strip()
    if root_prefix and s.startswith(root_prefix + sep):
        s = s[len(root_prefix) + len(sep):]
    if sep and sep != "/":
        s = "/".join(s.split(sep))
    return s.strip("/")


def get_version_ppa_context(
    service: Any,
    fp_version_id: UUID,
    *,
    comparison_id: UUID | None = None,
) -> dict[str, Any]:
    """Return linked PPA comparison deltas, AI triage findings, baseline fp_version, and tracking status."""
    from common.area_power.analysis import observation_view, total as _sum_metric
    from common.area_power.models import COMPARISON_FORMAT
    from common.area_power.triage import ENGINE as TRIAGE_ENGINE

    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        p = fp_row["payload"] or {}
        project_id = fp_row["project_id"]
        block_id = fp_row["block_id"]
        version_id = fp_row.get("version_id")
        cur_stage = p.get("design_stage") or normalize_eco_stage(p.get("eco_num"))

        # 1. Resolve target comparison
        comp_row = None
        if comparison_id is not None:
            try:
                comp_row = service.db.record(conn, comparison_id, kind="comparison")
            except Exception:
                comp_row = None
        if comp_row is None:
            cand_comps = [
                r for r in service.all_records(conn, "comparison", project_id=project_id, block_id=block_id)
                if r.get("state") == "completed" and (r.get("payload") or {}).get("result_format") == COMPARISON_FORMAT
            ]
            cand_comps.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
            linked_uid = str(p.get("linked_area_upload_id") or "")
            if linked_uid:
                comp_row = next((r for r in cand_comps if str(r.get("upload_id") or "") == linked_uid), None)
            if comp_row is None and version_id is not None:
                comp_row = next((r for r in cand_comps if str(r.get("version_id") or "") == str(version_id)), None)
            if comp_row is None and cand_comps:
                comp_row = cand_comps[0]

        # 2. Tracking status for this project/block/version
        tracking_info: dict[str, Any] | None = None
        try:
            rounds = [
                r for r in service.all_records(conn, "tracking_round", project_id=project_id)
                if r.get("state") != "archived"
            ]
            rounds.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
            fp_net_ver = str(p.get("net_ver") or "").strip()
            matched_round = next((r for r in rounds if (r.get("payload") or {}).get("net_ver") == fp_net_ver), None) if fp_net_ver else None
            if matched_round is None and rounds:
                matched_round = rounds[0]
            if matched_round is not None:
                slots = service.all_records(conn, "tracking_slot", parent_id=matched_round["id"], block_id=block_id)
                counts = {"unexpected": 0, "needs_review": 0, "expected": 0, "minor": 0}
                statuses = []
                for s in slots:
                    sp = s.get("payload") or {}
                    statuses.append(sp.get("status") or "queued")
                    sc = (sp.get("summary") or {}).get("counts") or {}
                    for k in counts:
                        counts[k] += int(sc.get(k) or 0)
                tracking_info = {
                    "round_id": str(matched_round["id"]),
                    "net_ver": (matched_round.get("payload") or {}).get("net_ver"),
                    "deadline_date": (matched_round.get("payload") or {}).get("deadline_date"),
                    "slot_count": len(slots),
                    "completed_slots": sum(1 for st in statuses if st == "completed"),
                    "counts": counts,
                    "needs_attention": counts["unexpected"] > 0 or counts["needs_review"] > 0 or any(st in ("failed", "mapping_review", "auth_error") for st in statuses),
                }
        except Exception:
            tracking_info = None

        if comp_row is None:
            return {
                "has_comparison": False,
                "comparison_id": None,
                "baseline_fp_version_id": None,
                "root_delta": None,
                "triage": None,
                "per_hier_deltas": [],
                "tracking": tracking_info,
            }

        # 3. Find matching baseline fp_version for one-click Split Compare
        baseline_fp_version_id: str | None = None
        bu_row = None
        if comp_row.get("baseline_upload_id"):
            try:
                bu_row = service.db.upload(conn, comp_row["baseline_upload_id"])
                base_fps = service.all_records(
                    conn,
                    "fp_version",
                    project_id=bu_row["project_id"],
                    block_id=bu_row["block_id"],
                    version_id=bu_row["version_id"],
                )
                base_fps.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
                matched_fp = next(
                    (
                        r for r in base_fps
                        if cur_stage and design_stages_match(
                            (r.get("payload") or {}).get("design_stage") or normalize_eco_stage((r.get("payload") or {}).get("eco_num")),
                            cur_stage,
                        )
                    ),
                    base_fps[0] if base_fps else None,
                )
                if matched_fp is not None:
                    baseline_fp_version_id = str(matched_fp["id"])
            except Exception:
                baseline_fp_version_id = None

        # 4. Latest triage run & judgements for this comparison
        triage_info: dict[str, Any] | None = None
        try:
            ai_runs = [
                r for r in service.all_records(conn, "ai_run", parent_id=comp_row["id"])
                if (r.get("payload") or {}).get("engine") == TRIAGE_ENGINE
            ]
            ai_runs.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
            latest_run = ai_runs[0] if ai_runs else None
            if latest_run is not None:
                judgements = service.all_records(conn, "judgement", parent_id=latest_run["id"])
                t_counts = {"unexpected": 0, "needs_review": 0, "expected": 0, "minor": 0}
                findings: list[dict[str, Any]] = []
                for j in judgements:
                    jp = j.get("payload") or {}
                    hr = jp.get("human_review") or {}
                    verdict = str(hr.get("verdict_override") or jp.get("verdict") or "needs_review")
                    if verdict in t_counts:
                        t_counts[verdict] += 1
                    card = jp.get("card") or {}
                    area_c = card.get("area") or {}
                    pwr_c = card.get("power_mw") or {}
                    pwr_ok = "excluded" not in pwr_c
                    findings.append({
                        "id": str(j["id"]),
                        "group_id": jp.get("group_id"),
                        "current_path": card.get("current_path"),
                        "baseline_path": card.get("baseline_path"),
                        "verdict": verdict,
                        "cause": jp.get("cause") or "unknown",
                        "explanation": jp.get("explanation") or "",
                        "ranking_tags": card.get("ranking_tags") or [],
                        "reasons": card.get("reasons") or [],
                        "area_delta": float(area_c["delta"]) if area_c.get("delta") is not None and "excluded" not in area_c else None,
                        "area_delta_pct": float(area_c["delta_pct"]) if area_c.get("delta_pct") is not None and "excluded" not in area_c else None,
                        "area_damped_pct": float(area_c["damped_pct"]) if area_c.get("damped_pct") is not None and "excluded" not in area_c else None,
                        "power_delta_mw": float(pwr_c["delta"]) if pwr_ok and pwr_c.get("delta") is not None else None,
                        "power_delta_pct": float(pwr_c["delta_pct"]) if pwr_ok and pwr_c.get("delta_pct") is not None else None,
                        "power_damped_pct": float(pwr_c["damped_pct"]) if pwr_ok and pwr_c.get("damped_pct") is not None else None,
                    })
                findings.sort(key=lambda f: (
                    0 if f["verdict"] == "unexpected" else (1 if f["verdict"] == "needs_review" else 2),
                    -(abs(f["power_delta_mw"] or 0.0)),
                    -(abs(f["area_delta"] or 0.0)),
                ))
                triage_info = {
                    "ai_run_id": str(latest_run["id"]),
                    "state": latest_run.get("state"),
                    "counts": t_counts,
                    "findings": findings[:120],
                }
        except Exception:
            triage_info = None

    # 5. Per-hierarchy deltas from cached ObservationView (outside DB transaction)
    per_hier_deltas: list[dict[str, Any]] = []
    root_delta: dict[str, Any] | None = None
    try:
        view = observation_view(service.db, service.db.raw.settings, comp_row)
        sep = view.cm.hierarchy_separator or "/"
        root_paths = [
            path
            for pos in view.children.get(None, [])
            for path in view.groups[pos].current_paths
        ]
        root_prefix = root_paths[0] if root_paths else ""

        def _f(v: Any) -> float | None:
            if v is None:
                return None
            try:
                fv = float(v)
                return fv if isfinite(fv) else None
            except (ValueError, TypeError):
                return None

        # Compute root delta
        for pos in view.children.get(None, []):
            g = view.groups[pos]
            b_area = _f(_sum_metric(view.baseline.rows, g.baseline_paths, "logic_area")) if view.baseline else None
            c_area = _f(_sum_metric(view.current.rows, g.current_paths, "logic_area"))
            b_pwr = _f(_sum_metric(view.baseline.rows, g.baseline_paths, "pwr_all_total_mw")) if view.baseline else None
            c_pwr = _f(_sum_metric(view.current.rows, g.current_paths, "pwr_all_total_mw"))
            root_delta = {
                "root_path": root_prefix or None,
                "logic_area_baseline": b_area,
                "logic_area_current": c_area,
                "logic_area_delta": (c_area - b_area) if (c_area is not None and b_area is not None) else None,
                "logic_area_delta_pct": round((c_area - b_area) / b_area * 100.0, 2) if (c_area is not None and b_area) else None,
                "power_baseline_mw": b_pwr,
                "power_current_mw": c_pwr,
                "power_delta_mw": round(c_pwr - b_pwr, 4) if (c_pwr is not None and b_pwr is not None) else None,
                "power_delta_pct": round((c_pwr - b_pwr) / b_pwr * 100.0, 2) if (c_pwr is not None and b_pwr) else None,
            }
            break

        # Collect depth 1..4 per-hierarchy deltas (handle split/merge multi-paths individually)
        raw_items: list[tuple[int, float, dict[str, Any]]] = []
        for g in view.groups:
            if not g.current_paths:
                continue
            b_area = _f(_sum_metric(view.baseline.rows, g.baseline_paths, "logic_area")) if (view.baseline and g.baseline_paths) else None
            c_area = _f(_sum_metric(view.current.rows, g.current_paths, "logic_area"))
            b_pwr = _f(_sum_metric(view.baseline.rows, g.baseline_paths, "pwr_all_total_mw")) if (view.baseline and g.baseline_paths) else None
            c_pwr = _f(_sum_metric(view.current.rows, g.current_paths, "pwr_all_total_mw"))
            a_delta = (c_area - b_area) if (c_area is not None and b_area is not None) else (c_area if not g.baseline_paths else None)
            p_delta = (c_pwr - b_pwr) if (c_pwr is not None and b_pwr is not None) else (c_pwr if not g.baseline_paths else None)
            a_pct = round(a_delta / abs(b_area) * 100.0, 2) if (a_delta is not None and b_area) else None
            p_pct = round(p_delta / abs(b_pwr) * 100.0, 2) if (p_delta is not None and b_pwr) else None
            share_div = max(1, len(g.current_paths))
            for raw_p in g.current_paths:
                rel = _strip_hier_root(raw_p, root_prefix, sep)
                if not rel:
                    continue
                depth = rel.count("/") + 1
                if depth < 1 or depth > _MAX_FLOORPLAN_METRICS_DEPTH:
                    continue
                mag = max(abs(p_delta or 0.0) * 1000.0, abs(a_delta or 0.0), abs(c_pwr or 0.0) * 100.0, abs(c_area or 0.0))
                raw_items.append((depth, mag, {
                    "path": rel,
                    "depth": depth,
                    "area_current": (c_area / share_div) if c_area is not None else None,
                    "area_delta": (a_delta / share_div) if a_delta is not None else None,
                    "area_delta_pct": a_pct,
                    "power_current_mw": (c_pwr / share_div) if c_pwr is not None else None,
                    "power_delta_mw": round(p_delta / share_div, 4) if p_delta is not None else None,
                    "power_delta_pct": p_pct,
                }))
        raw_items.sort(key=lambda item: (item[0], -item[1]))
        per_hier_deltas = [item[2] for item in raw_items[:600]]
    except Exception:
        per_hier_deltas = []

    return {
        "has_comparison": True,
        "comparison_id": str(comp_row["id"]),
        "current_upload_id": str(comp_row["upload_id"]) if comp_row.get("upload_id") else None,
        "baseline_upload_id": str(comp_row["baseline_upload_id"]) if comp_row.get("baseline_upload_id") else None,
        "baseline_fp_version_id": baseline_fp_version_id,
        "root_delta": root_delta,
        "triage": triage_info,
        "per_hier_deltas": per_hier_deltas,
        "tracking": tracking_info,
    }
