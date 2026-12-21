"""Project edit, hide/unhide, and safe/force (Kill Switch) deletion without DB DDL changes."""
from __future__ import annotations

from datetime import datetime, timezone
import os
from typing import Any
from uuid import uuid4

from psycopg import sql
from psycopg.errors import InsufficientPrivilege

from common.area_power.atlas_bindings import BINDING_PREFIX, VERSION_META_PREFIX
from common.sanity_common import ReviewError
from common.sanity_db import lock_key, uuid_value
from oa.sanity_workspace_core import WorkspaceCoreStore, record_id

PMETA_PREFIX = "atlas.pmeta."
PHIDE_PREFIX = "atlas.phide."
PSTAT_PREFIXES = ("atlas.project-status.", "atlas.pstat.")
_UNSET = object()
REVIEW_RECORD_TYPES = (
    "WS_REVIEW", "WS_REVIEW_EVENT", "WS_REVIEW_PROPOSAL",
    "WS_CLUSTER", "WS_CLUSTER_EVENT",
    "WS_GROUP_REVIEW", "WS_GROUP_REVIEW_EVENT", "WS_GROUP_REVIEW_PROPOSAL",
)


def force_delete_disabled_by_env() -> bool:
    raw = os.environ.get("ATLAS_DISABLE_FORCE_PROJECT_DELETE", "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def oa_delete_available(db) -> bool:
    row = db.execute(
        "SELECT has_table_privilege(current_user, quote_ident(%s)||'.sanity_oa_data', 'DELETE') AS allowed",
        (db.schema,),
    ).fetchone()
    return bool(row and row["allowed"])


def _area_delete_available(area_db, aconn) -> bool:
    row = aconn.execute(
        "SELECT has_table_privilege(current_user, quote_ident(%s)||'.di_area_power_tracking_record', 'DELETE') "
        "AND has_table_privilege(current_user, quote_ident(%s)||'.di_area_power_csv', 'DELETE') AS allowed",
        (area_db.settings.db_schema, area_db.settings.db_schema),
    ).fetchone()
    return bool(row and row["allowed"])


def _design_artifact_table_exists(area_db, aconn) -> bool:
    row = aconn.execute(
        "SELECT to_regclass(quote_ident(%s)||'.di_design_artifact') IS NOT NULL AS present",
        (area_db.settings.db_schema,),
    ).fetchone()
    return bool(row and row["present"])


def _design_artifact_delete_available(area_db, aconn) -> bool:
    row = aconn.execute(
        "SELECT has_table_privilege(current_user, quote_ident(%s)||'.di_design_artifact', 'DELETE') AS allowed",
        (area_db.settings.db_schema,),
    ).fetchone()
    return bool(row and row["allowed"])


def _cas_chunk_table_exists(area_db, aconn) -> bool:
    row = aconn.execute(
        "SELECT to_regclass(quote_ident(%s)||'.di_design_cas_chunk') IS NOT NULL AS present",
        (area_db.settings.db_schema,),
    ).fetchone()
    return bool(row and row["present"])


def _cas_chunk_delete_available(area_db, aconn) -> bool:
    row = aconn.execute(
        "SELECT has_table_privilege(current_user, quote_ident(%s)||'.di_design_cas_chunk', 'DELETE') AS allowed",
        (area_db.settings.db_schema,),
    ).fetchone()
    return bool(row and row["allowed"])


def _cas_chunk_table(area_db):
    return sql.Identifier(area_db.settings.db_schema, "di_design_cas_chunk")


def _invalidate_area_caches() -> None:
    try:
        from common.area_power.analysis import observations as obs_mod
        with obs_mod._VIEW_LOCK:
            obs_mod._VIEW_CACHE.clear()
    except Exception:
        pass
    try:
        from oa.circuit import service as circuit_mod
        with circuit_mod._CACHE_LOCK:
            circuit_mod._CIRCUIT_CACHE.clear()
    except Exception:
        pass


def _expand_upload_dependencies(aconn, csv_tbl, rec_tbl, initial_upload_ids: list[Any]) -> list[Any]:
    """Expand upload IDs to include dependent power layers and snapshot siblings."""
    seen: list[Any] = []
    seen_set: set[Any] = set()
    frontier: list[Any] = []
    for uid in initial_upload_ids:
        if uid is not None and uid not in seen_set:
            seen_set.add(uid)
            seen.append(uid)
            frontier.append(uid)
    while frontier:
        f_strs = [str(x) for x in frontier]
        new_ids: list[Any] = []
        dep_rows = aconn.execute(
            sql.SQL("SELECT id FROM {} WHERE input_contract->>'base_upload_id'=ANY(%s)").format(csv_tbl),
            (f_strs,),
        ).fetchall()
        for r in dep_rows:
            if r["id"] not in seen_set:
                seen_set.add(r["id"])
                seen.append(r["id"])
                new_ids.append(r["id"])
        snap_rows = aconn.execute(
            sql.SQL(
                "SELECT DISTINCT c.snapshot_id FROM {} c "
                "JOIN {} s ON s.record_type='snapshot' AND s.upload_id=c.id "
                "WHERE c.id=ANY(%s) AND c.snapshot_id IS NOT NULL"
            ).format(csv_tbl, rec_tbl),
            (frontier,),
        ).fetchall()
        snap_ids = [r["snapshot_id"] for r in snap_rows if r.get("snapshot_id") is not None]
        if snap_ids:
            sib_rows = aconn.execute(
                sql.SQL("SELECT id FROM {} WHERE snapshot_id=ANY(%s)").format(csv_tbl),
                (snap_ids,),
            ).fetchall()
            for r in sib_rows:
                if r["id"] not in seen_set:
                    seen_set.add(r["id"])
                    seen.append(r["id"])
                    new_ids.append(r["id"])
        frontier = new_ids
    return seen


def _collect_upload_referencing_records(
    aconn, rec_tbl, upload_ids: list[Any]
) -> tuple[set[Any], list[dict[str, Any]]]:
    """Collect tracking records referencing `upload_ids` and pinned `tracking_block_config` rows."""
    if not upload_ids:
        return set(), []
    upload_strs = [str(x) for x in upload_ids]
    direct_rows = aconn.execute(
        sql.SQL(
            "SELECT id FROM {} WHERE upload_id=ANY(%s) OR baseline_upload_id=ANY(%s) "
            "OR (record_type='comparison' AND ("
            "payload->'request'->>'current_upload_id'=ANY(%s) "
            "OR payload->'request'->>'baseline_upload_id'=ANY(%s) "
            "OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(payload->'request'->'power_pairs', '[]'::jsonb)) elem "
            "WHERE elem->>'current_upload_id'=ANY(%s) OR elem->>'baseline_upload_id'=ANY(%s)))) "
            "OR (record_type='tracking_slot' AND ("
            "payload->>'upload_id'=ANY(%s) "
            "OR payload->>'latest_upload_id'=ANY(%s) "
            "OR payload->>'baseline_upload_id'=ANY(%s)))"
        ).format(rec_tbl),
        (
            upload_ids, upload_ids,
            upload_strs, upload_strs,
            upload_strs, upload_strs,
            upload_strs, upload_strs, upload_strs,
        ),
    ).fetchall()
    pinned_configs = aconn.execute(
        sql.SQL(
            "SELECT id, entity_id, payload FROM ("
            "SELECT DISTINCT ON (record_type, entity_id) id, entity_id, payload FROM {} "
            "WHERE record_type='tracking_block_config' ORDER BY record_type, entity_id, revision DESC"
            ") latest_cfg "
            "WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(payload->'approved_baselines', '[]'::jsonb)) elem "
            "WHERE elem->>'upload_id'=ANY(%s))"
        ).format(rec_tbl),
        (upload_strs,),
    ).fetchall()
    return {r["id"] for r in direct_rows}, pinned_configs


def _prune_approved_baselines(
    area_db,
    aconn,
    pinned_configs: list[dict[str, Any]],
    removed_upload_ids: list[Any],
    actor_id: str,
    *,
    exclude_ids: set[Any] | frozenset[Any] = frozenset(),
) -> None:
    if not pinned_configs or not removed_upload_ids:
        return
    removed_strs = {str(x) for x in removed_upload_ids}
    for cfg in pinned_configs:
        if cfg["id"] in exclude_ids:
            continue
        payload = dict(cfg["payload"] or {})
        baselines = [
            item for item in (payload.get("approved_baselines") or [])
            if str(item.get("upload_id")) not in removed_strs
        ]
        payload["approved_baselines"] = baselines
        area_db.update_record(aconn, cfg["id"], actor_id, payload=payload)


def _delete_ai_job_configs_for_reports(db, report_ids: list[str]) -> None:
    """Remove all AI job WS_CONFIG records (including batch/live/resume/unknown) and evidence choices for reports."""
    if not report_ids:
        return
    job_rows = db.execute(
        "SELECT DISTINCT payload->'data'->'command'->>'request_id' AS id FROM {oa} "
        "WHERE record_type='WS_CONFIG' AND payload->>'namespace' IN ('oa-ai-v1','oa-ai-submission-v1') "
        "AND payload->'data'->'command'->>'report_id'=ANY(%s)",
        (report_ids,),
    ).fetchall()
    db.execute(
        "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND payload->>'namespace'=%s "
        "AND payload->>'report_id'=ANY(%s)",
        ("ai-evidence-choice-v1", report_ids),
    )
    job_ids = sorted({str(r["id"]) for r in job_rows if r.get("id")})
    for jid in job_ids:
        db.execute(
            "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND ("
            "(workspace_key LIKE %s AND payload->>'namespace'=%s) OR "
            "(workspace_key LIKE %s AND payload->>'namespace'=%s) OR "
            "(workspace_key LIKE %s AND payload->>'namespace'=%s) OR "
            "(workspace_key LIKE %s AND payload->>'namespace'=%s) OR "
            "(workspace_key LIKE %s AND payload->>'namespace'=%s AND payload->>'job_id'=%s) OR "
            "(workspace_key LIKE %s AND payload->>'namespace'=%s AND payload->>'job_id'=%s))",
            (
                "ai1.job." + jid + ".%", "oa-ai-v1",
                "ai2." + jid + ".%", "oa-ai-batch-v1",
                "ai.live." + jid + ".%", "ai-live-v1",
                "ai.intent." + jid + ".%", "oa-ai-submission-v1",
                "ai.resume.%", "oa-ai-resume-v1", jid,
                "ai.unknown.%", "oa-ai-unknown-recovery-v1", jid,
            ),
        )


def _cleanup_vwp_scope_if_available(
    db,
    *,
    submission_ids: list[str],
    report_payloads: list[dict[str, Any]],
    block_ids: list[str] = (),
    project_ids: list[str] = (),
) -> None:
    """Clean matching VWP private/queue rows when the current DB login has single-account DELETE privileges."""
    from oa.sanity_workspace_removal import available as vwp_delete_available
    if not vwp_delete_available(db):
        return
    sids: set[str] = {str(s) for s in submission_ids if s}
    if block_ids:
        rows = db.execute(
            "SELECT entity_key FROM {vwp} WHERE record_type='SUBMISSION' "
            "AND payload->'plan'->'collection'->>'block_key'=ANY(%s)",
            (list(block_ids),),
        ).fetchall()
        sids.update(str(r["entity_key"]) for r in rows if r.get("entity_key"))
        raw_rows = db.execute(
            "SELECT payload#>>'{{request,submission,submission_id}}' AS sid FROM {vwp} "
            "WHERE record_type='RAW_SUBMISSION' AND btrim(payload#>>'{{request,submission,plan,collection,block_key}}')=ANY(%s)",
            (list(block_ids),),
        ).fetchall()
        sids.update(str(r["sid"]) for r in raw_rows if r.get("sid"))
    if project_ids:
        rows = db.execute(
            "SELECT entity_key FROM {vwp} WHERE record_type='SUBMISSION' "
            "AND payload->'plan'->'collection'->>'project_key'=ANY(%s)",
            (list(project_ids),),
        ).fetchall()
        sids.update(str(r["entity_key"]) for r in rows if r.get("entity_key"))
        raw_rows = db.execute(
            "SELECT payload#>>'{{request,submission,submission_id}}' AS sid FROM {vwp} "
            "WHERE record_type='RAW_SUBMISSION' AND btrim(payload#>>'{{request,submission,plan,collection,project_key}}')=ANY(%s)",
            (list(project_ids),),
        ).fetchall()
        sids.update(str(r["sid"]) for r in raw_rows if r.get("sid"))

    analyses = {r["analysis_id"] for r in report_payloads if r.get("analysis_id")}
    executions = {r["execution_id"] for r in report_payloads if r.get("execution_id")}
    chunks: set[str] = set()
    sid_list = sorted(sids)
    if sid_list:
        raw_files = db.execute(
            "SELECT record_id, payload FROM {vwp} WHERE record_type='RAW_FILE' AND payload->>'submission_id'=ANY(%s)",
            (sid_list,),
        ).fetchall()
        for rf in raw_files:
            chunks.update((rf.get("payload") or {}).get("chunks") or ())
        if raw_files:
            db.execute("DELETE FROM {vwp} WHERE record_id=ANY(%s)", ([r["record_id"] for r in raw_files],))
        db.execute(
            "DELETE FROM {vwp} WHERE (record_type='RAW_SUBMISSION' AND entity_key=ANY(%s)) "
            "OR (record_type='SUBMISSION' AND entity_key=ANY(%s)) "
            "OR (record_type='SOURCE_OUTBOX' AND payload->>'submission_id'=ANY(%s))",
            (["raws." + s for s in sid_list], sid_list, sid_list),
        )
        db.execute(
            "DELETE FROM {oa_to_vwp} WHERE message_type='SOURCE_RECEIPT' AND payload->>'submission_id'=ANY(%s)",
            (sid_list,),
        )
    if executions:
        run_rows = db.execute(
            "SELECT record_id FROM {vwp} WHERE record_type='RUN' AND payload->'run'->>'run_id'=ANY(%s)",
            (list(executions),),
        ).fetchall()
        analyses.update(str(r["record_id"]) for r in run_rows)
    if analyses or executions:
        analysis_uuids = [uuid_value(v) for v in analyses]
        db.execute(
            "DELETE FROM {vwp} WHERE analysis_id=ANY(%s) OR (record_type='SOURCE_RUN' AND entity_key=ANY(%s))",
            (analysis_uuids, list(executions)),
        )
    if chunks:
        db.execute(
            "DELETE FROM {vwp} c WHERE c.record_type='RAW_CHUNK' AND c.entity_key=ANY(%s) "
            "AND NOT EXISTS(SELECT 1 FROM {vwp} f WHERE f.record_type='RAW_FILE' "
            "AND f.payload->'chunks' ? (c.payload->>'sha256'))",
            (["rawc." + sha for sha in chunks],),
        )
    if sid_list:
        from common.sanity_shared_sources import SharedSourcePackets
        has_shared = SharedSourcePackets(db).enabled
        sql_q = (
            "DELETE FROM {vwp_to_oa} q WHERE q.correlation_id=ANY(%s) "
            "AND q.message_type IN ('SOURCE_MANIFEST','SOURCE_PART','SOURCE_COMMIT')"
        )
        if has_shared:
            sql_q += (
                " AND NOT EXISTS(SELECT 1 FROM {oa} o WHERE o.source_packet_ref=q.message_id)"
                " AND NOT EXISTS(SELECT 1 FROM {vwp} v WHERE v.source_packet_ref=q.message_id)"
            )
        db.execute(sql_q, (sid_list,))


def project_meta_overrides(db) -> dict[str, dict[str, Any]]:
    rows = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s "
        "ORDER BY COALESCE((payload->>'revision')::bigint, 0) ASC, created_at ASC, record_id ASC",
        (PMETA_PREFIX + "%",),
    ).fetchall()
    result: dict[str, dict[str, Any]] = {}
    for row in rows:
        p = row["payload"] or {}
        pid = p.get("project_id")
        if pid:
            result[pid] = p
    return result


