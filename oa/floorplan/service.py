"""OA Floorplan Review domain service: versions, metrics join, checklist, Designer sandbox, Confluence."""
from __future__ import annotations

from array import array
import base64
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import gzip
from hashlib import sha256
import io
from math import isfinite
import os
import re
import struct
import threading
import time
from typing import Any, Literal, Mapping, Sequence
from uuid import UUID, uuid4

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field, field_validator

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.csv_input import _unpack as unpack_area_csv_bytes
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.area_power.layered_csv import load_base_upload
from common.db_crypto import (
    AAD_ARTIFACT_BYTES,
    AAD_THUMBNAIL_BYTES,
    DAENC1_HEADER_SIZE,
    decrypt_blob,
    decrypt_encrypted_chunk_spans,
    is_encrypted_blob,
    parse_blob_header,
    plan_encrypted_chunk_spans,
)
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
from common.floorplan import (
    ConfluenceAttachment,
    ConfluenceCreateRequest,
    ConfluenceNotConfigured,
    ConfluencePublishError,
    DatapathFlow,
    FloorplanScene,
    MacroOverride,
    NET_ROUTE_TAG_ADDED,
    NET_ROUTE_TAG_MODIFIED_NEW,
    NET_ROUTE_TAG_MODIFIED_OLD,
    NET_ROUTE_TAG_NORMAL,
    NET_ROUTE_TAG_REMOVED,
    Orient,
    PinMarker,
    ReviewPin,
    TopBusLink,
    build_confluence_storage_xhtml,
    drop_legacy_top_bus_links,
    build_standalone_review_html,
    check_placement_collisions,
    decode_net_route_chunk,
    decode_net_route_chunk_into_arrays,
    decode_net_route_index_artifact,
    decompress_net_route_chunk_raw,
    diff_net_route_indices,
    diff_net_routes_from_chunks,
    export_delta_csv,
    export_icc2_tcl,
    export_innovus_tcl,
    is_macro_modified,
    pack_net_route_render_binary,
    parse_confluence_parent_config,
    read_cas_chunk_bytes,
    reject_raw_def_or_lef,
    render_scene_png,
    render_scene_svg,
    select_chunks_for_bbox,
    select_chunks_for_nets,
    select_chunks_for_prefix,
)
from common.floorplan.artifact_store import insert_design_artifact_row
from common.floorplan.cell_name_pack import (
    CELL_NAME_PACK_HEADER_SIZE,
    decode_cell_name_block,
    decode_cell_name_index_artifact,
)
from common.floorplan.cts_pack import dequantize_coord_u16, quantize_coord_u16
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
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


_artifact_table_exists_cache: dict[tuple[str, str], tuple[bool, float]] = {}
_artifact_table_exists_lock = threading.Lock()


def _artifact_table_exists(conn: Any, schema: str) -> bool:
    info = getattr(conn, "info", None)
    dsn_key = str(getattr(info, "dsn", "") or "")
    key = (dsn_key, schema)
    now = time.monotonic()
    with _artifact_table_exists_lock:
        hit = _artifact_table_exists_cache.get(key)
        if hit is not None and hit[1] > now:
            return hit[0]
    row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    ok = bool(row and row["ok"])
    ttl = 300.0 if ok else 5.0
    with _artifact_table_exists_lock:
        if len(_artifact_table_exists_cache) >= 64:
            _artifact_table_exists_cache.clear()
        _artifact_table_exists_cache[key] = (ok, now + ttl)
    return ok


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
    try:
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
                    has_power = True
            for rel_path, leaf_name, depth, m in parsed_rows:
                merged = {**m, **power_by_path[rel_path]} if rel_path in power_by_path else m
                if merged.get("pwr_all_total_mw") is not None:
                    has_power = True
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


