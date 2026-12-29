"""Floorplan Confluence configuration, storage XHTML/HTML package builder & publisher (Layer 2)."""
from __future__ import annotations

import base64
from datetime import datetime
import re
from typing import Any
from uuid import UUID

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest
from common.area_power.tracking import is_project_top_block
from common.design_steps import is_internal_pack_view_name
from common.floorplan import (
    ConfluenceAttachment,
    ConfluenceCreateRequest,
    DatapathFlow,
    FloorplanScene,
    MacroOverride,
    ReviewPin,
    build_confluence_storage_xhtml,
    build_standalone_review_html,
    parse_confluence_parent_config,
    reject_raw_def_or_lef,
    render_scene_png,
    render_scene_svg,
)
from common.floorplan.temp_artifact_fallback import is_temp_fallback_enabled
from oa.common_artifacts import fetch_artifact_resolved_bytes
from oa.integration.corporate_confluence import create_confluence_publisher
from ._service_common import (
    _authorize_fp_version,
    _decompress_gzip_bounded,
    _load_checklist_template,
    _load_master_scene,
    _row_stage_key,
    _select_sibling_fp_rows,
)
from .ppa_metrics import _extract_upload_metrics
from .review_service import save_review
from .schemas import ConfluencePublishOptionsInput, KST, SaveConfluenceConfigInput


def save_confluence_config(
    service: Any,
    project_id: UUID,
    body: SaveConfluenceConfigInput,
    actor: str,
) -> dict[str, Any]:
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
                conn,
                "fp_confluence_config",
                payload,
                actor,
                state="active",
                project_id=project_id,
                block_id=body.block_id,
                dedupe_key=ckey,
            )
        return saved["payload"]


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

    conf_rows = service.db.records(conn, "fp_confluence_config", project_id=fp_row["project_id"], latest=True, limit=50)
    blk_conf = next(
        (
            r["payload"]
            for r in conf_rows
            if str(r.get("block_id")) == str(fp_row["block_id"]) and r["payload"].get("parent_page_id")
        ),
        None,
    )
    proj_conf = next(
        (r["payload"] for r in conf_rows if r.get("block_id") is None and r["payload"].get("parent_page_id")),
        None,
    )
    effective_conf = blk_conf or proj_conf or {"space_key": "", "parent_page_id": "", "raw_url": ""}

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
    if p.get("master_artifact_id") and (table_ready or is_temp_fallback_enabled()):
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
            inline_svgs.append((
                f"기본 Floorplan 배치 ({p['fp_ver']})",
                render_scene_svg(scene, mode="overview", review_pins=pins_models).decode("utf-8"),
            ))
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
            inline_svgs.append((
                "Data-path 흐름 검토",
                render_scene_svg(scene, mode="overview", datapaths=dp_models).decode("utf-8"),
            ))
        if prop_overrides and prop_summary:
            png = render_scene_png(
                scene, mode="bist" if scene.bist_summary else "overview", placement_overrides=prop_overrides
            )
            fn = _unique_fname("fp_04_designer_proposal.png")
            attachments.append(ConfluenceAttachment(fn, "image/png", png, "Designer Proposal"))
            attachment_specs.append((fn, f"Designer 제안 배치안: {prop_summary.get('title')}"))
            inline_svgs.append((
                f"Designer 제안 배치안: {prop_summary.get('title')}",
                render_scene_svg(scene, mode="overview", placement_overrides=prop_overrides).decode("utf-8"),
            ))

    if opts.extra_artifact_ids and (table_ready or is_temp_fallback_enabled()):
        for idx, aid in enumerate(opts.extra_artifact_ids, start=1):
            att_bytes, arow = fetch_artifact_resolved_bytes(
                conn,
                schema,
                aid,
                table_exists=table_ready,
                artifact_kind=None,
            )
            if att_bytes is not None and arow and not is_internal_pack_view_name(str(arow.get("view_name") or "")):
                mime = arow["mime_type"]
                ext = (
                    ".svg"
                    if mime == "image/svg+xml"
                    else (".png" if mime == "image/png" else (".webp" if mime == "image/webp" else ".jpg"))
                )
                fname = _unique_fname(f"fp_extra_{idx:02d}{ext}", ext)
                cap = arow.get("title") or arow.get("view_name") or fname
                if mime == "image/svg+xml" and att_bytes.startswith(b"\x1f\x8b"):
                    att_bytes = _decompress_gzip_bounded(att_bytes)
                attachments.append(ConfluenceAttachment(fname, mime, att_bytes, cap))
                attachment_specs.append((fname, f"보조 뷰: {cap}"))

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
            fallback_ups = service.db.uploads(
                conn, project_id=fp_row["project_id"], block_id=fp_row["block_id"], state="ready", limit=1
            )
            upload_row = fallback_ups[0] if fallback_ups else None
        metrics_full = _extract_upload_metrics(service, conn, upload_row)
        root_metrics = metrics_full["root"] if metrics_full else None
        metrics_instances = metrics_full["instances"] if metrics_full else None

    scene_macros_by_inst = {m.inst_name: m for m in (loaded_scene.macros if loaded_scene else [])}
    scene_macros_by_short: dict[str, Any] = {}
    for m in loaded_scene.macros if loaded_scene else []:
        short = m.inst_name.rsplit("/", 1)[-1]
        scene_macros_by_short.setdefault(short, m)
    ahb_sram_rows: list[dict[str, Any]] = []
    for entry in rev_payload.get("ahb_sram_list") or []:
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

    ub_summary_by_id = {
        str(s.get("id") or ""): s for s in (opts.user_bounds_summary or []) if isinstance(s, dict) and s.get("id")
    }
    ub_summary_by_name = {
        str(s.get("name") or ""): s
        for s in (opts.user_bounds_summary or [])
        if isinstance(s, dict) and s.get("name")
    }
    user_bound_rows: list[dict[str, Any]] = []
    for ub in rev_payload.get("user_bounds") or []:
        if not isinstance(ub, dict):
            continue
        bname = str(ub.get("name") or "").strip()
        if not bname:
            continue
        pts = list(ub.get("points") or [])
        all_pts = list(pts)
        for ep in ub.get("extra_polygons") or []:
            if isinstance(ep, list):
                all_pts.extend(ep)
        bbox: list[float] | None = None
        if all_pts:
            xs = [float(pt[0]) for pt in all_pts if isinstance(pt, (list, tuple)) and len(pt) >= 2]
            ys = [float(pt[1]) for pt in all_pts if isinstance(pt, (list, tuple)) and len(pt) >= 2]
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
            for rv in service.all_records(
                conn, "fp_review", project_id=fp_row["project_id"], block_id=fp_row["block_id"], latest=True
            ):
                if rv.get("parent_id"):
                    rev_by_fp[str(rv["parent_id"])] = str(
                        (rv.get("payload") or {}).get("overall_verdict") or "PENDING"
                    )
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


def preview_confluence_publish(
    service: Any,
    fp_version_id: UUID,
    opts: ConfluencePublishOptionsInput,
    reviewer: str,
) -> dict[str, Any]:
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)
        pkg = _build_confluence_package(service, conn, fp_row, opts, reviewer)
        return {
            "title": pkg["title"],
            "publish_rev": pkg["publish_rev"],
            "space_key": pkg["space_key"],
            "parent_page_id": pkg["parent_page_id"],
            "attachment_count": len(pkg["attachments"]),
            "total_attachment_bytes": pkg["total_attachment_bytes"],
            "attachments": [
                {"filename": a.filename, "byte_length": len(a.content_bytes), "comment": a.comment}
                for a in pkg["attachments"]
            ],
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
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=True)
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
