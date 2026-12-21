"""Block-level safe deletion (Option B) and Kill Switch cascade deletion without DB DDL changes."""
from __future__ import annotations

from typing import Any
from uuid import UUID

from psycopg import sql
from psycopg.errors import InsufficientPrivilege

from common.area_power.atlas_bindings import BINDING_PREFIX, VERSION_META_PREFIX
from common.sanity_common import ReviewError
from common.sanity_db import lock_key
from oa.project_lifecycle import (
    REVIEW_RECORD_TYPES,
    _area_delete_available,
    _cas_chunk_delete_available,
    _cas_chunk_table,
    _cas_chunk_table_exists,
    _cleanup_vwp_scope_if_available,
    _collect_upload_referencing_records,
    _delete_ai_job_configs_for_reports,
    _delete_area_records_and_uploads,
    _design_artifact_delete_available,
    _design_artifact_table_exists,
    _expand_upload_dependencies,
    _invalidate_area_caches,
    _prune_approved_baselines,
    effective_project_info,
    force_delete_disabled_by_env,
    oa_delete_available,
    set_project_top_block,
)
from oa.sanity_workspace_core import WorkspaceCoreStore


def _try_uuid(value: Any) -> UUID | None:
    if isinstance(value, UUID):
        return value
    if not isinstance(value, str):
        return None
    try:
        return UUID(value)
    except ValueError:
        return None


def _block_version_binding_info(db, block_id: str, live_version_ids: list[str]) -> tuple[list[str], list[UUID]]:
    """Return `(all_native_version_ids, exclusive_bound_area_version_ids)` for `block_id`."""
    rows = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'block_id'=%s",
        (BINDING_PREFIX + "%", block_id),
    ).fetchall()
    native_ids = set(live_version_ids)
    area_vids: list[UUID] = []
    seen_area_vids: set[UUID] = set()
    for row in rows:
        p = row.get("payload") or {}
        vid = p.get("version_id")
        if isinstance(vid, str) and vid:
            native_ids.add(vid)
        avid = _try_uuid(p.get("area_version_id"))
        if avid is not None and avid not in seen_area_vids:
            seen_area_vids.add(avid)
            area_vids.append(avid)
    if area_vids:
        shared_rows = db.execute(
            "SELECT DISTINCT payload->>'area_version_id' AS avid FROM {oa} "
            "WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s "
            "AND payload->>'area_version_id'=ANY(%s) AND COALESCE(payload->>'block_id', '') <> %s",
            (BINDING_PREFIX + "%", [str(v) for v in area_vids], block_id),
        ).fetchall()
        shared = {str(r["avid"]) for r in shared_rows if r.get("avid")}
        area_vids = [v for v in area_vids if str(v) not in shared]
    return sorted(native_ids), area_vids