def get_workspace_overview(service: Any, project_id: UUID, block_id: UUID | None = None, pat_status: dict | None = None) -> dict[str, Any]:
    with service.db.connect() as conn:
        project = service.db.record(conn, project_id, kind="project")
        table_ready = _artifact_table_exists(conn, service.db.raw.settings.db_schema)
        filters: dict[str, Any] = {"project_id": project_id}
        if block_id:
            filters["block_id"] = block_id
        fp_rows = service.all_records(conn, "fp_version", **filters)
        fp_rows.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)

        review_by_fp: dict[str, dict[str, Any]] = {}
        for rv in service.all_records(conn, "fp_review", **filters, latest=True):
            if rv.get("parent_id"):
                review_by_fp[str(rv["parent_id"])] = rv["payload"]

        proj_conf_rows = service.db.records(conn, "fp_confluence_config", project_id=project_id, latest=True, limit=50)
        proj_conf = next((r["payload"] for r in proj_conf_rows if r.get("block_id") is None), None)
        block_confs = {
            str(r["block_id"]): r["payload"]
            for r in proj_conf_rows
            if r.get("block_id") is not None
        }
        block_settings_rows = service.all_records(conn, "fp_block_settings", project_id=project_id, latest=True)
        block_settings = {
            str(r["block_id"]): {
                "target_lvt_pct": _normalize_target_lvt_pct((r.get("payload") or {}).get("target_lvt_pct")),
            }
            for r in block_settings_rows
            if r.get("block_id") is not None
        }

        checklist_tpl = _load_checklist_template(service, conn, project_id)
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
                "has_cts_pack": bool(p.get("cts_pack")),
                "has_routing_pack": bool(p.get("routing_pack")),
                "has_net_route_pack": bool(p.get("net_route_pack")),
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
                            "AND COALESCE(design_stage,'')=%s AND state='active' "
                            "ORDER BY created_at DESC"
                        ).format(tbl),
                        (p["native_project_id"], p["native_block_id"], version_tag, step),
                    ).fetchall()
                )
            else:
                art_rows = list(
                    conn.execute(
                        sql.SQL(
                            "SELECT id, artifact_kind, design_stage, view_name, title, caption, mime_type, "
                            "width_px, height_px, byte_length, metadata, created_at "
                            "FROM {} WHERE project_id=%s AND block_id=%s AND version_id=%s AND state='active' "
                            "ORDER BY created_at DESC"
                        ).format(tbl),
                        (p["native_project_id"], p["native_block_id"], version_tag),
                    ).fetchall()
                )
        # [TEMP_ARTIFACT_FALLBACK] Merge/fallback from di_area_power_tracking_record when di_design_artifact has no rows yet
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
                "cell_name_pack": _public_cell_name_pack_summary(cp.get("cell_name_pack")),
                "pin_pack": cp.get("pin_pack"),
                "cts_pack": cp.get("cts_pack"),
                "routing_pack": cp.get("routing_pack"),
                "net_route_pack": cp.get("net_route_pack"),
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

        # Review + carried-over unresolved ACTION items from previous version / previous stage in series / legacy prev_fp_ver
        rev_rows = service.db.records(conn, "fp_review", parent_id=fp_version_id, latest=True, limit=1)
        review = rev_rows[0]["payload"] if rev_rows else None
        carried_pins: list[dict[str, Any]] = []
        carried_actions: list[dict[str, Any]] = []
        carried_ahb_srams: list[dict[str, Any]] = []
        carried_user_bounds: list[dict[str, Any]] = []
        carried_user_blockages: list[dict[str, Any]] = []
        carried_views: dict[str, list[dict[str, Any]]] = {}
        carried_custom_views: list[dict[str, Any]] = []
        prev_ver_label = p.get("prev_fp_ver")
        prev_row: dict[str, Any] | None = None
        block_fp_rows = service.all_records(conn, "fp_version", project_id=fp_row["project_id"], block_id=fp_row["block_id"])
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
            prev_revs = service.db.records(conn, "fp_review", parent_id=prev_row["id"], latest=True, limit=1)
            if prev_revs:
                prp = prev_revs[0]["payload"]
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
        prop_rows = service.all_records(conn, "fp_proposal", parent_id=fp_version_id, latest=True)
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
            sib_reviews: dict[str, dict[str, Any]] = {}
            for rv in service.all_records(conn, "fp_review", project_id=fp_row["project_id"], block_id=fp_row["block_id"], latest=True):
                if rv.get("parent_id"):
                    sib_reviews[str(rv["parent_id"])] = rv.get("payload") or {}
            for sr in sib_rows:
                sp = sr.get("payload") or {}
                s_stage = _row_stage_key(sp)
                if not s_stage:
                    continue
                srev = sib_reviews.get(str(sr["id"])) or {}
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
                    "has_cts_pack": bool(sp.get("cts_pack")),
                    "has_routing_pack": bool(sp.get("routing_pack")),
                    "has_net_route_pack": bool(sp.get("net_route_pack")),
                    "linked_area_upload_id": sp.get("linked_area_upload_id"),
                    "step_kpi": sp.get("step_kpi"),
                    "updated_at": sr.get("updated_at") or sr.get("created_at"),
                })

        # Linked Area/Power metrics (explicit -> stage-matched in same version -> linked -> latest in version -> latest in block)
        upload_row = None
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
                try:
                    upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
                except Exception:
                    upload_row = None
            if upload_row is None and ver_ups:
                upload_row = ver_ups[0]
        if upload_row is None and p.get("linked_area_upload_id"):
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
        pub_rows = service.all_records(conn, "fp_confluence_publish", parent_id=fp_version_id)
        pub_rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
        publishes = [{"id": str(r["id"]), "created_at": r.get("created_at"), "created_by": r.get("created_by"), **r["payload"]} for r in pub_rows]

        return {
            "fp_version": {
                "id": str(fp_row["id"]),
                "project_id": str(fp_row["project_id"]),
                "block_id": str(fp_row["block_id"]),
                **p,
                "cell_name_pack": _public_cell_name_pack_summary(p.get("cell_name_pack")),
            },
            "scene": _normalize_scene_legacy_kinds(scene),
            "compare_scene": _normalize_scene_legacy_kinds(compare_scene),
            "compare_fp_version": compare_fp_version,
            "cell_pack": p.get("cell_pack"),
            "cell_name_pack": _public_cell_name_pack_summary(p.get("cell_name_pack")),
            "pin_pack": p.get("pin_pack"),
            "cts_pack": p.get("cts_pack"),
            "routing_pack": p.get("routing_pack"),
            "net_route_pack": p.get("net_route_pack"),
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


def _coalesce_plain_slices(
    slices: Sequence[tuple[int, int]],
    total_len: int,
    *,
    merge_gap: int = 32_768,
    max_span: int = 2_097_152,
) -> tuple[list[tuple[int, int]], list[tuple[int, int, int]]]:
    """Coalesce nearby plaintext byte slices into minimal contiguous DB read spans."""
    clamped: list[tuple[int, int]] = []
    for off, length in slices:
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


def _fetch_bytea_spans_single_query(
    conn: Any,
    tbl: Any,
    artifact_id: UUID,
    spans: Sequence[tuple[int, int]],
) -> list[bytes]:
    """Fetch 1..N `(offset_0based, length)` bytea spans in a single PostgreSQL round-trip."""
    if not spans:
        return []
    if len(spans) == 1:
        off, ln = spans[0]
        srow = conn.execute(
            sql.SQL("SELECT substring(artifact_bytes FROM %s FOR %s) AS part_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
            (off + 1, ln, artifact_id),
        ).fetchone()
        if not srow or srow.get("part_bytes") is None:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)
        return [bytes(srow["part_bytes"])]
    offs_1 = [int(off) + 1 for off, _ in spans]
    lens = [int(ln) for _, ln in spans]
    rows = conn.execute(
        sql.SQL(
            "SELECT s.idx, substring(a.artifact_bytes FROM s.off FOR s.len) AS part_bytes "
            "FROM {} a "
            "CROSS JOIN LATERAL unnest(%s::int[], %s::int[]) WITH ORDINALITY AS s(off, len, idx) "
            "WHERE a.id=%s AND a.state='active' "
            "ORDER BY s.idx"
        ).format(tbl),
        (offs_1, lens, artifact_id),
    ).fetchall()
    if len(rows) != len(spans):
        raise DomainError("Artifact not found.", code="not_found", status_code=404)
    out: list[bytes] = []
    for r in rows:
        pb = r.get("part_bytes")
        if pb is None:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)
        out.append(bytes(pb))
    return out