def _project_meta_and_hidden_overrides(db) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    rows = db.execute(
        "SELECT workspace_key, payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key IS NOT NULL "
        "AND (workspace_key LIKE %s OR workspace_key LIKE %s) "
        "ORDER BY COALESCE((payload->>'revision')::bigint, 0) ASC, created_at ASC, record_id ASC",
        (PMETA_PREFIX + "%", PHIDE_PREFIX + "%"),
    ).fetchall()
    meta_map: dict[str, dict[str, Any]] = {}
    hide_map: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row.get("workspace_key") or ""
        p = row["payload"] or {}
        pid = p.get("project_id")
        if not pid:
            continue
        if key.startswith(PMETA_PREFIX):
            meta_map[pid] = p
        elif key.startswith(PHIDE_PREFIX) and isinstance(p.get("hidden"), bool):
            hide_map[pid] = p
    return meta_map, hide_map


def effective_project_info(db, project_row: dict[str, Any]) -> dict[str, Any]:
    pid = project_row["workspace_key"]
    base = project_row["payload"] or {}
    meta_map, hide_map = _project_meta_and_hidden_overrides(db)
    meta = meta_map.get(pid)
    hide = hide_map.get(pid)
    ws = WorkspaceCoreStore(db)
    process = meta.get("process") if meta and "process" in meta else ws.initial_process(pid)
    return {
        "id": pid,
        "name": meta["name"] if meta and meta.get("name") else base.get("name", pid),
        "description": meta["description"] if meta and "description" in meta else base.get("description", ""),
        "process": process,
        "top_block_id": meta.get("top_block_id") if meta else None,
        "hidden": bool(hide["hidden"]) if hide else False,
        "hidden_reason": (hide or {}).get("reason") or "",
    }