def _find_exclusive_block_area_versions(
    aconn,
    rec_tbl,
    csv_tbl,
    area_pid,
    area_bid,
    native_version_ids: list[str],
    exclusive_bound_area_vids: list[UUID],
) -> set[Any]:
    """Identify Area `record_type='version'` rows exclusively owned by `area_bid` and unreferenced elsewhere."""
    candidate_ids: set[Any] = set()
    if exclusive_bound_area_vids:
        rows = aconn.execute(
            sql.SQL("SELECT id FROM {} WHERE record_type='version' AND project_id=%s AND id=ANY(%s)").format(rec_tbl),
            (area_pid, exclusive_bound_area_vids),
        ).fetchall()
        candidate_ids.update(r["id"] for r in rows)
    if native_version_ids:
        rows = aconn.execute(
            sql.SQL(
                "SELECT id FROM {} WHERE record_type='version' AND project_id=%s "
                "AND payload->>'sanity_version_id'=ANY(%s)"
            ).format(rec_tbl),
            (area_pid, native_version_ids),
        ).fetchall()
        candidate_ids.update(r["id"] for r in rows)
    scoped_rows = aconn.execute(
        sql.SQL(
            "SELECT DISTINCT id FROM {} WHERE record_type='version' AND project_id=%s AND ("
            "id IN (SELECT DISTINCT version_id FROM {} WHERE block_id=%s AND version_id IS NOT NULL) "
            "OR id IN (SELECT DISTINCT version_id FROM {} WHERE block_id=%s AND version_id IS NOT NULL))"
        ).format(rec_tbl, csv_tbl, rec_tbl),
        (area_pid, area_bid, area_bid),
    ).fetchall()
    candidate_ids.update(r["id"] for r in scoped_rows)
    if not candidate_ids:
        return set()

    # Never delete a project-global Area version row still used by another block or another surviving version's lineage.
    cand_list = list(candidate_ids)
    used_other_block = aconn.execute(
        sql.SQL(
            "SELECT DISTINCT version_id FROM {} WHERE version_id=ANY(%s) AND block_id IS DISTINCT FROM %s "
            "UNION "
            "SELECT DISTINCT version_id FROM {} WHERE version_id=ANY(%s) AND id <> version_id "
            "AND block_id IS NOT NULL AND block_id IS DISTINCT FROM %s"
        ).format(csv_tbl, rec_tbl),
        (cand_list, area_bid, cand_list, area_bid),
    ).fetchall()
    candidate_ids.difference_update(r["version_id"] for r in used_other_block if r.get("version_id") is not None)
    if not candidate_ids:
        return set()

    # Exclude any version referenced as previous_version_id by a surviving version outside candidate_ids.
    while candidate_ids:
        cand_list = list(candidate_ids)
        cand_strs = [str(v) for v in cand_list]
        ext_lineage = aconn.execute(
            sql.SQL(
                "SELECT DISTINCT payload->>'previous_version_id' AS prev_id FROM {} "
                "WHERE record_type='version' AND project_id=%s AND NOT (id=ANY(%s)) "
                "AND payload->>'previous_version_id'=ANY(%s)"
            ).format(rec_tbl),
            (area_pid, cand_list, cand_strs),
        ).fetchall()
        keep_strs = {str(r["prev_id"]) for r in ext_lineage if r.get("prev_id")}
        if not keep_strs:
            break
        candidate_ids = {v for v in candidate_ids if str(v) not in keep_strs}
    return candidate_ids


def _find_area_block(area_db, aconn, block_id: str):
    row = aconn.execute(
        sql.SQL("SELECT id, project_id FROM {} WHERE record_type='block' AND payload->>'sanity_block_id'=%s LIMIT 1").format(
            area_db.table("di_area_power_tracking_record")
        ),
        (block_id,),
    ).fetchone()
    return (row["id"], row["project_id"]) if row else (None, None)


def _find_area_block_id(area_db, aconn, block_id: str):
    bid, _ = _find_area_block(area_db, aconn, block_id)
    return bid


def _block_artifact_where(area_bid, block_id: str, project_id: str | None) -> tuple[sql.SQL, tuple[Any, ...]]:
    if area_bid is not None and project_id:
        return (
            sql.SQL("area_block_id=%s OR block_id=%s OR (project_id=%s AND block_id=%s)"),
            (area_bid, str(area_bid), project_id, block_id),
        )
    if area_bid is not None:
        return (
            sql.SQL("area_block_id=%s OR block_id=ANY(%s)"),
            (area_bid, [block_id, str(area_bid)]),
        )
    if project_id:
        return sql.SQL("project_id=%s AND block_id=%s"), (project_id, block_id)
    return sql.SQL("block_id=%s"), (block_id,)


def _count_block_design_artifacts(area_db, aconn, block_id: str, area_bid, *, project_id: str | None = None) -> int:
    if not _design_artifact_table_exists(area_db, aconn):
        return 0
    art_tbl = sql.Identifier(area_db.settings.db_schema, "di_design_artifact")
    clause, params = _block_artifact_where(area_bid, block_id, project_id)
    row = aconn.execute(sql.SQL("SELECT count(*) AS n FROM {} WHERE {}").format(art_tbl, clause), params).fetchone()
    return int(row["n"]) if row else 0


def _delete_block_design_artifacts(area_db, aconn, block_id: str, area_bid, *, project_id: str | None = None) -> int:
    art_tbl = sql.Identifier(area_db.settings.db_schema, "di_design_artifact")
    clause, params = _block_artifact_where(area_bid, block_id, project_id)
    cur = aconn.execute(sql.SQL("DELETE FROM {} WHERE {}").format(art_tbl, clause), params)
    return int(cur.rowcount or 0)