def _read_artifact_slices_in_conn(
    conn: Any,
    schema: str,
    artifact_id: UUID,
    slices: Sequence[tuple[int, int]],
    *,
    service: Any | None = None,
    allow_cell_name_part: bool = True,
    max_pack_slice_bytes: int | None = None,
) -> dict[str, Any]:
    """Read one or more plaintext byte slices using seekable `DAENC1` or plaintext PG `substring()`."""
    tbl = sql.Identifier(schema, "di_design_artifact")
    for off, length in slices:
        if off < 0 or length <= 0:
            raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)

    meta_row = None
    from_table = False
    if _artifact_table_exists(conn, schema):
        meta_row = conn.execute(
            sql.SQL(
                "SELECT area_project_id, mime_type, view_name, metadata, sha256, "
                "octet_length(artifact_bytes) AS stored_length, "
                "substring(artifact_bytes FROM 1 FOR %s) AS head_bytes "
                "FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (DAENC1_HEADER_SIZE, artifact_id),
        ).fetchone()
        from_table = meta_row is not None
    if not meta_row:
        t_row = temp_get_artifact(conn, schema, artifact_id, include_bytes=True)
        if t_row and t_row.get("state") == "active":
            meta_row = t_row
    if not meta_row:
        raise DomainError("Artifact not found.", code="not_found", status_code=404)

    if service is not None:
        if meta_row.get("area_project_id"):
            proj = service.db.record(conn, meta_row["area_project_id"], kind="project")
            service.authorize(conn, proj, write=False)
        elif not service.access.development:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)

    vname = str(meta_row.get("view_name") or "")
    meta = meta_row.get("metadata") or {}
    if not allow_cell_name_part and _is_cell_name_part_artifact(vname, meta):
        raise DomainError("Direct download of cell-name pack parts is disabled; use server search.", code="pack_direct_access_disabled", status_code=403)
    if max_pack_slice_bytes is not None and _is_pack_part_artifact(vname, meta):
        for _, length in slices:
            if length > max_pack_slice_bytes:
                raise DomainError(
                    "Requested pack slice exceeds maximum allowed size.",
                    code="pack_slice_too_large",
                    status_code=403,
                )

    sha_hex = bytes(meta_row["sha256"]).hex()
    if from_table:
        head = bytes(meta_row["head_bytes"] or b"")
        if is_encrypted_blob(head):
            hdr = parse_blob_header(head)
            total_len = hdr.plaintext_len
            spans = plan_encrypted_chunk_spans(hdr, slices)
            span_blobs = _fetch_bytea_spans_single_query(
                conn,
                tbl,
                artifact_id,
                [(sp.ct_offset, sp.ct_length) for sp in spans],
            )
            spans_with_bytes = list(zip(spans, span_blobs))
            out_slices = decrypt_encrypted_chunk_spans(hdr, spans_with_bytes, slices, aad=AAD_ARTIFACT_BYTES)
        else:
            total_len = int(meta_row["stored_length"] or 0)
            merged_spans, mapping = _coalesce_plain_slices(slices, total_len)
            span_blobs = _fetch_bytea_spans_single_query(conn, tbl, artifact_id, merged_spans)
            out_slices = [span_blobs[si][rel : rel + ln] for si, rel, ln in mapping]
    else:
        full_bytes = decrypt_blob(meta_row["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
        total_len = len(full_bytes)
        out_slices = []
        for off, length in slices:
            if off >= total_len:
                raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
            out_slices.append(full_bytes[off : off + length])

    return {
        "slices": out_slices,
        "mime_type": meta_row["mime_type"],
        "etag": sha_hex,
        "total_length": total_len,
        "view_name": vname,
        "metadata": meta,
    }


def _is_pack_part_artifact(view_name: str, metadata: Mapping[str, Any]) -> bool:
    if metadata.get("artifact_type") == "part" or metadata.get("cas") is True:
        return True
    if view_name.startswith("cas_chunk:"):
        return True
    if is_internal_pack_view_name(view_name) and (":part_" in view_name or view_name.endswith(".part")):
        return True
    return False


def _is_cell_name_part_artifact(view_name: str, metadata: Mapping[str, Any]) -> bool:
    pf = str(metadata.get("pack_family") or "")
    if pf == "cell_name_pack" or "cell_name_pack" in view_name:
        return True
    return False


def _public_cell_name_pack_summary(summary: Any) -> Any:
    """Strip raw `cell_name_pack` artifact IDs from browser responses; browser uses server `/cells/search`."""
    if not isinstance(summary, dict):
        return summary
    return {
        **summary,
        "index_artifact_id": "",
        "parts": [],
    }


DASLICE_MAGIC = b"DASLICE1"
MAX_BATCH_SLICES = 256
MAX_BATCH_SLICE_BYTES = 2 * 1024 * 1024
MAX_SINGLE_PACK_SLICE_BYTES = 1_048_576


class ReadArtifactSlicesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slices: list[tuple[int, int]] = Field(min_length=1, max_length=MAX_BATCH_SLICES)


def read_artifact_slices_packed(
    service: Any,
    artifact_id: UUID,
    slices: Sequence[tuple[int, int]],
) -> dict[str, Any]:
    """Read bounded byte slices in a single coalesced DB pass and pack as `DASLICE1` binary."""
    if not slices or len(slices) > MAX_BATCH_SLICES:
        raise DomainError(f"Slice batch must contain 1..{MAX_BATCH_SLICES} slices.", code="invalid_range", status_code=422)
    total_req = 0
    clean: list[tuple[int, int]] = []
    for off, ln in slices:
        if off < 0 or ln <= 0 or ln > MAX_SINGLE_PACK_SLICE_BYTES:
            raise DomainError("Requested slice offset/length is invalid or exceeds 1 MiB cap.", code="invalid_range", status_code=416)
        total_req += ln
        if total_req > MAX_BATCH_SLICE_BYTES:
            raise DomainError("Batched slice response exceeds 2 MiB cap.", code="pack_slice_too_large", status_code=403)
        clean.append((int(off), int(ln)))
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        res = _read_artifact_slices_in_conn(
            conn,
            schema,
            artifact_id,
            clean,
            service=service,
            allow_cell_name_part=False,
        )
    parts = [DASLICE_MAGIC, struct.pack("<I", len(res["slices"]))]
    for blob in res["slices"]:
        parts.append(struct.pack("<I", len(blob)))
        parts.append(blob)
    return {"bytes": b"".join(parts), "etag": res["etag"]}


_cell_name_index_cache: OrderedDict[tuple[str, str], Any] = OrderedDict()
_cell_name_index_cache_lock = threading.Lock()
_CELL_NAME_INDEX_CACHE_MAX_ITEMS = 4

_cell_name_block_cache: OrderedDict[tuple[str, str, int, int], Any] = OrderedDict()
_cell_name_block_cache_lock = threading.Lock()
_CELL_NAME_BLOCK_CACHE_MAX_ITEMS = 8


class SearchVersionCellsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["search", "bbox", "exact", "nearest"] = "search"
    query: str = Field(default="", max_length=512)
    scope_prefix: str = Field(default="", max_length=512)
    kind_filter: Literal["all", "std", "ff", "lat", "seq"] = "all"
    bbox_um: tuple[float, float, float, float] | None = None
    names: list[str] = Field(default_factory=list, max_length=256)
    x_um: float | None = None
    y_um: float | None = None
    max_dist_um: float | None = Field(default=None, gt=0.0, le=100_000.0)
    parent_prefixes: list[str] = Field(default_factory=list, max_length=16)
    include_neighbors: bool = False
    limit: int = Field(default=50, ge=1, le=200)
    max_blocks: int = Field(default=20, ge=1, le=32)


def _cell_kind_mask(kind_filter: str) -> int:
    if kind_filter == "std":
        return 1 << 0
    if kind_filter == "ff":
        return 1 << 1
    if kind_filter == "lat":
        return 1 << 2
    if kind_filter == "seq":
        return (1 << 1) | (1 << 2)
    return 0b111


def _block_matches_kind(blk: Any, mask: int) -> bool:
    if mask == 0b111:
        return True
    std_cnt = blk.cell_count - blk.ff_count - blk.lat_count
    return (
        ((mask & 1) != 0 and std_cnt > 0)
        or ((mask & 2) != 0 and blk.ff_count > 0)
        or ((mask & 4) != 0 and blk.lat_count > 0)
    )


def _split_hier_name(full_name: str, sep: str) -> tuple[str, str]:
    idx = full_name.rfind(sep)
    if idx < 0:
        return "", full_name
    return full_name[:idx], full_name[idx + len(sep) :]


def _load_cell_name_index_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> tuple[Any, dict[int, UUID]]:
    p = fp_row["payload"] or {}
    cnp = p.get("cell_name_pack")
    if not isinstance(cnp, dict) or not cnp.get("index_artifact_id"):
        raise DomainError("No DAFPNAME cell-name pack is attached to this floorplan version.", code="cell_name_pack_not_found", status_code=404)
    idx_uid = UUID(str(cnp["index_artifact_id"]))
    part_map: dict[int, UUID] = {}
    for pref in cnp.get("parts") or []:
        if isinstance(pref, dict) and pref.get("artifact_id") is not None:
            part_map[int(pref["part_no"])] = UUID(str(pref["artifact_id"]))
    cache_key = (schema, str(idx_uid))
    with _cell_name_index_cache_lock:
        cached = _cell_name_index_cache.get(cache_key)
        if cached is not None:
            _cell_name_index_cache.move_to_end(cache_key)
            return cached, part_map
    idx_bytes: bytes | None = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        arow = conn.execute(
            sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
            (idx_uid,),
        ).fetchone()
        if arow and arow.get("artifact_bytes"):
            idx_bytes = decrypt_blob(arow["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
    if idx_bytes is None:
        trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
        if trow and trow.get("state") == "active" and trow.get("artifact_bytes"):
            idx_bytes = decrypt_blob(trow["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
    if idx_bytes is None:
        raise DomainError("Cell-name pack index artifact not found.", code="cell_name_pack_not_found", status_code=404)
    decoded = decode_cell_name_index_artifact(idx_bytes)
    with _cell_name_index_cache_lock:
        _cell_name_index_cache[cache_key] = decoded
        _cell_name_index_cache.move_to_end(cache_key)
        while len(_cell_name_index_cache) > _CELL_NAME_INDEX_CACHE_MAX_ITEMS:
            _cell_name_index_cache.popitem(last=False)
    return decoded, part_map


def search_version_cells(
    service: Any,
    fp_version_id: UUID,
    body: SearchVersionCellsInput,
) -> dict[str, Any]:
    """Server-side bounded `DAFPNAME` search/bbox/exact/nearest lookup (low RAM, zero full-pack exposure)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        idx, part_map = _load_cell_name_index_for_fp(conn, schema, fp_row)
        sep = idx.hier_separator or "/"
        dx0, dy0, dx1, dy1 = idx.die_bbox_um
        want_mask = _cell_kind_mask(body.kind_filter)
        blocks = idx.blocks
        total_blocks = len(blocks)

        def _block_cache_key(bi: int) -> tuple[str, str, int, int] | None:
            blk = blocks[bi]
            aid = part_map.get(blk.part_no)
            if not aid:
                return None
            return (schema, str(aid), CELL_NAME_PACK_HEADER_SIZE + blk.offset, blk.length)

        def _load_decoded_blocks(block_indices: Sequence[int]) -> list[tuple[int, Any]]:
            if not block_indices:
                return []
            loaded: dict[int, Any] = {}
            by_part: dict[int, list[tuple[int, int, int, tuple[str, str, int, int]]]] = {}
            with _cell_name_block_cache_lock:
                for bi in block_indices:
                    if not (0 <= bi < total_blocks):
                        continue
                    ck = _block_cache_key(bi)
                    if ck is None:
                        continue
                    hit = _cell_name_block_cache.get(ck)
                    if hit is not None:
                        _cell_name_block_cache.move_to_end(ck)
                        loaded[bi] = hit
                    else:
                        blk = blocks[bi]
                        by_part.setdefault(blk.part_no, []).append((bi, ck[2], ck[3], ck))
            for pno, entries in by_part.items():
                aid = part_map.get(pno)
                if not aid:
                    continue
                res = _read_artifact_slices_in_conn(
                    conn,
                    schema,
                    aid,
                    [(off, ln) for _, off, ln, _ in entries],
                    service=None,
                    allow_cell_name_part=True,
                )
                newly_decoded: list[tuple[tuple[str, str, int, int], Any]] = []
                for (bi, _, _, ck), raw_blk in zip(entries, res["slices"]):
                    dec = decode_cell_name_block(raw_blk)
                    loaded[bi] = dec
                    newly_decoded.append((ck, dec))
                if newly_decoded:
                    with _cell_name_block_cache_lock:
                        for ck, dec in newly_decoded:
                            _cell_name_block_cache[ck] = dec
                            _cell_name_block_cache.move_to_end(ck)
                        while len(_cell_name_block_cache) > _CELL_NAME_BLOCK_CACHE_MAX_ITEMS:
                            _cell_name_block_cache.popitem(last=False)
            return [(bi, loaded[bi]) for bi in block_indices if bi in loaded]

        if body.mode == "exact":
            targets: dict[tuple[str, str], str] = {}
            cand_blocks: set[int] = set()
            for raw_name in body.names:
                nm = raw_name.strip()
                if not nm:
                    continue
                pp, lf = _split_hier_name(nm, sep)
                targets[(pp, lf)] = nm
                lo, hi = 0, total_blocks - 1
                while lo <= hi:
                    mid = (lo + hi) >> 1
                    b = blocks[mid]
                    if (pp, lf) < (b.first_parent, b.first_leaf):
                        hi = mid - 1
                    elif (pp, lf) > (b.last_parent, b.last_leaf):
                        lo = mid + 1
                    else:
                        cand_blocks.add(mid)
                        break
            chosen = sorted(cand_blocks)[: body.max_blocks]
            items: list[dict[str, Any]] = []
            for _, dec in _load_decoded_blocks(chosen):
                off = 0
                for pi, parent in enumerate(dec.parents):
                    cnt = dec.parent_counts[pi]
                    for ci in range(off, off + cnt):
                        lf = dec.leaves[ci]
                        key = (parent, lf)
                        if key in targets:
                            full_nm = f"{parent}{sep}{lf}" if parent else lf
                            items.append({
                                "name": full_nm,
                                "parent": parent,
                                "leaf": lf,
                                "x_um": round(dequantize_coord_u16(dec.x_q[ci], dx0, dx1), 4),
                                "y_um": round(dequantize_coord_u16(dec.y_q[ci], dy0, dy1), 4),
                                "kind": int(dec.kinds[ci]),
                            })
                    off += cnt
            return {"items": items, "truncated": len(cand_blocks) > len(chosen), "blocks_scanned": len(chosen), "total_blocks": total_blocks}

        if body.mode == "nearest":
            if body.x_um is None or body.y_um is None:
                raise DomainError("x_um and y_um are required for nearest cell lookup.", code="invalid_request", status_code=422)
            max_dist = float(body.max_dist_um if body.max_dist_um is not None else 25.0)
            qx_pt = quantize_coord_u16(body.x_um, dx0, dx1)
            qy_pt = quantize_coord_u16(body.y_um, dy0, dy1)
            qx0 = quantize_coord_u16(body.x_um - max_dist, dx0, dx1)
            qy0 = quantize_coord_u16(body.y_um - max_dist, dy0, dy1)
            qx1 = quantize_coord_u16(body.x_um + max_dist, dx0, dx1)
            qy1 = quantize_coord_u16(body.y_um + max_dist, dy0, dy1)
            prefs = [p.strip().rstrip(sep) for p in body.parent_prefixes if p and p.strip()]
            scored_indices: list[tuple[int, int, int, int]] = []
            with _cell_name_block_cache_lock:
                cached_keys = set(_cell_name_block_cache.keys())
            for bi, b in enumerate(blocks):
                if not _block_matches_kind(b, want_mask):
                    continue
                bx0, by0, bx1, by1 = b.bbox_q
                if bx1 < qx0 or bx0 > qx1 or by1 < qy0 or by0 > qy1:
                    continue
                if prefs:
                    ok_pref = False
                    for pr in prefs:
                        pr_hi = pr + "\uffff"
                        if b.last_parent >= pr and b.first_parent <= pr_hi:
                            ok_pref = True
                            break
                    if not ok_pref:
                        continue
                # Prefer already-cached blocks, then tightest bounding box containing/nearest query point.
                ck = _block_cache_key(bi)
                in_cache = 0 if (ck is not None and ck in cached_keys) else 1
                dx_q = (bx0 - qx_pt) if qx_pt < bx0 else (qx_pt - bx1 if qx_pt > bx1 else 0)
                dy_q = (by0 - qy_pt) if qy_pt < by0 else (qy_pt - by1 if qy_pt > by1 else 0)
                area_q = (bx1 - bx0 + 1) * (by1 - by0 + 1)
                scored_indices.append((in_cache, dx_q * dx_q + dy_q * dy_q, area_q, bi))
            scored_indices.sort()
            chosen = [bi for _, _, _, bi in scored_indices[: body.max_blocks]]
            best_dist2 = max_dist * max_dist
            nb_dist2 = (max_dist * 3.0) ** 2 if body.include_neighbors else best_dist2
            best_item: dict[str, Any] | None = None
            neighbors: list[tuple[float, dict[str, Any]]] = []
            scanned = 0
            # Incremental batch scan (1st cached or 2-block probe) with early exit once matched!
            pos = 0
            while pos < len(chosen):
                step = 1 if (pos == 0 and scored_indices[0][0] == 0) else 2
                batch_ids = chosen[pos : pos + step]
                pos += step
                for _, dec in _load_decoded_blocks(batch_ids):
                    scanned += 1
                    off = 0
                    for pi, parent in enumerate(dec.parents):
                        cnt = dec.parent_counts[pi]
                        if prefs and not any(parent == pr or parent.startswith(pr + sep) for pr in prefs):
                            off += cnt
                            continue
                        for ci in range(off, off + cnt):
                            kd = int(dec.kinds[ci])
                            if (want_mask & (1 << kd)) == 0:
                                continue
                            cx = dequantize_coord_u16(dec.x_q[ci], dx0, dx1)
                            cy = dequantize_coord_u16(dec.y_q[ci], dy0, dy1)
                            d2 = (cx - body.x_um) ** 2 + (cy - body.y_um) ** 2
                            if d2 <= nb_dist2:
                                lf = dec.leaves[ci]
                                item_obj = {
                                    "name": f"{parent}{sep}{lf}" if parent else lf,
                                    "parent": parent,
                                    "leaf": lf,
                                    "x_um": round(cx, 4),
                                    "y_um": round(cy, 4),
                                    "kind": kd,
                                }
                                if d2 <= best_dist2:
                                    best_dist2 = d2
                                    best_item = item_obj
                                if body.include_neighbors:
                                    neighbors.append((d2, item_obj))
                        off += cnt
                if best_item is not None:
                    break
            if best_item is None:
                out_items: list[dict[str, Any]] = []
            elif body.include_neighbors and len(neighbors) > 1:
                neighbors.sort(key=lambda pair: pair[0])
                seen_names = {best_item["name"]}
                out_items = [best_item]
                for _, nb in neighbors:
                    if nb["name"] not in seen_names:
                        seen_names.add(nb["name"])
                        out_items.append(nb)
                        if len(out_items) >= 12:
                            break
            else:
                out_items = [best_item]
            return {
                "items": out_items,
                "truncated": len(scored_indices) > scanned,
                "blocks_scanned": scanned,
                "total_blocks": total_blocks,
            }

        # mode == "search" or "bbox"
        q_raw = body.query.strip().replace("\\", "")
        is_wild_all = (not q_raw) or (q_raw == "*")
        has_wild = (not is_wild_all) and ("*" in q_raw or "?" in q_raw)
        wild_re = (
            re.compile("^" + re.escape(q_raw).replace(r"\*", ".*").replace(r"\?", ".") + "$", re.IGNORECASE)
            if has_wild
            else None
        )
        wild_part_re = (
            re.compile(re.escape(q_raw).replace(r"\*", ".*").replace(r"\?", "."), re.IGNORECASE)
            if has_wild
            else None
        )
        q_lower = "" if is_wild_all else q_raw.lower()
        q_terms = [] if (is_wild_all or has_wild) else [t for t in q_lower.split() if t]
        scope_pref = body.scope_prefix.strip().replace("\\", "").strip(sep)
        bbox_q_bounds: tuple[int, int, int, int] | None = None
        bx0_um = by0_um = bx1_um = by1_um = 0.0
        if body.mode == "bbox":
            if not body.bbox_um:
                raise DomainError("bbox_um is required for bbox cell search.", code="invalid_request", status_code=422)
            bx0_um, by0_um, bx1_um, by1_um = body.bbox_um
            if bx1_um < bx0_um:
                bx0_um, bx1_um = bx1_um, bx0_um
            if by1_um < by0_um:
                by0_um, by1_um = by1_um, by0_um
            bbox_q_bounds = (
                quantize_coord_u16(bx0_um, dx0, dx1),
                quantize_coord_u16(by0_um, dy0, dy1),
                quantize_coord_u16(bx1_um, dx0, dx1),
                quantize_coord_u16(by1_um, dy0, dy1),
            )

        # Narrow candidate blocks by exact hierarchy prefix when scope_prefix or `mod/sub/...` query is given
        prefix_filter: str | None = scope_pref or None
        if prefix_filter is None and len(q_terms) == 1 and sep in q_raw and not has_wild:
            p_head = q_raw.rsplit(sep, 1)[0]
            if p_head:
                prefix_filter = p_head

        cand: list[int] = []
        for bi, b in enumerate(blocks):
            if not _block_matches_kind(b, want_mask):
                continue
            if bbox_q_bounds is not None:
                bqx0, bqy0, bqx1, bqy1 = b.bbox_q
                if bqx1 < bbox_q_bounds[0] or bqx0 > bbox_q_bounds[2] or bqy1 < bbox_q_bounds[1] or bqy0 > bbox_q_bounds[3]:
                    continue
            if prefix_filter is not None:
                if b.last_parent < prefix_filter or b.first_parent > prefix_filter + "\uffff":
                    continue
            cand.append(bi)

        chosen = cand[: body.max_blocks]
        items = []
        hit_limit = False
        for _, dec in _load_decoded_blocks(chosen):
            off = 0
            for pi, parent in enumerate(dec.parents):
                cnt = dec.parent_counts[pi]
                if scope_pref and parent != scope_pref and not parent.startswith(scope_pref + sep):
                    off += cnt
                    continue
                p_low = parent.lower()
                for ci in range(off, off + cnt):
                    kd = int(dec.kinds[ci])
                    if (want_mask & (1 << kd)) == 0:
                        continue
                    cx = dequantize_coord_u16(dec.x_q[ci], dx0, dx1)
                    cy = dequantize_coord_u16(dec.y_q[ci], dy0, dy1)
                    if bbox_q_bounds is not None and not (bx0_um <= cx <= bx1_um and by0_um <= cy <= by1_um):
                        continue
                    lf = dec.leaves[ci]
                    full_name = f"{parent}{sep}{lf}" if parent else lf
                    if wild_re is not None and wild_part_re is not None:
                        if not (wild_re.search(full_name) or wild_part_re.search(full_name) or wild_re.search(lf)):
                            continue
                    elif q_terms:
                        full_low = f"{p_low}{sep}{lf.lower()}" if p_low else lf.lower()
                        if not all(term in full_low for term in q_terms):
                            continue
                    items.append({
                        "name": full_name,
                        "parent": parent,
                        "leaf": lf,
                        "x_um": round(cx, 4),
                        "y_um": round(cy, 4),
                        "kind": kd,
                    })
                    if len(items) >= body.limit:
                        hit_limit = True
                        break
                off += cnt
                if hit_limit:
                    break
            if hit_limit:
                break
        return {
            "items": items,
            "truncated": hit_limit or len(cand) > len(chosen),
            "blocks_scanned": len(chosen),
            "total_blocks": total_blocks,
        }


def read_artifact_binary(
    service: Any,
    artifact_id: UUID,
    *,
    thumbnail: bool = False,
    byte_offset: int | None = None,
    byte_length: int | None = None,
    accept_gzip: bool = False,
    enforce_pack_part_slice_only: bool = False,
    max_pack_slice_bytes: int = 1_048_576,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    want_slice = (not thumbnail) and (byte_offset is not None or byte_length is not None)
    if want_slice:
        if byte_offset is None or byte_offset < 0 or byte_length is None or byte_length <= 0:
            raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
    with service.db.connect() as conn:
        if want_slice:
            assert byte_offset is not None and byte_length is not None
            res = _read_artifact_slices_in_conn(
                conn,
                schema,
                artifact_id,
                [(byte_offset, byte_length)],
                service=service,
                allow_cell_name_part=not enforce_pack_part_slice_only,
                max_pack_slice_bytes=max_pack_slice_bytes if enforce_pack_part_slice_only else None,
            )
            slice_bytes = res["slices"][0]
            end_inclusive = byte_offset + len(slice_bytes) - 1
            return {
                "bytes": slice_bytes,
                "mime_type": res["mime_type"],
                "etag": f'{res["etag"]}-r{byte_offset}-{end_inclusive}',
                "total_length": res["total_length"],
                "start": byte_offset,
                "end": end_inclusive,
            }

        row = None
        if _artifact_table_exists(conn, schema):
            row = conn.execute(
                sql.SQL(
                    "SELECT area_project_id, mime_type, view_name, metadata, sha256, "
                    "octet_length(artifact_bytes) AS total_length, artifact_bytes, thumbnail_bytes "
                    "FROM {} WHERE id=%s AND state='active'"
                ).format(tbl),
                (artifact_id,),
            ).fetchone()
        if not row:
            # [TEMP_ARTIFACT_FALLBACK]
            t_row = temp_get_artifact(conn, schema, artifact_id, include_bytes=True)
            if t_row and t_row.get("state") == "active":
                row = t_row
        if not row:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)
        if row["area_project_id"]:
            proj = service.db.record(conn, row["area_project_id"], kind="project")
            service.authorize(conn, proj, write=False)
        elif not service.access.development:
            raise DomainError("Artifact not found.", code="not_found", status_code=404)
        vname = str(row.get("view_name") or "")
        meta = row.get("metadata") or {}
        if enforce_pack_part_slice_only and not thumbnail and (
            _is_pack_part_artifact(vname, meta) or _is_cell_name_part_artifact(vname, meta)
        ):
            raise DomainError(
                "Full download of internal pack parts is disabled; request bounded slices instead.",
                code="pack_full_download_disabled",
                status_code=403,
            )
        sha_hex = bytes(row["sha256"]).hex()
        if thumbnail and row.get("thumbnail_bytes"):
            raw_thumb = decrypt_blob(row["thumbnail_bytes"], aad=AAD_THUMBNAIL_BYTES)
            return {
                "bytes": raw_thumb,
                "mime_type": "image/png",
                "etag": sha_hex + "-thumb",
                "total_length": len(raw_thumb),
            }
        full_bytes = decrypt_blob(row["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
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


class QueryNetRoutesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    net_names: list[str] | None = Field(default=None, max_length=2000)
    net_prefix: str | None = Field(default=None, max_length=512)
    bbox_um: tuple[float, float, float, float] | None = None
    layers: list[str] | None = Field(default=None, max_length=64)
    include_vias: bool = True
    max_nets: int = Field(default=200, ge=1, le=2000)
    max_segments: int = Field(default=50_000, ge=1, le=200_000)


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


def _env_mib(name: str, default_mib: int, *, min_mib: int = 16, max_mib: int = 1024) -> int:
    try:
        val = int(os.environ.get(name, str(default_mib)).strip())
    except ValueError:
        val = default_mib
    return max(min_mib, min(max_mib, val)) * 1024 * 1024


_NET_ROUTE_RAW_CACHE_MAX_ITEMS = 1024
_NET_ROUTE_RAW_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RAW_CACHE_MIB", 192)
_NET_ROUTE_RESP_CACHE_MAX_ITEMS = 48
_NET_ROUTE_RESP_CACHE_MAX_BYTES = _env_mib("NET_ROUTE_RESP_CACHE_MIB", 32, min_mib=4, max_mib=256)
_NET_ROUTE_INDEX_CACHE_MAX_ITEMS = 24
_NET_ROUTE_QUERY_CHUNK_BATCH = 64
_net_route_raw_cache: OrderedDict[tuple[str, str, str], bytes] = OrderedDict()
_net_route_raw_cache_bytes = 0
_net_route_raw_cache_lock = threading.Lock()
_net_route_resp_cache: OrderedDict[tuple[Any, ...], bytes] = OrderedDict()
_net_route_resp_cache_bytes = 0
_net_route_resp_cache_lock = threading.Lock()
_net_route_index_cache: OrderedDict[tuple[str, str], Any] = OrderedDict()
_net_route_index_cache_lock = threading.Lock()
_net_route_pool: ThreadPoolExecutor | None = None
_net_route_pool_lock = threading.Lock()


def _get_net_route_pool() -> ThreadPoolExecutor:
    global _net_route_pool
    if _net_route_pool is not None:
        return _net_route_pool
    with _net_route_pool_lock:
        if _net_route_pool is None:
            workers = min(6, max(2, os.cpu_count() or 2))
            _net_route_pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="fp-netroute")
        return _net_route_pool


def _load_raw_net_route_chunks(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    sha256_hexes: list[str],
) -> tuple[dict[str, bytes], int]:
    """Load and LZMA-decompress CAS `net_route` chunks using a bounded project-scoped LRU cache + parallel pool.

    Returns `(sha256 -> raw_NETC_bytes, cache_hits)`.
    Caller MUST authorize `fp_version` and ensure `sha256_hexes` come strictly from that version's index.
    """
    global _net_route_raw_cache_bytes
    if not sha256_hexes:
        return {}, 0

    unique_shas = list(dict.fromkeys(sha256_hexes))
    raw_by_sha: dict[str, bytes] = {}
    misses: list[str] = []
    hits = 0

    with _net_route_raw_cache_lock:
        for sha in unique_shas:
            key = (project_id, block_id, sha)
            cached = _net_route_raw_cache.get(key)
            if cached is not None:
                _net_route_raw_cache.move_to_end(key)
                raw_by_sha[sha] = cached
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
        if len(miss_items) >= 2:
            pool = _get_net_route_pool()
            decompressed = list(pool.map(lambda kv: (kv[0], decompress_net_route_chunk_raw(kv[1])), miss_items))
        else:
            decompressed = [(k, decompress_net_route_chunk_raw(v)) for k, v in miss_items]

        with _net_route_raw_cache_lock:
            for sha, raw in decompressed:
                raw_by_sha[sha] = raw
                if len(raw) <= _NET_ROUTE_RAW_CACHE_MAX_BYTES // 4:
                    key = (project_id, block_id, sha)
                    prev = _net_route_raw_cache.pop(key, None)
                    if prev is not None:
                        _net_route_raw_cache_bytes -= len(prev)
                    _net_route_raw_cache[key] = raw
                    _net_route_raw_cache_bytes += len(raw)
                    while (
                        len(_net_route_raw_cache) > _NET_ROUTE_RAW_CACHE_MAX_ITEMS
                        or _net_route_raw_cache_bytes > _NET_ROUTE_RAW_CACHE_MAX_BYTES
                    ):
                        _, evicted = _net_route_raw_cache.popitem(last=False)
                        _net_route_raw_cache_bytes -= len(evicted)

    return raw_by_sha, hits


def _load_net_route_index_for_fp(conn: Any, schema: str, fp_row: dict[str, Any]) -> tuple[Any, str, str]:
    p = fp_row["payload"] or {}
    nrp = p.get("net_route_pack")
    if not isinstance(nrp, dict) or not nrp.get("index_artifact_id"):
        raise DomainError("No DAFPNET1 net-route pack is attached to this floorplan version.", code="net_route_pack_not_found", status_code=404)
    idx_uid = UUID(str(nrp["index_artifact_id"]))
    native_pid = str(p.get("native_project_id") or fp_row["project_id"])
    native_bid = str(p.get("native_block_id") or fp_row["block_id"])
    cache_key = (schema, str(idx_uid))
    with _net_route_index_cache_lock:
        cached_idx = _net_route_index_cache.get(cache_key)
        if cached_idx is not None:
            _net_route_index_cache.move_to_end(cache_key)
            return cached_idx, native_pid, native_bid

    idx_bytes: bytes | None = None
    if _artifact_table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        arow = conn.execute(
            sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s AND state='active'").format(tbl),
            (idx_uid,),
        ).fetchone()
        if arow and arow.get("artifact_bytes"):
            idx_bytes = decrypt_blob(arow["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
    if idx_bytes is None:
        trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
        if trow and trow.get("state") == "active" and trow.get("artifact_bytes"):
            idx_bytes = bytes(trow["artifact_bytes"])
    if idx_bytes is None:
        raise DomainError("Net-route pack index artifact not found.", code="net_route_pack_not_found", status_code=404)
    decoded_idx = decode_net_route_index_artifact(idx_bytes)
    with _net_route_index_cache_lock:
        _net_route_index_cache[cache_key] = decoded_idx
        _net_route_index_cache.move_to_end(cache_key)
        while len(_net_route_index_cache) > _NET_ROUTE_INDEX_CACHE_MAX_ITEMS:
            _net_route_index_cache.popitem(last=False)
    return decoded_idx, native_pid, native_bid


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
        index, native_pid, native_bid = _load_net_route_index_for_fp(conn, schema, fp_row)

        layer_idx_filter: set[int] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}
            layer_idx_filter = {i for i, ln in enumerate(index.metal_layers) if ln.upper() in want_up}

        target_set: set[str] | None = None
        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
            cand_chunks = select_chunks_for_nets(index, target_set)
        elif body.net_prefix:
            cand_chunks = select_chunks_for_prefix(index, body.net_prefix.strip())
        elif body.bbox_um is not None:
            cand_chunks = select_chunks_for_bbox(index, body.bbox_um, layer_indices=layer_idx_filter)
        else:
            cand_chunks = index.chunks[:4]

        if body.bbox_um is not None and (target_set is not None or body.net_prefix):
            bx0, by0, bx1, by1 = body.bbox_um
            cand_chunks = [
                c for c in cand_chunks
                if not (c.bbox_um[2] < bx0 or c.bbox_um[0] > bx1 or c.bbox_um[3] < by0 or c.bbox_um[1] > by1)
            ]

        nets_out: list[dict[str, Any]] = []
        seg_total = 0
        via_total = 0
        chunks_read = 0
        truncated = False
        prefix_clean = body.net_prefix.strip() if (body.net_prefix and target_set is None) else None

        for b_start in range(0, len(cand_chunks), _NET_ROUTE_QUERY_CHUNK_BATCH):
            batch = cand_chunks[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
            raw_chunks_map, _ = _load_raw_net_route_chunks(
                conn,
                schema,
                project_id=native_pid,
                block_id=native_bid,
                sha256_hexes=[c.sha256 for c in batch],
            )
            chunks_read += len(raw_chunks_map)
            for cref in batch:
                raw_body = raw_chunks_map.get(cref.sha256)
                if raw_body is None:
                    continue
                rem_nets = body.max_nets - len(nets_out)
                if rem_nets <= 0:
                    truncated = True
                    break
                decoded = decode_net_route_chunk(
                    b"",
                    index,
                    raw_body=raw_body,
                    target_nets=target_set,
                    net_prefix=prefix_clean,
                    bbox_um=body.bbox_um,
                    layer_indices=layer_idx_filter,
                    include_vias=body.include_vias,
                    max_nets=rem_nets,
                )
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
                                "layer_idx": s.layer_idx,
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
        "metal_layers": index.metal_layers,
        "chunks_total": len(index.chunks),
        "chunks_read": chunks_read,
        "net_count": len(nets_out),
        "segment_count": seg_total,
        "via_count": via_total,
        "truncated": truncated,
        "nets": nets_out,
    }


def query_version_net_routes_binary(
    service: Any,
    fp_version_id: UUID,
    body: QueryNetRoutesBinaryInput,
) -> bytes:
    """Zero-copy `DAFPNRB1` binary SoA endpoint for 60fps WebGL2 rendering (uses spatial pruning + LRU caches)."""
    global _net_route_resp_cache_bytes
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        index, native_pid, native_bid = _load_net_route_index_for_fp(conn, schema, fp_row)

        layer_idx_filter: set[int] | None = None
        if body.layers:
            want_up = {ln.strip().upper() for ln in body.layers if ln and ln.strip()}
            layer_idx_filter = {i for i, ln in enumerate(index.metal_layers) if ln.upper() in want_up}

        target_set: set[str] | None = None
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
            lkey = tuple(sorted(layer_idx_filter)) if layer_idx_filter is not None else None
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
            with _net_route_resp_cache_lock:
                cached_resp = _net_route_resp_cache.get(resp_cache_key)
                if cached_resp is not None:
                    _net_route_resp_cache.move_to_end(resp_cache_key)
                    return cached_resp

        if body.net_names:
            target_set = {n.strip() for n in body.net_names if n and n.strip()}
            cand_chunks = select_chunks_for_nets(index, target_set)
        elif prefix_clean:
            cand_chunks = select_chunks_for_prefix(index, prefix_clean)
        elif body.bbox_um is not None:
            cand_chunks = select_chunks_for_bbox(index, body.bbox_um, layer_indices=layer_idx_filter)
        else:
            cand_chunks = index.chunks[:8]

        if body.bbox_um is not None and (target_set is not None or prefix_clean):
            bx0, by0, bx1, by1 = body.bbox_um
            cand_chunks = [
                c for c in cand_chunks
                if not (c.bbox_um[2] < bx0 or c.bbox_um[0] > bx1 or c.bbox_um[3] < by0 or c.bbox_um[1] > by1)
            ]

        seg_f32 = array("f")
        via_f32 = array("f")
        sample_names: list[str] = []
        net_total = 0
        seg_total = 0
        chunks_read = 0
        cache_hits = 0
        truncated = False
        max_sample_names = 400 if want_net_names else 0

        # Batch DB/decompression reads so OA servers minimize SQL round-trips while stopping early on cap.
        for b_start in range(0, len(cand_chunks), _NET_ROUTE_QUERY_CHUNK_BATCH):
            batch = cand_chunks[b_start : b_start + _NET_ROUTE_QUERY_CHUNK_BATCH]
            raw_chunks_map, batch_hits = _load_raw_net_route_chunks(
                conn,
                schema,
                project_id=native_pid,
                block_id=native_bid,
                sha256_hexes=[c.sha256 for c in batch],
            )
            chunks_read += len(raw_chunks_map)
            cache_hits += batch_hits
            for cref in batch:
                raw_body = raw_chunks_map.get(cref.sha256)
                if raw_body is None:
                    continue
                rem_nets = body.max_nets - net_total
                rem_segs = body.max_segments - seg_total
                if rem_nets <= 0 or rem_segs <= 0:
                    truncated = True
                    break
                names_c, n_cnt, s_cnt, _, c_trunc = decode_net_route_chunk_into_arrays(
                    raw_body,
                    index,
                    seg_f32=seg_f32,
                    via_f32=via_f32,
                    target_nets=target_set,
                    net_prefix=prefix_clean if target_set is None else None,
                    bbox_um=body.bbox_um,
                    layer_indices=layer_idx_filter,
                    include_vias=body.include_vias,
                    max_nets=rem_nets,
                    max_segments=rem_segs,
                    max_net_names=max(0, max_sample_names - len(sample_names)),
                )
                net_total += n_cnt
                seg_total += s_cnt
                if names_c:
                    sample_names.extend(names_c)
                if c_trunc:
                    truncated = True
                    break
            if truncated:
                break

    # Compute exact data bbox only for Net Search / Fit-to-Nets mode (Viewport BBox mode skips this O(N) Python scan)
    data_bbox: list[float] | None = None
    if seg_f32 and body.bbox_um is None:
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

    payload = pack_net_route_render_binary(
        seg_f32=seg_f32,
        via_f32=via_f32,
        net_count=net_total,
        chunks_read=chunks_read,
        chunks_total=len(index.chunks),
        truncated=truncated,
        meta={
            "mode": "routes",
            "fp_version_id": str(fp_version_id),
            "fp_ver": index.fp_ver,
            "pack_id": index.pack_id,
            "chunk_order": index.chunk_order,
            "metal_layers": index.metal_layers,
            "layer_default_widths_um": index.layer_default_widths_um,
            "cache_hits": cache_hits,
            "data_bbox_um": data_bbox,
            "sample_nets": sample_names,
        },
    )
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
    return payload


def diff_version_net_routes(
    service: Any,
    fp_version_id: UUID,
    compare_fp_version_id: UUID,
    *,
    max_changed_nets: int = 500,
    include_geometry: bool = False,
) -> dict[str, Any]:
    """Compute exact ECO routing diff between two versions by skipping all SHA-256-identical CAS chunks."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        row_b = service.db.record(conn, fp_version_id, kind="fp_version")
        row_a = service.db.record(conn, compare_fp_version_id, kind="fp_version")
        proj_b = service.db.record(conn, row_b["project_id"], kind="project")
        service.authorize(conn, proj_b, write=False)
        if row_a["project_id"] != row_b["project_id"]:
            proj_a = service.db.record(conn, row_a["project_id"], kind="project")
            service.authorize(conn, proj_a, write=False)

        idx_a, pid_a, bid_a = _load_net_route_index_for_fp(conn, schema, row_a)
        idx_b, pid_b, bid_b = _load_net_route_index_for_fp(conn, schema, row_b)
        _, only_a, only_b = diff_net_route_indices(idx_a, idx_b)

        bytes_a = (
            read_cas_chunk_bytes(
                conn,
                schema,
                project_id=pid_a,
                block_id=bid_a,
                pack_family="net_route",
                sha256_hexes=[c.sha256 for c in only_a],
            )
            if only_a
            else {}
        )
        bytes_b = (
            read_cas_chunk_bytes(
                conn,
                schema,
                project_id=pid_b,
                block_id=bid_b,
                pack_family="net_route",
                sha256_hexes=[c.sha256 for c in only_b],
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

        idx_a, pid_a, bid_a = _load_net_route_index_for_fp(conn, schema, row_a)
        idx_b, pid_b, bid_b = _load_net_route_index_for_fp(conn, schema, row_b)
        unchanged_shas, only_a, only_b = diff_net_route_indices(idx_a, idx_b)

        raw_a, hits_a = _load_raw_net_route_chunks(
            conn, schema, project_id=pid_a, block_id=bid_a, sha256_hexes=[c.sha256 for c in only_a]
        )
        raw_b, hits_b = _load_raw_net_route_chunks(
            conn, schema, project_id=pid_b, block_id=bid_b, sha256_hexes=[c.sha256 for c in only_b]
        )

    nets_a: dict[str, Any] = {}
    for cref in only_a:
        rb = raw_a.get(cref.sha256)
        if rb is None:
            continue
        for nr in decode_net_route_chunk(b"", idx_a, raw_body=rb, include_vias=include_vias):
            nets_a[nr.name] = nr

    nets_b: dict[str, Any] = {}
    for cref in only_b:
        rb = raw_b.get(cref.sha256)
        if rb is None:
            continue
        for nr in decode_net_route_chunk(b"", idx_b, raw_body=rb, include_vias=include_vias):
            nets_b[nr.name] = nr

    # Unified metal layer index mapping (prefer target version order, append any base-only layers)
    metal_layers = list(idx_b.metal_layers)
    layer_id_by_name = {nm: i for i, nm in enumerate(metal_layers)}
    for nm in idx_a.metal_layers:
        if nm not in layer_id_by_name:
            layer_id_by_name[nm] = len(metal_layers)
            metal_layers.append(nm)

    def _seg_key(s: Any) -> tuple[str, float, float, float, float, float]:
        return (s.layer, s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um)

    def _via_key(v: Any) -> tuple[str, str, float, float, str]:
        return (v.from_layer, v.to_layer, v.x_um, v.y_um, v.via_master)

    seg_f32 = array("f")
    via_f32 = array("f")
    seg_cap = max(1, min(500_000, int(max_segments)))
    net_cap = max(1, min(5000, int(max_changed_nets)))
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
        chunks_read=len(only_a) + len(only_b),
        chunks_total=len(idx_b.chunks),
        truncated=truncated,
        meta={
            "mode": "diff",
            "base_fp_ver": idx_a.fp_ver,
            "target_fp_ver": idx_b.fp_ver,
            "metal_layers": metal_layers,
            "layer_default_widths_um": idx_b.layer_default_widths_um,
            "cache_hits": hits_a + hits_b,
            "chunks_unchanged_skipped": len(unchanged_shas),
            "dedup_ratio_pct": round(100.0 * len(unchanged_shas) / max(1, len(idx_b.chunks)), 2),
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
            except DomainError:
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
        safe_base = f"{scene.design_name}_{fp_ver}"
        if fmt == "innovus":
            return (export_innovus_tcl(scene, overrides, proposal_title=title, only_changed=only_changed), f"{safe_base}_innovus.tcl", "text/plain; charset=utf-8")
        if fmt == "icc2":
            return (export_icc2_tcl(scene, overrides, proposal_title=title, only_changed=only_changed), f"{safe_base}_icc2.tcl", "text/plain; charset=utf-8")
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
    is_top = p.get("scope_kind") == "top" or blk_name.strip() == proj_name.strip()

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
                att_bytes = decrypt_blob(arow["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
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
            is_top = bname.strip() == proj_name.strip()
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
                **r["payload"],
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
            **saved["payload"],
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