def apply_project_overlay(
    db,
    projects: list[dict[str, Any]],
    *,
    include_hidden: bool = False,
    preloaded_overlay: tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]] | None = None,
) -> list[dict[str, Any]]:
    meta_map, hide_map = preloaded_overlay if preloaded_overlay is not None else _project_meta_and_hidden_overrides(db)
    out: list[dict[str, Any]] = []
    for item in projects:
        pid = item["id"]
        meta = meta_map.get(pid)
        hide = hide_map.get(pid)
        is_hidden = bool(hide["hidden"]) if hide else False
        if is_hidden and not include_hidden:
            continue
        merged = dict(item)
        if meta:
            if meta.get("name"):
                merged["name"] = meta["name"]
            if "description" in meta:
                merged["description"] = meta["description"]
            if "process" in meta:
                merged["process"] = meta["process"]
            merged["top_block_id"] = meta.get("top_block_id")
        else:
            merged["top_block_id"] = None
        merged["hidden"] = is_hidden
        if is_hidden and hide and hide.get("reason"):
            merged["hidden_reason"] = hide["reason"]
        out.append(merged)
    return out


def _sync_area_project_metadata(
    project_id: str,
    name: str,
    process: str | None,
    actor_id: str,
    *,
    top_block_id: Any = _UNSET,
) -> bool:
    try:
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
    except Exception:
        return False
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            rec_tbl = area_db.table("di_area_power_tracking_record")
            row = aconn.execute(
                sql.SQL("SELECT * FROM {} WHERE record_type='project' AND payload->>'sanity_project_id'=%s LIMIT 1 FOR UPDATE").format(
                    rec_tbl
                ),
                (project_id,),
            ).fetchone()
            if row is None:
                return False
            payload = {**(row["payload"] or {}), "name": name}
            if process is not None:
                payload["process"] = process
            elif "process" in payload:
                payload["process"] = None
            if top_block_id is not _UNSET:
                payload["top_block_id"] = top_block_id
                if top_block_id:
                    blk_row = aconn.execute(
                        sql.SQL(
                            "SELECT id FROM {} WHERE record_type='block' AND project_id=%s "
                            "AND payload->>'sanity_block_id'=%s LIMIT 1"
                        ).format(rec_tbl),
                        (row["id"], top_block_id),
                    ).fetchone()
                    payload["top_area_block_id"] = str(blk_row["id"]) if blk_row else None
                else:
                    payload["top_area_block_id"] = None
            area_db.update_record(aconn, row["id"], actor_id, expected_row_version=row["row_version"], payload=payload)
            return True
    except (ConfigurationError, DomainError):
        return False


