"""Floorplan checklist templates, review verdicts, placement proposals & block settings (Layer 2)."""
from __future__ import annotations

from datetime import datetime, timezone
from math import isfinite
from typing import Any
from uuid import UUID

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest
from common.floorplan import check_placement_collisions, is_macro_modified
from common.sanity_common import ReviewError
from ._service_common import (
    _authorize_fp_version,
    _load_checklist_template,
    _load_master_scene,
    _normalize_target_lvt_pct,
    _row_stage_key,
)
from .preset_store import (
    sanitize_ahb_sram_list,
    sanitize_checklist_views,
    sanitize_custom_views,
    summarize_reusable_settings,
)
from .schemas import (
    DEFAULT_SUBBLOCK_CHECKLIST,
    DEFAULT_TOP_CHECKLIST,
    SaveBlockSettingsInput,
    SaveChecklistTemplateInput,
    SaveFloorplanReviewInput,
    SavePlacementProposalInput,
)


def save_checklist_template(
    service: Any,
    project_id: UUID,
    body: SaveChecklistTemplateInput,
    actor: str,
) -> dict[str, Any]:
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
            fields.update(
                entity_id=prev["entity_id"],
                revision=prev["revision"] + 1,
                row_version=prev["row_version"] + 1,
                previous_id=prev["id"],
            )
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
    """Return sanitized reusable checklist & view settings from an authorized source FP version."""
    with service.db.connect() as conn:
        fp_row, proj = _authorize_fp_version(service, conn, fp_version_id, write=False)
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


def save_review(
    service: Any,
    fp_version_id: UUID,
    body: SaveFloorplanReviewInput,
    actor: str,
) -> dict[str, Any]:
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=True)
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
            fields.update(
                entity_id=prev["entity_id"],
                revision=prev["revision"] + 1,
                row_version=prev["row_version"] + 1,
                previous_id=prev["id"],
            )
        saved = service.db.insert_record(conn, "fp_review", payload, actor, **fields)
        return {"id": str(saved["id"]), "row_version": saved["row_version"], **saved["payload"]}


def save_proposal(
    service: Any,
    fp_version_id: UUID,
    body: SavePlacementProposalInput,
    actor: str,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=True)
        scene = _load_master_scene(conn, schema, fp_row)
        collisions = check_placement_collisions(scene, body.overrides)
        orig_by_name = {m.inst_name: m for m in scene.macros}
        changed_count = sum(
            1
            for ov in body.overrides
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
        return {
            "id": str(saved["id"]),
            "entity_id": str(saved["entity_id"]),
            "row_version": saved["row_version"],
            **saved["payload"],
        }


def save_block_settings(
    service: Any,
    project_id: UUID,
    body: SaveBlockSettingsInput,
    actor: str,
) -> dict[str, Any]:
    target_lvt: float | None = None
    if body.target_lvt_pct is not None:
        if not isfinite(body.target_lvt_pct):
            raise DomainError(
                "target_lvt_pct must be a finite percentage between 0.1 and 100.",
                code="invalid_target_lvt_pct",
                status_code=422,
            )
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
                conn,
                "fp_block_settings",
                payload,
                actor,
                state="active",
                project_id=project_id,
                block_id=body.block_id,
                dedupe_key=ckey,
            )
        return {
            "block_id": str(body.block_id),
            "target_lvt_pct": _normalize_target_lvt_pct((saved.get("payload") or {}).get("target_lvt_pct")),
        }
