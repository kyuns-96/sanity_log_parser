"""Shared Layer-0 helpers and RBAC delegates for OA Floorplan services."""
from __future__ import annotations

import gzip
import io
from math import isfinite
from typing import Any, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.design_steps import catalog_series_key, design_step_order, normalize_eco_stage
from common.floorplan import FloorplanScene
from common.floorplan.temp_artifact_fallback import temp_get_artifact
from common.sanity_common import ReviewError
from .schemas import DEFAULT_SUBBLOCK_CHECKLIST, DEFAULT_TOP_CHECKLIST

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
    """Return active `fp_version` rows belonging to the same progression series, ordered syn..chip_finish..ecoNN."""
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


def _authorize_fp_version(
    service: Any,
    conn: Any,
    fp_version_id: UUID | str,
    *,
    write: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    fn = getattr(service, "authorize_fp_version", None)
    if fn is not None:
        return fn(conn, fp_version_id, write=write)
    uid = fp_version_id if isinstance(fp_version_id, UUID) else UUID(str(fp_version_id))
    fp_row = service.db.record(conn, uid, kind="fp_version")
    proj = service.db.record(conn, fp_row["project_id"], kind="project")
    proj = service.authorize(conn, proj, write=write)
    return fp_row, proj


def _authorize_joined_project(
    service: Any,
    conn: Any,
    area_project_id: UUID | None,
    proj_row: dict[str, Any] | None,
) -> None:
    fn = getattr(service, "authorize_joined_project", None)
    if fn is not None:
        fn(conn, area_project_id, proj_row)
        return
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
    fn = getattr(service, "authorize_visible_batch", None)
    if fn is not None:
        return fn(conn, rows)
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
        row = temp_get_artifact(conn, schema, aid, include_bytes=False)
    if not row or not row["metadata"]:
        raise DomainError("Master floorplan scene metadata not found.", code="scene_not_found", status_code=404)
    return FloorplanScene.model_validate(row["metadata"])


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