def _resolve_validated_top_block(
    ws: WorkspaceCoreStore,
    project_row: dict[str, Any],
    project_id: str,
    raw_top_block_id: Any,
) -> tuple[str | None, str | None]:
    if raw_top_block_id is None:
        return None, None
    if not isinstance(raw_top_block_id, str):
        raise ReviewError("INVALID_REQUEST", "Invalid TOP block identifier")
    cleaned = raw_top_block_id.strip()
    if not cleaned:
        return None, None
    blk = ws.get("WS_BLOCK", cleaned)
    if (
        (blk.get("payload") or {}).get("project_id") != project_id
        or blk.get("workspace_project_ref") != project_row["record_id"]
    ):
        raise ReviewError("RESOURCE_NOT_FOUND", "TOP block does not belong to the selected project")
    return cleaned, (blk.get("payload") or {}).get("name")


def update_project(
    db,
    actor_id: str,
    project_id: str,
    *,
    name: str,
    description: str = "",
    process: str | None = None,
    top_block_id: Any = _UNSET,
    area_enabled: bool = False,
) -> dict[str, Any]:
    name = name.strip() if isinstance(name, str) else ""
    description = description.strip() if isinstance(description, str) else ""
    if not name or len(name) > 100 or any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        raise ReviewError("INVALID_REQUEST", "Invalid project name")
    if len(description) > 1000 or any(ord(ch) < 32 or ord(ch) == 127 for ch in description):
        raise ReviewError("INVALID_REQUEST", "Invalid project description")

    ws = WorkspaceCoreStore(db)
    db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))
    row = ws.get("WS_PROJECT", project_id)
    if process is not None:
        ws.require_process(process)

    meta_map = project_meta_overrides(db)
    for other in ws.rows("WS_PROJECT"):
        other_id = other["workspace_key"]
        if other_id == project_id:
            continue
        other_meta = meta_map.get(other_id)
        other_name = (other_meta or {}).get("name") or (other["payload"] or {}).get("name")
        if other_name == name:
            raise ReviewError("REQUEST_CONFLICT", "Another project already uses this name")

    prev_meta = meta_map.get(project_id) or {}
    if top_block_id is _UNSET:
        resolved_top_block_id = prev_meta.get("top_block_id")
    else:
        resolved_top_block_id, _ = _resolve_validated_top_block(ws, row, project_id, top_block_id)

    existing_revs = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'project_id'=%s",
        (PMETA_PREFIX + "%", project_id),
    ).fetchall()
    next_rev = max((int((r["payload"] or {}).get("revision") or 0) for r in existing_revs), default=0) + 1
    ws.put("WS_CONFIG", PMETA_PREFIX + uuid4().hex, {
        "project_id": project_id,
        "name": name,
        "description": description,
        "process": process,
        "top_block_id": resolved_top_block_id,
        "revision": next_rev,
        "updated_by": actor_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })
    area_synced = (
        _sync_area_project_metadata(project_id, name, process, actor_id, top_block_id=resolved_top_block_id)
        if area_enabled
        else False
    )
    return {
        "status": "UPDATED",
        "project_id": project_id,
        "name": name,
        "description": description,
        "process": process,
        "top_block_id": resolved_top_block_id,
        "revision": next_rev,
        "area_synced": area_synced,
    }