def _block_cas_where(block_id: str, project_id: str | None) -> tuple[sql.SQL, tuple[Any, ...]]:
    if project_id:
        return sql.SQL("project_id=%s AND block_id=%s"), (project_id, block_id)
    return sql.SQL("block_id=%s"), (block_id,)


def _count_block_cas_chunks(area_db, aconn, block_id: str, *, project_id: str | None = None) -> int:
    if not _cas_chunk_table_exists(area_db, aconn):
        return 0
    cas_tbl = _cas_chunk_table(area_db)
    clause, params = _block_cas_where(block_id, project_id)
    row = aconn.execute(sql.SQL("SELECT count(*) AS n FROM {} WHERE {}").format(cas_tbl, clause), params).fetchone()
    return int(row["n"]) if row else 0


def _delete_block_cas_chunks(area_db, aconn, block_id: str, *, project_id: str | None = None) -> int:
    cas_tbl = _cas_chunk_table(area_db)
    clause, params = _block_cas_where(block_id, project_id)
    cur = aconn.execute(sql.SQL("DELETE FROM {} WHERE {}").format(cas_tbl, clause), params)
    return int(cur.rowcount or 0)


def _area_block_counts(
    block_id: str,
    *,
    project_id: str | None = None,
    native_version_ids: list[str] = (),
    exclusive_bound_area_vids: list[UUID] = (),
) -> dict[str, Any]:
    empty = {
        "linked": False, "area_block_id": None,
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
            area_bid, area_pid = _find_area_block(area_db, aconn, block_id)
            design_artifacts = _count_block_design_artifacts(area_db, aconn, block_id, area_bid, project_id=project_id)
            cas_chunks = _count_block_cas_chunks(area_db, aconn, block_id, project_id=project_id)
            art_can_del = _design_artifact_delete_available(area_db, aconn) if design_artifacts > 0 else True
            cas_can_del = _cas_chunk_delete_available(area_db, aconn) if cas_chunks > 0 else True
            if area_bid is None:
                return {
                    **empty,
                    "design_artifacts": design_artifacts,
                    "cas_chunks": cas_chunks,
                    "delete_available": art_can_del and cas_can_del,
                }
            csv_tbl = area_db.table("di_area_power_csv")
            rec_tbl = area_db.table("di_area_power_tracking_record")
            uploads = aconn.execute(sql.SQL("SELECT count(*) AS n FROM {} WHERE block_id=%s").format(csv_tbl), (area_bid,)).fetchone()["n"]
            excl_versions = _find_exclusive_block_area_versions(
                aconn, rec_tbl, csv_tbl, area_pid, area_bid,
                list(native_version_ids), list(exclusive_bound_area_vids),
            )
            tmp_clause = (
                "record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'block_id'=%s AND payload->>'project_id'=%s"
                if project_id is not None
                else "record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'block_id'=%s"
            )
            tmp_params = (area_bid, area_bid, block_id, project_id) if project_id is not None else (area_bid, area_bid, block_id)
            records = aconn.execute(
                sql.SQL("SELECT count(*) AS n FROM {} WHERE (block_id=%s AND id <> %s) OR (" + tmp_clause + ")").format(rec_tbl),
                tmp_params,
            ).fetchone()["n"] + len(excl_versions)
            ext_refs = aconn.execute(
                sql.SQL(
                    "SELECT count(*) AS n FROM {} WHERE block_id IS DISTINCT FROM %s "
                    "AND baseline_upload_id IN (SELECT id FROM {} WHERE block_id=%s)"
                ).format(rec_tbl, csv_tbl),
                (area_bid, area_bid),
            ).fetchone()["n"]
            can_del = _area_delete_available(area_db, aconn) and art_can_del and cas_can_del
            return {
                "linked": True,
                "area_block_id": str(area_bid),
                "uploads": int(uploads),
                "records": int(records),
                "design_artifacts": design_artifacts,
                "cas_chunks": cas_chunks,
                "external_refs": int(ext_refs),
                "delete_available": can_del,
            }
    except (ConfigurationError, DomainError):
        return empty


def _purge_area_block(
    block_id: str,
    *,
    project_id: str | None = None,
    actor_id: str = "oa_server",
    native_version_ids: list[str] = (),
    exclusive_bound_area_vids: list[UUID] = (),
) -> dict[str, int]:
    try:
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
    except Exception:
        return {"uploads": 0, "records": 0, "design_artifacts": 0}
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            aconn.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-area-bindings"),))
            area_bid, area_pid = _find_area_block(area_db, aconn, block_id)
            deleted_artifacts = 0
            if _design_artifact_table_exists(area_db, aconn):
                art_count = _count_block_design_artifacts(area_db, aconn, block_id, area_bid, project_id=project_id)
                if art_count > 0:
                    if not _design_artifact_delete_available(area_db, aconn):
                        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Design artifact table DELETE permission is unavailable")
                    deleted_artifacts = _delete_block_design_artifacts(area_db, aconn, block_id, area_bid, project_id=project_id)
            if _cas_chunk_table_exists(area_db, aconn):
                cas_count = _count_block_cas_chunks(area_db, aconn, block_id, project_id=project_id)
                if cas_count > 0:
                    if not _cas_chunk_delete_available(area_db, aconn):
                        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "CAS chunk table DELETE permission is unavailable")
                    _delete_block_cas_chunks(area_db, aconn, block_id, project_id=project_id)
            if area_bid is None:
                if deleted_artifacts > 0:
                    _invalidate_area_caches()
                return {"uploads": 0, "records": 0, "design_artifacts": deleted_artifacts}
            if not _area_delete_available(area_db, aconn):
                raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable")
            csv_tbl = area_db.table("di_area_power_csv")
            rec_tbl = area_db.table("di_area_power_tracking_record")

            initial_uploads = [
                r["id"]
                for r in aconn.execute(sql.SQL("SELECT id FROM {} WHERE block_id=%s").format(csv_tbl), (area_bid,)).fetchall()
            ]
            upload_ids = _expand_upload_dependencies(aconn, csv_tbl, rec_tbl, initial_uploads)
            upload_ref_ids, pinned_configs = _collect_upload_referencing_records(aconn, rec_tbl, upload_ids)
            excl_versions = _find_exclusive_block_area_versions(
                aconn, rec_tbl, csv_tbl, area_pid, area_bid,
                list(native_version_ids), list(exclusive_bound_area_vids),
            )
            tmp_clause = (
                "record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'block_id'=%s AND payload->>'project_id'=%s"
                if project_id is not None
                else "record_type IN ('fp_cas_chunk_tmp','fp_temp_artifact') AND payload->>'block_id'=%s"
            )
            tmp_params = (area_bid, area_bid, block_id, project_id) if project_id is not None else (area_bid, area_bid, block_id)
            target_ids = {
                r["id"]
                for r in aconn.execute(
                    sql.SQL("SELECT id FROM {} WHERE block_id=%s OR id=%s OR (" + tmp_clause + ")").format(rec_tbl),
                    tmp_params,
                ).fetchall()
            } | upload_ref_ids | excl_versions
            _prune_approved_baselines(area_db, aconn, pinned_configs, upload_ids, actor_id, exclude_ids=target_ids)
            deleted_uploads, deleted_records = _delete_area_records_and_uploads(aconn, rec_tbl, csv_tbl, target_ids, upload_ids)
            if area_pid is not None:
                proj_row = aconn.execute(
                    sql.SQL("SELECT * FROM {} WHERE id=%s AND record_type='project' LIMIT 1 FOR UPDATE").format(rec_tbl),
                    (area_pid,),
                ).fetchone()
                if proj_row is not None:
                    pp = dict(proj_row.get("payload") or {})
                    if pp.get("top_block_id") == block_id or pp.get("top_area_block_id") == str(area_bid):
                        pp["top_block_id"] = None
                        pp["top_area_block_id"] = None
                        area_db.update_record(
                            aconn,
                            proj_row["id"],
                            actor_id,
                            expected_row_version=proj_row["row_version"],
                            payload=pp,
                        )
            _invalidate_area_caches()
            return {"uploads": deleted_uploads, "records": deleted_records, "design_artifacts": deleted_artifacts}
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable") from exc
    except ConfigurationError:
        return {"uploads": 0, "records": 0, "design_artifacts": 0}
    except DomainError as exc:
        raise ReviewError("DATABASE_ERROR", "Area/Power block cleanup failed") from exc


