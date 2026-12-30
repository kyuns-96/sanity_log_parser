"""Floorplan PPA / Area-Power CSV hierarchy metrics extraction and comparison context (Layer 1)."""
from __future__ import annotations

from collections import OrderedDict
import csv
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import io
from math import isfinite
import threading
from typing import Any
from uuid import UUID

from common.area_power.csv_input import _unpack as unpack_area_csv_bytes
from common.area_power.errors import DomainError
from common.area_power.layered_csv import load_base_upload
from common.design_steps import design_stages_match, normalize_eco_stage
from ._service_common import is_layered_needed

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
    "comb_area",
    "seq_area",
    "sram_area",
    "cts_area",
    "cts_area_pct",
    "io_area",
    "others_area",
    "total_cells",
    "logic_cells",
    "comb_cells",
    "seq_cells",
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
    "comb_vt_slvt_pct",
    "comb_vt_lvt_pct",
    "comb_vt_rvt_pct",
    "comb_vt_hvt_pct",
    "comb_vt_slvt_llp_pct",
    "comb_vt_lvt_llp_pct",
    "comb_vt_rvt_llp_pct",
    "comb_vt_hvt_llp_pct",
    "seq_vt_slvt_pct",
    "seq_vt_lvt_pct",
    "seq_vt_rvt_pct",
    "seq_vt_hvt_pct",
    "seq_vt_slvt_llp_pct",
    "seq_vt_lvt_llp_pct",
    "seq_vt_rvt_llp_pct",
    "seq_vt_hvt_llp_pct",
)
_FLOORPLAN_CSV_DRIVE_KEYS = tuple(f"drv_{k}_pct" for k in _DRIVE_BIN_KEYS) + (
    "drv_sub1x_pct",
    "drv_d1_d3_pct",
    "drv_d4_plus_pct",
    "comb_drv_sub1x_pct",
    "comb_drv_d1_d3_pct",
    "comb_drv_d4_plus_pct",
    "seq_drv_sub1x_pct",
    "seq_drv_d1_d3_pct",
    "seq_drv_d4_plus_pct",
)
_FLOORPLAN_CSV_POWER_KEYS = (
    "pwr_all_internal_mw",
    "pwr_all_switching_mw",
    "pwr_all_leakage_mw",
    "pwr_all_total_mw",
    "pwr_logic_total_mw",
    "pwr_comb_internal_mw",
    "pwr_comb_switching_mw",
    "pwr_comb_leakage_mw",
    "pwr_comb_total_mw",
    "pwr_seq_internal_mw",
    "pwr_seq_switching_mw",
    "pwr_seq_leakage_mw",
    "pwr_seq_total_mw",
    "pwr_cts_internal_mw",
    "pwr_cts_switching_mw",
    "pwr_cts_leakage_mw",
    "pwr_cts_total_mw",
    "pwr_sram_total_mw",
    "pwr_io_total_mw",
    "pwr_others_total_mw",
)
_FLOORPLAN_CSV_PCT_KEYS = frozenset(("cts_area_pct",) + _FLOORPLAN_CSV_VTH_KEYS + _FLOORPLAN_CSV_DRIVE_KEYS)
_FLOORPLAN_CSV_METRIC_KEYS = (
    _FLOORPLAN_CSV_AREA_KEYS + _FLOORPLAN_CSV_VTH_KEYS + _FLOORPLAN_CSV_DRIVE_KEYS + _FLOORPLAN_CSV_POWER_KEYS
)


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
        collected.sort(key=lambda item: (item[1], -item[2], item[0]))
        collected = collected[:_MAX_FLOORPLAN_METRICS_INSTANCES]
        collected.sort(key=lambda item: item[0])

    root_prefix = csv_root_path or fallback_root_path
    root_prefix_sep = (root_prefix + sep) if root_prefix else ""
    out: list[tuple[str, str, int, dict[str, Any]]] = []
    for _row_idx, depth, _sort_area, raw_path, src in collected:
        rel_raw = (
            raw_path[len(root_prefix_sep) :]
            if (root_prefix_sep and raw_path.startswith(root_prefix_sep))
            else raw_path
        )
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
        rel_raw = raw_path[len(prefix_sep) :] if (prefix_sep and raw_path.startswith(prefix_sep)) else raw_path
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
_FP_UPLOAD_METRICS_CACHE: OrderedDict[
    tuple[str, str, str], tuple[str | None, list[tuple[str, str, int, dict[str, Any]]], bool]
] = OrderedDict()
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
                "comb_area": src.get("comb_area"),
                "seq_area": src.get("seq_area"),
                "sram_area": src.get("sram_area"),
                "cts_area": cts_area,
                "cts_area_pct": cts_area_pct,
                "io_area": src.get("io_area"),
                "others_area": src.get("others_area"),
                "total_cells": src.get("total_cells"),
                "logic_cells": src.get("logic_cells"),
                "comb_cells": src.get("comb_cells"),
                "seq_cells": src.get("seq_cells"),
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
                **({k: src[k] for k in _FLOORPLAN_CSV_VTH_KEYS if k.startswith(("comb_", "seq_")) and src.get(k) is not None}),
            },
            "drive": {
                "drv_sub1x_pct": drv_sub1x,
                "drv_d1_d3_pct": drv_d1_d3,
                "drv_d4_plus_pct": drv_d4_plus,
                **({k: src[k] for k in ("comb_drv_sub1x_pct", "comb_drv_d1_d3_pct", "comb_drv_d4_plus_pct", "seq_drv_sub1x_pct", "seq_drv_d1_d3_pct", "seq_drv_d4_plus_pct") if src.get(k) is not None}),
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
                "comb_mw": src.get("pwr_comb_total_mw"),
                "seq_mw": src.get("pwr_seq_total_mw"),
                "cts_mw": src.get("pwr_cts_total_mw"),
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

    u_meta = (
        (upload_row.get("input_contract") or {}).get("metadata")
        if isinstance(upload_row.get("input_contract"), dict)
        else None
    )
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


def _strip_hier_root(raw: str | None, root_prefix: str, sep: str) -> str:
    if not raw:
        return ""
    s = raw.strip()
    if root_prefix and s.startswith(root_prefix + sep):
        s = s[len(root_prefix) + len(sep) :]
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

        comp_row = None
        if comparison_id is not None:
            try:
                comp_row = service.db.record(conn, comparison_id, kind="comparison")
            except Exception:
                comp_row = None
        if comp_row is None:
            cand_comps = [
                r
                for r in service.all_records(conn, "comparison", project_id=project_id, block_id=block_id)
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

        tracking_info: dict[str, Any] | None = None
        try:
            rounds = [
                r for r in service.all_records(conn, "tracking_round", project_id=project_id) if r.get("state") != "archived"
            ]
            rounds.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
            fp_net_ver = str(p.get("net_ver") or "").strip()
            matched_round = (
                next((r for r in rounds if (r.get("payload") or {}).get("net_ver") == fp_net_ver), None)
                if fp_net_ver
                else None
            )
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
                    "needs_attention": counts["unexpected"] > 0
                    or counts["needs_review"] > 0
                    or any(st in ("failed", "mapping_review", "auth_error") for st in statuses),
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

        baseline_fp_version_id: str | None = None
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
                        r
                        for r in base_fps
                        if cur_stage
                        and design_stages_match(
                            (r.get("payload") or {}).get("design_stage")
                            or normalize_eco_stage((r.get("payload") or {}).get("eco_num")),
                            cur_stage,
                        )
                    ),
                    base_fps[0] if base_fps else None,
                )
                if matched_fp is not None:
                    baseline_fp_version_id = str(matched_fp["id"])
            except Exception:
                baseline_fp_version_id = None

        triage_info: dict[str, Any] | None = None
        try:
            ai_runs = [
                r
                for r in service.all_records(conn, "ai_run", parent_id=comp_row["id"])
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
                        "area_delta": float(area_c["delta"])
                        if area_c.get("delta") is not None and "excluded" not in area_c
                        else None,
                        "area_delta_pct": float(area_c["delta_pct"])
                        if area_c.get("delta_pct") is not None and "excluded" not in area_c
                        else None,
                        "area_damped_pct": float(area_c["damped_pct"])
                        if area_c.get("damped_pct") is not None and "excluded" not in area_c
                        else None,
                        "power_delta_mw": float(pwr_c["delta"]) if pwr_ok and pwr_c.get("delta") is not None else None,
                        "power_delta_pct": float(pwr_c["delta_pct"])
                        if pwr_ok and pwr_c.get("delta_pct") is not None
                        else None,
                        "power_damped_pct": float(pwr_c["damped_pct"])
                        if pwr_ok and pwr_c.get("damped_pct") is not None
                        else None,
                    })
                findings.sort(
                    key=lambda f: (
                        0 if f["verdict"] == "unexpected" else (1 if f["verdict"] == "needs_review" else 2),
                        -(abs(f["power_delta_mw"] or 0.0)),
                        -(abs(f["area_delta"] or 0.0)),
                    )
                )
                triage_info = {
                    "ai_run_id": str(latest_run["id"]),
                    "state": latest_run.get("state"),
                    "counts": t_counts,
                    "findings": findings[:120],
                }
        except Exception:
            triage_info = None

    per_hier_deltas: list[dict[str, Any]] = []
    root_delta: dict[str, Any] | None = None
    try:
        view = observation_view(service.db, service.db.raw.settings, comp_row)
        sep = view.cm.hierarchy_separator or "/"
        root_paths = [path for pos in view.children.get(None, []) for path in view.groups[pos].current_paths]
        root_prefix = root_paths[0] if root_paths else ""

        def _f(v: Any) -> float | None:
            if v is None:
                return None
            try:
                fv = float(v)
                return fv if isfinite(fv) else None
            except (ValueError, TypeError):
                return None

        for pos in view.children.get(None, []):
            g = view.groups[pos]
            b_area = _f(_sum_metric(view.baseline.rows, g.baseline_paths, "logic_area")) if view.baseline else None
            c_area = _f(_sum_metric(view.current.rows, g.current_paths, "logic_area"))
            b_pwr = (
                _f(_sum_metric(view.baseline.rows, g.baseline_paths, "pwr_all_total_mw")) if view.baseline else None
            )
            c_pwr = _f(_sum_metric(view.current.rows, g.current_paths, "pwr_all_total_mw"))
            root_delta = {
                "root_path": root_prefix or None,
                "logic_area_baseline": b_area,
                "logic_area_current": c_area,
                "logic_area_delta": (c_area - b_area) if (c_area is not None and b_area is not None) else None,
                "logic_area_delta_pct": round((c_area - b_area) / b_area * 100.0, 2)
                if (c_area is not None and b_area)
                else None,
                "power_baseline_mw": b_pwr,
                "power_current_mw": c_pwr,
                "power_delta_mw": round(c_pwr - b_pwr, 4) if (c_pwr is not None and b_pwr is not None) else None,
                "power_delta_pct": round((c_pwr - b_pwr) / b_pwr * 100.0, 2)
                if (c_pwr is not None and b_pwr)
                else None,
            }
            break

        raw_items: list[tuple[int, float, dict[str, Any]]] = []
        for g in view.groups:
            if not g.current_paths:
                continue
            b_area = (
                _f(_sum_metric(view.baseline.rows, g.baseline_paths, "logic_area"))
                if (view.baseline and g.baseline_paths)
                else None
            )
            c_area = _f(_sum_metric(view.current.rows, g.current_paths, "logic_area"))
            b_pwr = (
                _f(_sum_metric(view.baseline.rows, g.baseline_paths, "pwr_all_total_mw"))
                if (view.baseline and g.baseline_paths)
                else None
            )
            c_pwr = _f(_sum_metric(view.current.rows, g.current_paths, "pwr_all_total_mw"))
            a_delta = (
                (c_area - b_area)
                if (c_area is not None and b_area is not None)
                else (c_area if not g.baseline_paths else None)
            )
            p_delta = (
                (c_pwr - b_pwr)
                if (c_pwr is not None and b_pwr is not None)
                else (c_pwr if not g.baseline_paths else None)
            )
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
                mag = max(
                    abs(p_delta or 0.0) * 1000.0,
                    abs(a_delta or 0.0),
                    abs(c_pwr or 0.0) * 100.0,
                    abs(c_area or 0.0),
                )
                raw_items.append((
                    depth,
                    mag,
                    {
                        "path": rel,
                        "depth": depth,
                        "area_current": (c_area / share_div) if c_area is not None else None,
                        "area_delta": (a_delta / share_div) if a_delta is not None else None,
                        "area_delta_pct": a_pct,
                        "power_current_mw": (c_pwr / share_div) if c_pwr is not None else None,
                        "power_delta_mw": round(p_delta / share_div, 4) if p_delta is not None else None,
                        "power_delta_pct": p_pct,
                    },
                ))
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