def set_project_top_block(
    db,
    actor_id: str,
    project_id: str,
    *,
    top_block_id: str | None,
    area_enabled: bool = False,
) -> dict[str, Any]:
    ws = WorkspaceCoreStore(db)
    db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))
    project_row = ws.get("WS_PROJECT", project_id)
    resolved_top_block_id, top_block_name = _resolve_validated_top_block(ws, project_row, project_id, top_block_id)
    info = effective_project_info(db, project_row)

    existing_revs = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'project_id'=%s",
        (PMETA_PREFIX + "%", project_id),
    ).fetchall()
    next_rev = max((int((r["payload"] or {}).get("revision") or 0) for r in existing_revs), default=0) + 1
    ws.put("WS_CONFIG", PMETA_PREFIX + uuid4().hex, {
        "project_id": project_id,
        "name": info["name"],
        "description": info["description"],
        "process": info["process"],
        "top_block_id": resolved_top_block_id,
        "revision": next_rev,
        "updated_by": actor_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })
    area_synced = (
        _sync_area_project_metadata(
            project_id, info["name"], info["process"], actor_id, top_block_id=resolved_top_block_id,
        )
        if area_enabled
        else False
    )
    return {
        "status": "UPDATED",
        "project_id": project_id,
        "top_block_id": resolved_top_block_id,
        "top_block_name": top_block_name,
        "revision": next_rev,
        "area_synced": area_synced,
    }


def set_project_hidden(
    db,
    actor_id: str,
    project_id: str,
    *,
    hidden: bool,
    reason: str = "",
) -> dict[str, Any]:
    reason = reason.strip() if isinstance(reason, str) else ""
    if len(reason) > 500:
        raise ReviewError("INVALID_REQUEST", "Reason is too long")
    ws = WorkspaceCoreStore(db)
    db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))
    ws.get("WS_PROJECT", project_id)
    existing_revs = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'project_id'=%s",
        (PHIDE_PREFIX + "%", project_id),
    ).fetchall()
    next_rev = max((int((r["payload"] or {}).get("revision") or 0) for r in existing_revs), default=0) + 1
    ws.put("WS_CONFIG", PHIDE_PREFIX + uuid4().hex, {
        "project_id": project_id,
        "hidden": bool(hidden),
        "reason": reason,
        "revision": next_rev,
        "updated_by": actor_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })
    return {
        "status": "HIDDEN" if hidden else "RESTORED",
        "project_id": project_id,
        "hidden": bool(hidden),
        "reason": reason,
        "revision": next_rev,
    }


def _find_area_project_id(area_db, aconn, project_id: str):
    row = aconn.execute(
        sql.SQL("SELECT id FROM {} WHERE record_type='project' AND payload->>'sanity_project_id'=%s LIMIT 1").format(
            area_db.table("di_area_power_tracking_record")
        ),
        (project_id,),
    ).fetchone()
    return row["id"] if row else None


def _design_artifact_table(area_db):
    return sql.Identifier(area_db.settings.db_schema, "di_design_artifact")


def _count_project_design_artifacts(area_db, aconn, project_id: str, area_pid) -> int:
    if not _design_artifact_table_exists(area_db, aconn):
        return 0
    art_tbl = _design_artifact_table(area_db)
    if area_pid is not None:
        row = aconn.execute(
            sql.SQL("SELECT count(*) AS n FROM {} WHERE project_id=ANY(%s) OR area_project_id=%s").format(art_tbl),
            ([project_id, str(area_pid)], area_pid),
        ).fetchone()
    else:
        row = aconn.execute(
            sql.SQL("SELECT count(*) AS n FROM {} WHERE project_id=%s").format(art_tbl),
            (project_id,),
        ).fetchone()
    return int(row["n"]) if row else 0


def _count_project_cas_chunks(area_db, aconn, project_id: str, area_pid) -> int:
    if not _cas_chunk_table_exists(area_db, aconn):
        return 0
    cas_tbl = _cas_chunk_table(area_db)
    if area_pid is not None:
        row = aconn.execute(
            sql.SQL("SELECT count(*) AS n FROM {} WHERE project_id=ANY(%s) OR area_project_id=%s").format(cas_tbl),
            ([project_id, str(area_pid)], area_pid),
        ).fetchone()
    else:
        row = aconn.execute(
            sql.SQL("SELECT count(*) AS n FROM {} WHERE project_id=%s").format(cas_tbl),
            (project_id,),
        ).fetchone()
    return int(row["n"]) if row else 0


def _delete_project_cas_chunks(area_db, aconn, project_id: str, area_pid) -> int:
    cas_tbl = _cas_chunk_table(area_db)
    if area_pid is not None:
        cur = aconn.execute(
            sql.SQL("DELETE FROM {} WHERE project_id=ANY(%s) OR area_project_id=%s").format(cas_tbl),
            ([project_id, str(area_pid)], area_pid),
        )
    else:
        cur = aconn.execute(
            sql.SQL("DELETE FROM {} WHERE project_id=%s").format(cas_tbl),
            (project_id,),
        )
    return int(cur.rowcount or 0)