def _resolve_block(db, project_id: str, block_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    ws = WorkspaceCoreStore(db)
    project_row = ws.get("WS_PROJECT", project_id)
    block_row = ws.get("WS_BLOCK", block_id)
    if block_row["workspace_project_ref"] != project_row["record_id"]:
        raise ReviewError("NOT_FOUND", "Block does not belong to the selected project")
    return project_row, block_row


def block_delete_preview(db, project_id: str, block_id: str, *, area_enabled: bool = False) -> dict[str, Any]:
    _, block_row = _resolve_block(db, project_id, block_id)
    bref = block_row["record_id"]
    block_name = (block_row["payload"] or {}).get("name") or block_id

    counts_rows = db.execute(
        "SELECT record_type, count(*) AS n FROM {oa} WHERE workspace_block_ref=%s GROUP BY record_type",
        (bref,),
    ).fetchall()
    by_type = {r["record_type"]: int(r["n"]) for r in counts_rows}
    report_refs = [
        r["record_id"]
        for r in db.execute(
            "SELECT record_id FROM {oa} WHERE record_type='WS_REPORT' AND workspace_block_ref=%s", (bref,)
        ).fetchall()
    ]
    reviews = 0
    if report_refs:
        reviews = int(db.execute(
            "SELECT count(*) AS n FROM {oa} WHERE record_type=ANY(%s) "
            "AND (workspace_review_report_ref=ANY(%s) OR workspace_pipeline_report_ref=ANY(%s))",
            (list(REVIEW_RECORD_TYPES), report_refs, report_refs),
        ).fetchone()["n"])

    versions = by_type.get("WS_VERSION", 0)
    reports = by_type.get("WS_REPORT", 0)
    submissions = by_type.get("WS_SUBMISSION", 0)
    live_vids = [
        r["workspace_key"]
        for r in db.execute(
            "SELECT workspace_key FROM {oa} WHERE record_type='WS_VERSION' AND workspace_block_ref=%s", (bref,)
        ).fetchall()
    ]
    all_native_vids, excl_bound_area_vids = _block_version_binding_info(db, block_id, live_vids)
    area = (
        _area_block_counts(
            block_id,
            project_id=project_id,
            native_version_ids=all_native_vids,
            exclusive_bound_area_vids=excl_bound_area_vids,
        )
        if area_enabled
        else {
            "linked": False, "area_block_id": None,
            "uploads": 0, "records": 0, "design_artifacts": 0, "cas_chunks": 0, "external_refs": 0, "delete_available": True,
        }
    )

    is_empty = (versions + reports + submissions + reviews + area["uploads"] + area["records"] + area["design_artifacts"] + area["cas_chunks"]) == 0
    oa_del = oa_delete_available(db)
    delete_available = oa_del and (area["delete_available"] if (area["linked"] or area["design_artifacts"] > 0 or area["cas_chunks"] > 0) else True)
    kill_switch_allowed = not force_delete_disabled_by_env()

    blockers: list[str] = []
    if not delete_available:
        blockers.append("DATA_DELETE_NOT_CONFIGURED")
    if not is_empty:
        blockers.append("BLOCK_HAS_DATA")
    if not kill_switch_allowed:
        blockers.append("FORCE_DELETE_DISABLED")

    return {
        "project_id": project_id,
        "block_id": block_id,
        "name": block_name,
        "counts": {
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


def delete_block(
    db,
    actor,
    project_id: str,
    block_id: str,
    *,
    force: bool = False,
    confirm_name: str = "",
    reason: str = "",
    access_store=None,
    area_enabled: bool = False,
) -> dict[str, Any]:
    reason = reason.strip() if isinstance(reason, str) else ""
    confirm_name = confirm_name.strip() if isinstance(confirm_name, str) else ""
    if len(reason) > 1000:
        raise ReviewError("INVALID_REQUEST", "Reason is too long")

    db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-catalog"),))
    preview = block_delete_preview(db, project_id, block_id, area_enabled=area_enabled)
    if confirm_name != preview["name"]:
        raise ReviewError("CONFIRMATION_MISMATCH", "입력한 블록 이름이 일치하지 않습니다.")
    if not preview["delete_available"]:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "DB 계정에 DELETE 권한이 없어 블록을 완전 삭제할 수 없습니다.")
    if not force and not preview["is_empty"]:
        raise ReviewError(
            "BLOCK_HAS_DATA",
            "하위 데이터가 있는 블록은 일반 삭제할 수 없습니다. 강제 삭제(Kill Switch)를 활성화해 주세요.",
        )
    if force:
        if not preview["kill_switch_allowed"]:
            raise ReviewError("FORCE_DELETE_DISABLED", "서버 설정(ATLAS_DISABLE_FORCE_PROJECT_DELETE)으로 강제 삭제가 비활성화되어 있습니다.")
        if not reason:
            raise ReviewError("INVALID_REQUEST", "강제 삭제 사유를 입력해 주세요.")

    actor_id = actor.user_id if hasattr(actor, "user_id") else str(actor)
    project_row, block_row = _resolve_block(db, project_id, block_id)
    was_top_block = effective_project_info(db, project_row).get("top_block_id") == block_id
    bref = block_row["record_id"]

    version_rows = db.execute("SELECT record_id, workspace_key FROM {oa} WHERE record_type='WS_VERSION' AND workspace_block_ref=%s", (bref,)).fetchall()
    report_rows = db.execute(
        "SELECT record_id, workspace_key, payload-'records'-'raw_report' AS payload FROM {oa} WHERE record_type='WS_REPORT' AND workspace_block_ref=%s",
        (bref,),
    ).fetchall()
    submission_rows = db.execute(
        "SELECT workspace_key FROM {oa} WHERE record_type='WS_SUBMISSION' AND workspace_block_ref=%s", (bref,),
    ).fetchall()
    version_refs = [r["record_id"] for r in version_rows]
    version_ids = [r["workspace_key"] for r in version_rows]
    all_native_vids, excl_bound_area_vids = _block_version_binding_info(db, block_id, version_ids)
    report_refs = [r["record_id"] for r in report_rows]
    report_ids = [r["workspace_key"] for r in report_rows]
    report_payloads = [r["payload"] or {} for r in report_rows]
    submission_ids = [r["workspace_key"] for r in submission_rows]

    # Append BLOCK_DELETE event before deleting WS_BLOCK so _validate_registry() passes cleanly.
    if access_store is not None:
        access_store.record_block_deleted(actor, project_id, block_id, force=force, reason=reason)

    try:
        if report_ids:
            _delete_ai_job_configs_for_reports(db, report_ids)
            db.execute(
                "DELETE FROM {oa} WHERE record_type=ANY(%s) "
                "AND (workspace_review_report_ref=ANY(%s) OR workspace_pipeline_report_ref=ANY(%s))",
                (list(REVIEW_RECORD_TYPES), report_refs, report_refs),
            )
        db.execute(
            "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s AND payload->>'block_id'=%s",
            (BINDING_PREFIX + "%", block_id),
        )
        if all_native_vids:
            db.execute(
                "DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=ANY(%s)",
                ([VERSION_META_PREFIX + vid for vid in all_native_vids],),
            )
        db.execute(
            "DELETE FROM {oa} WHERE record_id=%s OR workspace_block_ref=%s OR workspace_version_ref=ANY(%s)",
            (bref, bref, version_refs),
        )
        if was_top_block:
            set_project_top_block(db, actor_id, project_id, top_block_id=None, area_enabled=False)
        _cleanup_vwp_scope_if_available(
            db,
            submission_ids=submission_ids,
            report_payloads=report_payloads,
            block_ids=[block_id],
        )
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "DB 계정에 DELETE 권한이 없어 블록을 완전 삭제할 수 없습니다.") from exc

    # Run Area/Power & Design Artifact purge AFTER OA deletes succeed so any Area failure rolls back OA cleanly.
    area_deleted = (
        _purge_area_block(
            block_id,
            project_id=project_id,
            actor_id=actor_id,
            native_version_ids=all_native_vids,
            exclusive_bound_area_vids=excl_bound_area_vids,
        )
        if area_enabled
        else {"uploads": 0, "records": 0, "design_artifacts": 0}
    )

    return {
        "status": "DELETED",
        "project_id": project_id,
        "block_id": block_id,
        "name": preview["name"],
        "force": force,
        "deleted_counts": {
            **preview["counts"],
            "area_uploads": area_deleted["uploads"],
            "area_records": area_deleted["records"],
            "design_artifacts": area_deleted["design_artifacts"],
        },
    }
