"""Floorplan workspace overview and single-version detail aggregation service (Layer 2)."""
from __future__ import annotations

from typing import Any
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.design_steps import (
    design_stages_match,
    design_step_order,
    is_internal_pack_view_name,
    is_vector_master_view_name,
    normalize_eco_stage,
    strip_step_view_prefix,
)
from common.floorplan.temp_artifact_fallback import (
    has_temp_artifacts_for_scope,
    is_temp_fallback_enabled,
    should_write_temp_fallback,
    temp_get_artifact,
    temp_list_version_artifacts,
)
from ._service_common import (
    _INTERNAL_PACK_VIEW_REGEX,
    _authorize_visible_batch,
    _normalize_scene_legacy_kinds,
    _normalize_target_lvt_pct,
    _row_area_vid,
    _row_stage_key,
    _select_sibling_fp_rows,
)
from .connectivity_service import _resolve_unified_netlist_pack_summary, _schedule_connectivity_prewarm
from .ppa_metrics import _extract_upload_metrics
from .schemas import DEFAULT_SUBBLOCK_CHECKLIST, DEFAULT_TOP_CHECKLIST


def get_block_overview(service: Any) -> dict[str, Any]:
    """Floorplan versions of every block the caller can read, newest upload first."""
    with service.db.connect() as conn:
        rows = conn.execute(
            sql.SQL(
                "SELECT * FROM {} WHERE record_type = 'fp_version' AND state IS DISTINCT FROM 'archived' "
                "ORDER BY coalesce(updated_at, created_at) DESC, id DESC"
            ).format(service.db.table("di_area_power_tracking_record"))
        ).fetchall()
        blocks: dict[tuple[str, str], dict[str, Any]] = {}
        for row in _authorize_visible_batch(service, conn, rows):
            p = row["payload"]
            key = (str(row["project_id"]), str(row["block_id"]))
            block = blocks.setdefault(key, {"project_id": key[0], "block_id": key[1], "versions": []})
            # Field names follow the workspace versions so the browser picks the default the same way.
            block["versions"].append({
                "id": str(row["id"]),
                "fp_ver": p.get("fp_ver") or "",
                "step": _row_stage_key(p),
                "design_stage": p.get("design_stage") or _row_stage_key(p),
                "area_version_id": p.get("area_version_id")
                or p.get("linked_area_version_id")
                or (str(row["version_id"]) if row.get("version_id") else None),
                "native_version_id": p.get("native_version_id"),
                "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
                "revision": p.get("revision") or p.get("linked_revision"),
                "layout": p.get("layout") or p.get("linked_layout"),
                "eco_num": p.get("eco_num") or p.get("linked_eco_num"),
                "uploaded_at": row["created_at"].isoformat() if row.get("created_at") else None,
            })
    return {"blocks": list(blocks.values())}


def get_workspace_overview(
    service: Any,
    project_id: UUID,
    block_id: UUID | None = None,
    pat_status: dict | None = None,
) -> dict[str, Any]:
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
            str(r["block_id"]): r["payload"] for r in proj_conf_rows if r.get("block_id") is not None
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
        block_uploads = service.db.uploads(
            conn, project_id=project_id, **({"block_id": block_id} if block_id else {}), state="ready", limit=100
        )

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
                "area_version_id": p.get("area_version_id")
                or p.get("linked_area_version_id")
                or (str(row["version_id"]) if row.get("version_id") else None),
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
            "storage_mode": "di_design_artifact"
            if table_ready
            else ("temp_tracking_fallback" if is_temp_fallback_enabled() else "unavailable"),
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
                    "design_stage": ((u.get("input_contract") or {}).get("metadata") or {}).get("design_stage")
                    if isinstance(u.get("input_contract"), dict)
                    else None,
                    "step": normalize_eco_stage(
                        (
                            ((u.get("input_contract") or {}).get("metadata") or {}).get("eco_num")
                            or ((u.get("input_contract") or {}).get("metadata") or {}).get("design_stage")
                        )
                        if isinstance(u.get("input_contract"), dict)
                        else None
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
        need_temp_scan = not (table_ready and not should_write_temp_fallback(True)) or has_temp_artifacts_for_scope(
            conn,
            schema,
            area_project_id=fp_row["project_id"],
            area_block_id=fp_row["block_id"],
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
                "open_action_pins": sum(
                    1
                    for pin in (cmp_rev.get("review_pins") or [])
                    if pin.get("severity") == "ACTION" and not pin.get("resolved")
                ),
            }
            if cp.get("master_artifact_id"):
                cmp_aid = UUID(str(cp["master_artifact_id"]))
                crow = (
                    conn.execute(sql.SQL("SELECT metadata FROM {} WHERE id=%s").format(tbl), (cmp_aid,)).fetchone()
                    if table_ready
                    else None
                )
                if crow:
                    compare_scene = crow["metadata"]
                else:
                    t_cmp = temp_get_artifact(conn, schema, cmp_aid, include_bytes=False)
                    if t_cmp:
                        compare_scene = t_cmp["metadata"]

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
            (
                fp_row["project_id"],
                fp_row["block_id"],
                fp_version_id,
                fp_row["project_id"],
                fp_row["block_id"],
                fp_version_id,
            ),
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
                (
                    r
                    for r in block_fp_rows
                    if r.get("state") != "archived" and (r.get("payload") or {}).get("fp_ver") == prev_ver_label
                ),
                None,
            )
        else:
            prev_area_vid = p.get("previous_area_version_id")
            if prev_area_vid:
                prev_vid_rows = [
                    r
                    for r in block_fp_rows
                    if r.get("state") != "archived" and _row_area_vid(r) == str(prev_area_vid)
                ]
                if len(prev_vid_rows) == 1:
                    prev_row = prev_vid_rows[0]
                elif len(prev_vid_rows) > 1:
                    prev_row = next(
                        (r for r in prev_vid_rows if cur_stage and _row_stage_key(r.get("payload") or {}) == cur_stage),
                        prev_vid_rows[-1],
                    )
            if prev_row is None and cur_stage and sib_rows:
                cur_ord = design_step_order(cur_stage)
                earlier = [
                    r
                    for r in sib_rows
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
                    "open_action_pins": sum(
                        1 for pin in spins if pin.get("severity") == "ACTION" and not pin.get("resolved")
                    ),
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
                    u_meta = (
                        (u.get("input_contract") or {}).get("metadata")
                        if isinstance(u.get("input_contract"), dict)
                        else None
                    )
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
            fallback_ups = service.db.uploads(
                conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1
            )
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

        pub_rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
        publishes = [
            {"id": str(r["id"]), "created_at": r.get("created_at"), "created_by": r.get("created_by"), **r["payload"]}
            for r in pub_rows
        ]

        connectivity_pack = _resolve_unified_netlist_pack_summary(conn, schema, fp_row)
        if connectivity_pack is not None:
            _schedule_connectivity_prewarm(service, schema, fp_row)

        return {
            "fp_version": {
                "id": str(fp_row["id"]),
                "project_id": str(fp_row["project_id"]),
                "block_id": str(fp_row["block_id"]),
                **p,
            },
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
            "review": review
            or {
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