def _area_counts(project_id: str) -> dict[str, Any]:
    empty = {
        "linked": False, "area_project_id": None,
        "uploads": 0, "records": 0, "design_artifacts": 0, "cas_chunks": 0, "external_refs": 0,
        "delete_available": True,
    }
    try:
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
    except Exception:
        return empty
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            area_pid = _find_area_project_id(area_db, aconn, project_id)
            design_artifacts = _count_project_design_artifacts(area_db, aconn, project_id, area_pid)
            cas_chunks = _count_project_cas_chunks(area_db, aconn, project_id, area_pid)
            art_can_del = _design_artifact_delete_available(area_db, aconn) if design_artifacts > 0 else True
            cas_can_del = _cas_chunk_delete_available(area_db, aconn) if cas_chunks > 0 else True
            if area_pid is None:
                return {
                    **empty,
                    "design_artifacts": design_artifacts,
                    "cas_chunks": cas_chunks,
                    "delete_available": art_can_del and cas_can_del,
                }
            csv_tbl = area_db.table("di_area_power_csv")
            rec_tbl = area_db.table("di_area_power_tracking_record")
            uploads = aconn.execute(sql.SQL("SELECT count(*) AS n FROM {} WHERE project_id=%s").format(csv_tbl), (area_pid,)).fetchone()["n"]
            records = aconn.execute(
                sql.SQL("SELECT count(*) AS n FROM {} WHERE (project_id=%s AND id <> %s) OR (record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'project_id'=%s)").format(rec_tbl),
                (area_pid, area_pid, project_id),
            ).fetchone()["n"]
            ext_upload_refs = aconn.execute(
                sql.SQL(
                    "SELECT count(*) AS n FROM {} WHERE project_id IS DISTINCT FROM %s "
                    "AND (baseline_upload_id IN (SELECT id FROM {} WHERE project_id=%s) "
                    "OR payload->>'baseline_project_id'=%s)"
                ).format(rec_tbl, csv_tbl),
                (area_pid, area_pid, str(area_pid)),
            ).fetchone()["n"]
            can_del = _area_delete_available(area_db, aconn) and art_can_del and cas_can_del
            return {
                "linked": True,
                "area_project_id": str(area_pid),
                "uploads": int(uploads),
                "records": int(records),
                "design_artifacts": design_artifacts,
                "cas_chunks": cas_chunks,
                "external_refs": int(ext_upload_refs),
                "delete_available": can_del,
            }
    except (ConfigurationError, DomainError):
        return empty


def project_delete_preview(db, project_id: str, *, area_enabled: bool = False) -> dict[str, Any]:
    ws = WorkspaceCoreStore(db)
    project_row = ws.get("WS_PROJECT", project_id)
    info = effective_project_info(db, project_row)
    pref = project_row["record_id"]

    counts_rows = db.execute(
        "SELECT record_type, count(*) AS n FROM {oa} WHERE workspace_project_ref=%s GROUP BY record_type",
        (pref,),
    ).fetchall()
    by_type = {r["record_type"]: int(r["n"]) for r in counts_rows}
    report_refs = [
        r["record_id"]
        for r in db.execute(
            "SELECT record_id FROM {oa} WHERE record_type='WS_REPORT' AND workspace_project_ref=%s", (pref,)
        ).fetchall()
    ]
    reviews = 0
    if report_refs:
        reviews = int(db.execute(
            "SELECT count(*) AS n FROM {oa} WHERE record_type=ANY(%s) "
            "AND (workspace_review_report_ref=ANY(%s) OR workspace_pipeline_report_ref=ANY(%s))",
            (list(REVIEW_RECORD_TYPES), report_refs, report_refs),
        ).fetchone()["n"])

    blocks = by_type.get("WS_BLOCK", 0)
    versions = by_type.get("WS_VERSION", 0)
    reports = by_type.get("WS_REPORT", 0)
    submissions = by_type.get("WS_SUBMISSION", 0)
    area = _area_counts(project_id) if area_enabled else {
        "linked": False, "area_project_id": None,
        "uploads": 0, "records": 0, "design_artifacts": 0, "cas_chunks": 0, "external_refs": 0, "delete_available": True,
    }

    is_empty = (blocks + versions + reports + submissions + reviews + area["uploads"] + area["records"] + area["design_artifacts"] + area["cas_chunks"]) == 0
    oa_del = oa_delete_available(db)
    delete_available = oa_del and (area["delete_available"] if (area["linked"] or area["design_artifacts"] > 0 or area["cas_chunks"] > 0) else True)
    kill_switch_allowed = not force_delete_disabled_by_env()

    blockers: list[str] = []
    if not delete_available:
        blockers.append("DATA_DELETE_NOT_CONFIGURED")
    if not is_empty:
        blockers.append("PROJECT_HAS_DATA")
    if not kill_switch_allowed:
        blockers.append("FORCE_DELETE_DISABLED")

    return {
        "project_id": project_id,
        "name": info["name"],
        "hidden": info["hidden"],
        "counts": {
            "blocks": blocks,
            "versions": versions,
            "reports": reports,
            "submissions": submissions,
            "reviews": reviews,
            "area_uploads": area["uploads"],
            "area_records": area["records"],
            "design_artifacts": area["design_artifacts"],
            "external_area_refs": area["external_refs"],
        },
        "is_empty": is_empty,
        "delete_available": delete_available,
        "kill_switch_allowed": kill_switch_allowed,
        "can_delete_empty": is_empty and delete_available,
        "can_force_delete": delete_available and kill_switch_allowed,
        "blockers": blockers,
    }


