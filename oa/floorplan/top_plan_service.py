"""TOP Planning catalog, subblock real-DB bundle, plan CRUD & Visio VSDX import/export (Layer 2)."""
from __future__ import annotations

from typing import Any
from uuid import UUID

from common.area_power.errors import DomainError
from common.area_power.tracking import is_project_top_block
from common.design_steps import normalize_eco_stage
from common.floorplan import (
    TopVisioParseRequest,
    VisioVsdxError,
    drop_legacy_top_bus_links,
    export_top_plan_to_vsdx,
    parse_vsdx_for_top_plan,
    read_visio_drawing,
)
from ._service_common import _authorize_fp_version, _load_master_scene, _row_stage_key
from .schemas import ExportTopVisioInput, SaveTopFloorplanPlanInput


def _upload_area_summary(upload_row: dict[str, Any], unit_area: float | None) -> dict[str, Any]:
    root = (upload_row.get("root_summary") or {}).get("metrics") or {}
    meta = (
        ((upload_row.get("input_contract") or {}).get("metadata") or {})
        if isinstance(upload_row.get("input_contract"), dict)
        else {}
    )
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

        blk_rows = [b for b in service.all_records(conn, "block", project_id=project_id) if b.get("state") != "archived"]
        fp_rows = [
            r for r in service.all_records(conn, "fp_version", project_id=project_id) if r.get("state") != "archived"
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
            r
            for r in service.all_records(conn, "fp_top_plan", project_id=project_id, latest=True)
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
    """Load a real sub-block Floorplan DB bundle for TOP swap."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        blk = service.db.record(conn, fp_row["block_id"], kind="block")
        blk_name = str((blk.get("payload") or {}).get("name") or "")
        scene = _load_master_scene(conn, schema, fp_row)
        p = fp_row.get("payload") or {}

        upload_row = None
        if p.get("linked_area_upload_id"):
            try:
                upload_row = service.db.upload(conn, UUID(str(p["linked_area_upload_id"])))
            except Exception:
                upload_row = None
        if upload_row is None:
            ups = service.db.uploads(
                conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1
            )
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
    """Create or update a TOP floorplan planning/review layout."""
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        if body.base_fp_version_id is not None:
            base_fp = service.db.record(conn, body.base_fp_version_id, kind="fp_version")
            if base_fp["project_id"] != project_id:
                raise DomainError(
                    "Base floorplan version does not belong to project.",
                    code="scope_mismatch",
                    status_code=422,
                )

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
        k: [m.model_dump(mode="python") for m in v[:320]] for k, v in list(body.internal_macros.items())[:500]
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