def _delete_area_records_and_uploads(aconn, rec_tbl, csv_tbl, target_ids: set[Any], upload_ids: list[Any]) -> tuple[int, int]:
    """Expand `target_ids` across self-referencing FKs and delete leaves first, then delete `upload_ids`."""
    frontier = list(target_ids)
    while frontier:
        children = aconn.execute(
            sql.SQL("SELECT id FROM {} WHERE parent_id=ANY(%s) OR previous_id=ANY(%s)").format(rec_tbl),
            (frontier, frontier),
        ).fetchall()
        new_ids = [r["id"] for r in children if r["id"] not in target_ids]
        target_ids.update(new_ids)
        frontier = new_ids

    deleted_records = 0
    remaining = set(target_ids)
    # Delete leaves first so non-deferrable self-referencing FKs never fail.
    while remaining:
        rem_list = list(remaining)
        leaf_rows = aconn.execute(
            sql.SQL(
                "SELECT id FROM {} WHERE id=ANY(%s) "
                "AND id NOT IN (SELECT parent_id FROM {} WHERE parent_id IS NOT NULL AND id=ANY(%s)) "
                "AND id NOT IN (SELECT previous_id FROM {} WHERE previous_id IS NOT NULL AND id=ANY(%s))"
            ).format(rec_tbl, rec_tbl, rec_tbl),
            (rem_list, rem_list, rem_list),
        ).fetchall()
        leaves = [r["id"] for r in leaf_rows] or rem_list
        aconn.execute(sql.SQL("DELETE FROM {} WHERE id=ANY(%s)").format(rec_tbl), (leaves,))
        deleted_records += len(leaves)
        remaining.difference_update(leaves)

    deleted_uploads = 0
    if upload_ids:
        aconn.execute(sql.SQL("DELETE FROM {} WHERE id=ANY(%s)").format(csv_tbl), (upload_ids,))
        deleted_uploads = len(upload_ids)
    return deleted_uploads, deleted_records


def _purge_area_project(project_id: str, actor_id: str) -> dict[str, int]:
    try:
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
    except Exception:
        return {"uploads": 0, "records": 0, "design_artifacts": 0}
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            aconn.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-area-bindings"),))
            area_pid = _find_area_project_id(area_db, aconn, project_id)
            deleted_artifacts = 0
            if _design_artifact_table_exists(area_db, aconn):
                art_count = _count_project_design_artifacts(area_db, aconn, project_id, area_pid)
                if art_count > 0:
                    if not _design_artifact_delete_available(area_db, aconn):
                        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Design artifact table DELETE permission is unavailable")
                    art_tbl = _design_artifact_table(area_db)
                    if area_pid is not None:
                        cur = aconn.execute(
                            sql.SQL("DELETE FROM {} WHERE project_id=ANY(%s) OR area_project_id=%s").format(art_tbl),
                            ([project_id, str(area_pid)], area_pid),
                        )
                    else:
                        cur = aconn.execute(
                            sql.SQL("DELETE FROM {} WHERE project_id=%s").format(art_tbl),
                            (project_id,),
                        )
                    deleted_artifacts = int(cur.rowcount or 0)
            if _cas_chunk_table_exists(area_db, aconn):
                cas_count = _count_project_cas_chunks(area_db, aconn, project_id, area_pid)
                if cas_count > 0:
                    if not _cas_chunk_delete_available(area_db, aconn):
                        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "CAS chunk table DELETE permission is unavailable")
                    _delete_project_cas_chunks(area_db, aconn, project_id, area_pid)
            if area_pid is None:
                if deleted_artifacts > 0:
                    _invalidate_area_caches()
                return {"uploads": 0, "records": 0, "design_artifacts": deleted_artifacts}
            if not _area_delete_available(area_db, aconn):
                raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable")
            csv_tbl = area_db.table("di_area_power_csv")
            rec_tbl = area_db.table("di_area_power_tracking_record")

            # Clear baseline_project_id references on other projects cleanly.
            other_projs = aconn.execute(
                sql.SQL("SELECT id, row_version, payload FROM {} WHERE record_type='project' AND id <> %s AND payload->>'baseline_project_id'=%s FOR UPDATE").format(rec_tbl),
                (area_pid, str(area_pid)),
            ).fetchall()
            for proj in other_projs:
                new_payload = {**(proj["payload"] or {}), "baseline_project_id": None}
                area_db.update_record(aconn, proj["id"], actor_id, expected_row_version=proj["row_version"], payload=new_payload)

            initial_uploads = [
                r["id"]
                for r in aconn.execute(sql.SQL("SELECT id FROM {} WHERE project_id=%s").format(csv_tbl), (area_pid,)).fetchall()
            ]
            upload_ids = _expand_upload_dependencies(aconn, csv_tbl, rec_tbl, initial_uploads)
            upload_ref_ids, pinned_configs = _collect_upload_referencing_records(aconn, rec_tbl, upload_ids)
            target_ids = {
                r["id"]
                for r in aconn.execute(
                    sql.SQL(
                        "SELECT id FROM {} WHERE project_id=%s OR id=%s "
                        "OR (record_type='change' AND payload->>'baseline_project_id'=%s) "
                        "OR (record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'project_id'=%s)"
                    ).format(rec_tbl),
                    (area_pid, area_pid, str(area_pid), project_id),
                ).fetchall()
            } | upload_ref_ids
            _prune_approved_baselines(area_db, aconn, pinned_configs, upload_ids, actor_id, exclude_ids=target_ids)
            deleted_uploads, deleted_records = _delete_area_records_and_uploads(aconn, rec_tbl, csv_tbl, target_ids, upload_ids)
            _invalidate_area_caches()
            return {"uploads": deleted_uploads, "records": deleted_records, "design_artifacts": deleted_artifacts}
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable") from exc
    except ConfigurationError:
        return {"uploads": 0, "records": 0, "design_artifacts": 0}
    except DomainError as exc:
        raise ReviewError("DATABASE_ERROR", "Area/Power project cleanup failed") from exc


def delete_project(
    db,
    actor,
    project_id: str,
    *,
    force: bool = False,
    confirm_name: str = "",
    reason: str = "",
    access_store=None,
    area_enabled: bool = False,
) -> dict[str, Any]:
    actor_id = actor.user_id if hasattr(actor, "user_id") else str(actor)
    reason = reason.strip() if isinstance(reason, str) else ""
    confirm_name = confirm_name.strip() if isinstance(confirm_name, str) else ""
    if len(reason) > 1000:
        raise ReviewError("INVALID_REQUEST", "Reason is too long")

    db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))
    preview = project_delete_preview(db, project_id, area_enabled=area_enabled)
    if confirm_name != preview["name"]:
        raise ReviewError("CONFIRMATION_MISMATCH", "입력한 프로젝트 이름이 일치하지 않습니다.")
    if not preview["delete_available"]:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "DB 계정에 DELETE 권한이 없어 완전 삭제할 수 없습니다. 숨김 기능을 사용해 주세요.")
    if not force and not preview["is_empty"]:
        raise ReviewError(
            "PROJECT_HAS_DATA",
            "하위 데이터가 있는 프로젝트는 일반 삭제할 수 없습니다. 숨김 처리하거나 강제 삭제(Kill Switch)를 활성화해 주세요.",
        )
    if force:
        if not preview["kill_switch_allowed"]:
            raise ReviewError("FORCE_DELETE_DISABLED", "서버 설정(ATLAS_DISABLE_FORCE_PROJECT_DELETE)으로 강제 삭제가 비활성화되어 있습니다.")
        if not reason:
            raise ReviewError("INVALID_REQUEST", "강제 삭제 사유를 입력해 주세요.")

    ws = WorkspaceCoreStore(db)
    project_row = ws.get("WS_PROJECT", project_id)
    pref = project_row["record_id"]

    block_rows = db.execute("SELECT record_id, workspace_key FROM {oa} WHERE record_type='WS_BLOCK' AND workspace_project_ref=%s", (pref,)).fetchall()
    version_rows = db.execute("SELECT record_id, workspace_key FROM {oa} WHERE record_type='WS_VERSION' AND workspace_project_ref=%s", (pref,)).fetchall()
    report_rows = db.execute(
        "SELECT record_id, workspace_key, payload-'records'-'raw_report' AS payload FROM {oa} WHERE record_type='WS_REPORT' AND workspace_project_ref=%s",
        (pref,),
    ).fetchall()
    submission_rows = db.execute(
        "SELECT workspace_key FROM {oa} WHERE record_type='WS_SUBMISSION' AND workspace_project_ref=%s", (pref,),
    ).fetchall()
    binding_rows = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'project_id'=%s",
        (BINDING_PREFIX + "%", project_id),
    ).fetchall()
    block_refs = [r["record_id"] for r in block_rows]
    block_ids = [r["workspace_key"] for r in block_rows]
    version_refs = [r["record_id"] for r in version_rows]
    all_version_ids = sorted({
        *(r["workspace_key"] for r in version_rows),
        *((r["payload"] or {}).get("version_id") for r in binding_rows if (r["payload"] or {}).get("version_id")),
    })
    report_refs = [r["record_id"] for r in report_rows]
    report_ids = [r["workspace_key"] for r in report_rows]
    report_payloads = [r["payload"] or {} for r in report_rows]
    submission_ids = [r["workspace_key"] for r in submission_rows]

    # Append PROJECT_DELETE event while WS_PROJECT is still present so _validate_registry() passes,
    # then physically delete WS_PROJECT and children in the same transaction.
    if access_store is not None:
        access_store.record_project_deleted(actor, project_id, force=force, reason=reason)

    try:
        if report_ids:
            _delete_ai_job_configs_for_reports(db, report_ids)
            db.execute(
                "DELETE FROM {oa} WHERE record_type=ANY(%s) "
                "AND (workspace_review_report_ref=ANY(%s) OR workspace_pipeline_report_ref=ANY(%s))",
                (list(REVIEW_RECORD_TYPES), report_refs, report_refs),
            )
        # Clean project-scoped WS_CONFIG records (never touch access.event.* audit log).
        db.execute(
            "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND ("
            "workspace_key=%s "
            "OR (workspace_key LIKE %s AND payload->>'project_id'=%s) "
            "OR (workspace_key LIKE %s AND payload->>'project_id'=%s) "
            "OR (workspace_key LIKE %s AND payload->>'project_id'=%s) "
            "OR (workspace_key LIKE %s AND payload->>'project_id'=%s) "
            "OR (workspace_key LIKE %s AND payload->>'project_id'=%s))",
            (
                "atlas.project-process." + str(pref),
                PMETA_PREFIX + "%", project_id,
                PHIDE_PREFIX + "%", project_id,
                PSTAT_PREFIXES[0] + "%", project_id,
                PSTAT_PREFIXES[1] + "%", project_id,
                BINDING_PREFIX + "%", project_id,
            ),
        )
        if all_version_ids:
            db.execute(
                "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=ANY(%s)",
                ([VERSION_META_PREFIX + vid for vid in all_version_ids],),
            )
        # Delete child rows + WS_PROJECT in a single statement so self-referencing FKs resolve atomically.
        db.execute(
            "DELETE FROM {oa} WHERE record_id=%s OR workspace_project_ref=%s "
            "OR workspace_block_ref=ANY(%s) OR workspace_version_ref=ANY(%s)",
            (pref, pref, block_refs, version_refs),
        )
        _cleanup_vwp_scope_if_available(
            db,
            submission_ids=submission_ids,
            report_payloads=report_payloads,
            block_ids=block_ids,
            project_ids=[project_id],
        )
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "DB 계정에 DELETE 권한이 없어 완전 삭제할 수 없습니다.") from exc

    # Run Area/Power & Design Artifact purge AFTER OA deletes succeed so any Area failure rolls back OA cleanly.
    area_deleted = _purge_area_project(project_id, actor_id) if area_enabled else {"uploads": 0, "records": 0, "design_artifacts": 0}

    return {
        "status": "DELETED",
        "project_id": project_id,
        "name": preview["name"],
        "force": force,
        "deleted_counts": {
            **preview["counts"],
            "area_uploads": area_deleted["uploads"],
            "area_records": area_deleted["records"],
            "design_artifacts": area_deleted["design_artifacts"],
        },
    }
