"""Owner-authorized physical report/version removal on an existing shared login.

All four tables change in one transaction. Shared bytes stay until their last
reference is removed; only small replay fences remain for removed identities.
No privileges, schema, or filesystem contents are changed by this service.
"""
import copy
from types import SimpleNamespace
from uuid import UUID

from common.area_power.atlas_bindings import BINDING_PREFIX, VERSION_META_PREFIX
from common.sanity_common import ReviewError, digest
from common.sanity_db import json_value, lock_key, uuid_value, stable_uuid
from common.sanity_submission import check, message_id, source_unit, source_version, source_execution
from common.sanity_removal import mark, marker, PRIVATE_REMOVED
from oa.sanity_workspace import record_id

REQUEST_PREFIX = 'ws.removal.request.'
KINDS = ('WS_REVIEW','WS_REVIEW_EVENT','WS_REVIEW_PROPOSAL','WS_CLUSTER','WS_CLUSTER_EVENT',
         'WS_GROUP_REVIEW','WS_GROUP_REVIEW_EVENT','WS_GROUP_REVIEW_PROPOSAL')


def _try_uuid(value):
    if isinstance(value, UUID):
        return value
    if not isinstance(value, str):
        return None
    try:
        return UUID(value)
    except ValueError:
        return None


def _version_binding_info(db, version_id):
    key = BINDING_PREFIX + version_id
    row = db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s",
        (key,),
    ).fetchone()
    payload = (row["payload"] or {}) if row else {}
    area_vid = _try_uuid(payload.get("area_version_id"))
    area_bid = _try_uuid(payload.get("area_block_id"))
    area_pid = _try_uuid(payload.get("area_project_id"))
    shared = False
    if area_vid is not None:
        other = db.execute(
            "SELECT 1 FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s "
            "AND workspace_key <> %s AND payload->>'area_version_id'=%s LIMIT 1",
            (BINDING_PREFIX + "%", key, str(area_vid)),
        ).fetchone()
        shared = other is not None
    return {
        "area_version_id": area_vid,
        "area_block_id": area_bid,
        "area_project_id": area_pid,
        "shared_area_version": shared,
    }


def _resolve_area_version_ids(sql, aconn, rec_tbl, version_id, binding_info, area_pid):
    candidates = []
    seen = set()
    hint = binding_info.get("area_version_id")
    if hint is not None:
        row = aconn.execute(
            sql.SQL("SELECT id FROM {} WHERE record_type='version' AND id=%s").format(rec_tbl),
            (hint,),
        ).fetchone()
        if row and row["id"] not in seen:
            seen.add(row["id"])
            candidates.append(row["id"])
    if area_pid is not None:
        rows = aconn.execute(
            sql.SQL(
                "SELECT id FROM {} WHERE record_type='version' AND project_id=%s "
                "AND payload->>'sanity_version_id'=%s"
            ).format(rec_tbl),
            (area_pid, version_id),
        ).fetchall()
    else:
        rows = aconn.execute(
            sql.SQL(
                "SELECT id FROM {} WHERE record_type='version' AND payload->>'sanity_version_id'=%s"
            ).format(rec_tbl),
            (version_id,),
        ).fetchall()
    for r in rows:
        if r["id"] not in seen:
            seen.add(r["id"])
            candidates.append(r["id"])
    return candidates


def _version_artifact_where(sql, project_id, block_id, version_id, area_vids, area_bid, upload_ids, shared):
    clauses = [sql.SQL("(project_id=%s AND block_id=%s AND version_id=%s)")]
    params = [project_id, block_id, version_id]
    if area_vids:
        if shared and area_bid is not None:
            clauses.append(sql.SQL("(area_version_id=ANY(%s) AND area_block_id=%s)"))
            params.extend([area_vids, area_bid])
        elif not shared:
            clauses.append(sql.SQL("(area_version_id=ANY(%s))"))
            params.append(area_vids)
    if upload_ids:
        clauses.append(sql.SQL("(area_upload_id=ANY(%s))"))
        params.append(upload_ids)
    return sql.SQL(" OR ").join(clauses), tuple(params)


def _area_version_state(project_id, block_id, version_id, binding_info):
    empty = {
        "uploads": 0, "records": 0, "design_artifacts": 0,
        "lineage_referenced": False, "delete_available": True,
    }
    try:
        from psycopg import sql
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
        from oa.block_lifecycle import _find_area_block
        from oa.project_lifecycle import (
            _area_delete_available,
            _design_artifact_delete_available,
            _design_artifact_table,
            _design_artifact_table_exists,
            _find_area_project_id,
        )
    except Exception:
        return empty
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            area_bid = binding_info.get("area_block_id")
            area_pid = binding_info.get("area_project_id")
            if area_bid is None:
                found_bid, found_pid = _find_area_block(area_db, aconn, block_id)
                area_bid = found_bid
                if area_pid is None:
                    area_pid = found_pid
            if area_pid is None:
                area_pid = _find_area_project_id(area_db, aconn, project_id)
            rec_tbl = area_db.table("di_area_power_tracking_record")
            csv_tbl = area_db.table("di_area_power_csv")
            area_vids = _resolve_area_version_ids(sql, aconn, rec_tbl, version_id, binding_info, area_pid)
            shared = bool(binding_info.get("shared_area_version"))
            if area_vids and area_bid is not None and not shared:
                other_blk = aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE version_id=ANY(%s) AND block_id IS DISTINCT FROM %s LIMIT 1"
                    ).format(csv_tbl),
                    (area_vids, area_bid),
                ).fetchone() or aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE version_id=ANY(%s) AND id <> version_id "
                        "AND block_id IS NOT NULL AND block_id IS DISTINCT FROM %s LIMIT 1"
                    ).format(rec_tbl),
                    (area_vids, area_bid),
                ).fetchone()
                if other_blk:
                    shared = True

            lineage_referenced = False
            if area_vids and not shared:
                vid_strs = [str(v) for v in area_vids]
                dep = aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE record_type='version' AND NOT (id=ANY(%s)) "
                        "AND payload->>'previous_version_id'=ANY(%s) LIMIT 1"
                    ).format(rec_tbl),
                    (area_vids, vid_strs),
                ).fetchone()
                lineage_referenced = dep is not None

            upload_ids = []
            if area_vids:
                if shared and area_bid is not None:
                    upload_ids = [
                        r["id"] for r in aconn.execute(
                            sql.SQL("SELECT id FROM {} WHERE version_id=ANY(%s) AND block_id=%s").format(csv_tbl),
                            (area_vids, area_bid),
                        ).fetchall()
                    ]
                elif not shared:
                    upload_ids = [
                        r["id"] for r in aconn.execute(
                            sql.SQL("SELECT id FROM {} WHERE version_id=ANY(%s)").format(csv_tbl),
                            (area_vids,),
                        ).fetchall()
                    ]

            records = 0
            if area_vids:
                vid_strs = [str(v) for v in area_vids]
                if shared and area_bid is not None:
                    records += int(aconn.execute(
                        sql.SQL(
                            "SELECT count(*) AS n FROM {} WHERE (version_id=ANY(%s) AND block_id=%s) "
                            "OR (record_type IN ('fp_version','tm_summary') AND block_id=%s AND version_id IS NULL AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'linked_area_version_id'=ANY(%s) "
                            "OR payload->>'native_version_id'=%s))"
                        ).format(rec_tbl),
                        (area_vids, area_bid, area_bid, vid_strs, vid_strs, version_id),
                    ).fetchone()["n"])
                elif not shared:
                    records += int(aconn.execute(
                        sql.SQL(
                            "SELECT count(*) AS n FROM {} WHERE id=ANY(%s) OR version_id=ANY(%s) "
                            "OR (record_type IN ('fp_version','tm_summary') AND version_id IS NULL AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'linked_area_version_id'=ANY(%s) "
                            "OR payload->>'native_version_id'=%s))"
                        ).format(rec_tbl),
                        (area_vids, area_vids, vid_strs, vid_strs, version_id),
                    ).fetchone()["n"])
            records += int(aconn.execute(
                sql.SQL(
                    "SELECT count(*) AS n FROM {} WHERE record_type IN ('fp_artifact_tmp','fp_temp_artifact') "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s AND payload->>'version_id'=%s"
                ).format(rec_tbl),
                (project_id, block_id, version_id),
            ).fetchone()["n"])

            design_artifacts = 0
            if _design_artifact_table_exists(area_db, aconn):
                art_tbl = _design_artifact_table(area_db)
                clause, params = _version_artifact_where(
                    sql, project_id, block_id, version_id, area_vids, area_bid, upload_ids, shared
                )
                row = aconn.execute(
                    sql.SQL("SELECT count(*) AS n FROM {} WHERE {}").format(art_tbl, clause), params
                ).fetchone()
                design_artifacts = int(row["n"]) if row else 0

            need_area_del = (len(upload_ids) > 0 or records > 0)
            need_art_del = design_artifacts > 0
            can_del = (
                (not need_area_del or _area_delete_available(area_db, aconn))
                and (not need_art_del or _design_artifact_delete_available(area_db, aconn))
            )
            return {
                "uploads": len(upload_ids),
                "records": records,
                "design_artifacts": design_artifacts,
                "lineage_referenced": lineage_referenced,
                "delete_available": can_del,
            }
    except (ConfigurationError, DomainError):
        return empty


def _purge_area_version(project_id, block_id, version_id, binding_info, actor_id):
    empty = {"uploads": 0, "records": 0, "design_artifacts": 0}
    try:
        from psycopg import sql
        from psycopg.errors import InsufficientPrivilege
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
        from oa.block_lifecycle import _find_area_block
        from oa.project_lifecycle import (
            _area_delete_available,
            _collect_upload_referencing_records,
            _delete_area_records_and_uploads,
            _design_artifact_delete_available,
            _design_artifact_table,
            _design_artifact_table_exists,
            _expand_upload_dependencies,
            _find_area_project_id,
            _invalidate_area_caches,
            _prune_approved_baselines,
        )
    except Exception:
        return empty
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            aconn.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key("design-atlas-area-bindings"),))
            area_bid = binding_info.get("area_block_id")
            area_pid = binding_info.get("area_project_id")
            if area_bid is None:
                found_bid, found_pid = _find_area_block(area_db, aconn, block_id)
                area_bid = found_bid
                if area_pid is None:
                    area_pid = found_pid
            if area_pid is None:
                area_pid = _find_area_project_id(area_db, aconn, project_id)

            rec_tbl = area_db.table("di_area_power_tracking_record")
            csv_tbl = area_db.table("di_area_power_csv")
            area_vids = _resolve_area_version_ids(sql, aconn, rec_tbl, version_id, binding_info, area_pid)
            shared = bool(binding_info.get("shared_area_version"))
            if area_vids and area_bid is not None and not shared:
                other_blk = aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE version_id=ANY(%s) AND block_id IS DISTINCT FROM %s LIMIT 1"
                    ).format(csv_tbl),
                    (area_vids, area_bid),
                ).fetchone() or aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE version_id=ANY(%s) AND id <> version_id "
                        "AND block_id IS NOT NULL AND block_id IS DISTINCT FROM %s LIMIT 1"
                    ).format(rec_tbl),
                    (area_vids, area_bid),
                ).fetchone()
                if other_blk:
                    shared = True

            if area_vids and not shared:
                vid_strs = [str(v) for v in area_vids]
                dep = aconn.execute(
                    sql.SQL(
                        "SELECT 1 FROM {} WHERE record_type='version' AND NOT (id=ANY(%s)) "
                        "AND payload->>'previous_version_id'=ANY(%s) LIMIT 1"
                    ).format(rec_tbl),
                    (area_vids, vid_strs),
                ).fetchone()
                if dep is not None:
                    raise ReviewError("VERSION_REFERENCED", "Another Area/Power version references this version in lineage")

            initial_uploads = []
            if area_vids:
                if shared and area_bid is not None:
                    initial_uploads = [
                        r["id"] for r in aconn.execute(
                            sql.SQL("SELECT id FROM {} WHERE version_id=ANY(%s) AND block_id=%s").format(csv_tbl),
                            (area_vids, area_bid),
                        ).fetchall()
                    ]
                elif not shared:
                    initial_uploads = [
                        r["id"] for r in aconn.execute(
                            sql.SQL("SELECT id FROM {} WHERE version_id=ANY(%s)").format(csv_tbl),
                            (area_vids,),
                        ).fetchall()
                    ]
            upload_ids = _expand_upload_dependencies(aconn, csv_tbl, rec_tbl, initial_uploads)
            upload_ref_ids, pinned_configs = _collect_upload_referencing_records(aconn, rec_tbl, upload_ids)

            target_ids = set(upload_ref_ids)
            if area_vids:
                vid_strs = [str(v) for v in area_vids]
                if shared and area_bid is not None:
                    rows = aconn.execute(
                        sql.SQL(
                            "SELECT id FROM {} WHERE (version_id=ANY(%s) AND block_id=%s) "
                            "OR (record_type='fp_version' AND block_id=%s AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'linked_area_version_id'=ANY(%s) "
                            "OR payload->>'native_version_id'=%s)) "
                            "OR (record_type='tm_summary' AND block_id=%s AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'native_version_id'=%s))"
                        ).format(rec_tbl),
                        (area_vids, area_bid, area_bid, vid_strs, vid_strs, version_id, area_bid, vid_strs, version_id),
                    ).fetchall()
                    target_ids.update(r["id"] for r in rows)
                elif not shared:
                    rows = aconn.execute(
                        sql.SQL(
                            "SELECT id FROM {} WHERE id=ANY(%s) OR version_id=ANY(%s) "
                            "OR (record_type='fp_version' AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'linked_area_version_id'=ANY(%s) "
                            "OR payload->>'native_version_id'=%s)) "
                            "OR (record_type='tm_summary' AND ("
                            "payload->>'area_version_id'=ANY(%s) OR payload->>'native_version_id'=%s))"
                        ).format(rec_tbl),
                        (area_vids, area_vids, vid_strs, vid_strs, version_id, vid_strs, version_id),
                    ).fetchall()
                    target_ids.update(r["id"] for r in rows)
            tmp_rows = aconn.execute(
                sql.SQL(
                    "SELECT id FROM {} WHERE record_type IN ('fp_artifact_tmp','fp_temp_artifact') "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s AND payload->>'version_id'=%s"
                ).format(rec_tbl),
                (project_id, block_id, version_id),
            ).fetchall()
            target_ids.update(r["id"] for r in tmp_rows)

            deleted_uploads, deleted_records = 0, 0
            if target_ids or upload_ids:
                if not _area_delete_available(area_db, aconn):
                    raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable")
                _prune_approved_baselines(area_db, aconn, pinned_configs, upload_ids, actor_id, exclude_ids=target_ids)
                deleted_uploads, deleted_records = _delete_area_records_and_uploads(aconn, rec_tbl, csv_tbl, target_ids, upload_ids)

            deleted_artifacts = 0
            if _design_artifact_table_exists(area_db, aconn):
                art_tbl = _design_artifact_table(area_db)
                clause, params = _version_artifact_where(
                    sql, project_id, block_id, version_id, area_vids, area_bid, upload_ids, shared
                )
                art_cnt = int(aconn.execute(
                    sql.SQL("SELECT count(*) AS n FROM {} WHERE {}").format(art_tbl, clause), params
                ).fetchone()["n"])
                if art_cnt > 0:
                    if not _design_artifact_delete_available(area_db, aconn):
                        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Design artifact table DELETE permission is unavailable")
                    cur = aconn.execute(sql.SQL("DELETE FROM {} WHERE {}").format(art_tbl, clause), params)
                    deleted_artifacts = int(cur.rowcount or 0)

            if deleted_uploads or deleted_records or deleted_artifacts:
                _invalidate_area_caches()
            return {"uploads": deleted_uploads, "records": deleted_records, "design_artifacts": deleted_artifacts}
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Area/Power table DELETE permission is unavailable") from exc
    except ConfigurationError:
        return empty
    except DomainError as exc:
        raise ReviewError("DATABASE_ERROR", "Area/Power version cleanup failed") from exc


def _report_design_artifact_state(report_id):
    empty = {"design_artifacts": 0, "delete_available": True}
    try:
        from psycopg import sql
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
        from oa.project_lifecycle import (
            _design_artifact_delete_available,
            _design_artifact_table,
            _design_artifact_table_exists,
        )
    except Exception:
        return empty
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            if not _design_artifact_table_exists(area_db, aconn):
                return empty
            art_tbl = _design_artifact_table(area_db)
            cnt = int(aconn.execute(
                sql.SQL("SELECT count(*) AS n FROM {} WHERE sanity_report_id=%s").format(art_tbl),
                (report_id,),
            ).fetchone()["n"])
            can_del = _design_artifact_delete_available(area_db, aconn) if cnt > 0 else True
            return {"design_artifacts": cnt, "delete_available": can_del}
    except (ConfigurationError, DomainError):
        return empty


def _purge_report_design_artifacts(report_id):
    try:
        from psycopg import sql
        from psycopg.errors import InsufficientPrivilege
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
        from oa.project_lifecycle import (
            _design_artifact_delete_available,
            _design_artifact_table,
            _design_artifact_table_exists,
        )
    except Exception:
        return 0
    try:
        area_db = AreaDatabase()
        with area_db.connect() as aconn:
            if not _design_artifact_table_exists(area_db, aconn):
                return 0
            art_tbl = _design_artifact_table(area_db)
            cnt = int(aconn.execute(
                sql.SQL("SELECT count(*) AS n FROM {} WHERE sanity_report_id=%s").format(art_tbl),
                (report_id,),
            ).fetchone()["n"])
            if cnt == 0:
                return 0
            if not _design_artifact_delete_available(area_db, aconn):
                raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Design artifact table DELETE permission is unavailable")
            cur = aconn.execute(
                sql.SQL("DELETE FROM {} WHERE sanity_report_id=%s").format(art_tbl),
                (report_id,),
            )
            return int(cur.rowcount or 0)
    except InsufficientPrivilege as exc:
        raise ReviewError("DATA_DELETE_NOT_CONFIGURED", "Design artifact table DELETE permission is unavailable") from exc
    except ConfigurationError:
        return 0
    except DomainError as exc:
        raise ReviewError("DATABASE_ERROR", "Design artifact cleanup failed") from exc


def available(db):
    if getattr(db,'side',None)!='oa' or getattr(db,'privilege_mode',None)!='single_account':return False
    row=db.execute("SELECT bool_and(has_table_privilege(current_user,quote_ident(%s)||'.'||name,'SELECT') "
        "AND has_table_privilege(current_user,quote_ident(%s)||'.'||name,'DELETE')) AS allowed "
        "FROM unnest(%s::text[]) name",(db.schema,db.schema,
        ['sanity_oa_data','sanity_vwp_data','sanity_vwp_to_oa','sanity_oa_to_vwp'])).fetchone()
    return bool(row and row['allowed'])


class Removal:
    def __init__(self,ws):self.ws,self.db=ws,ws.db

    def _targets(self,user_id,block_id,version_id,report_id=None):
        block,_=self.ws.access(user_id,block_id,write=True)
        version=self.ws.version(user_id,block_id,version_id)
        query="SELECT record_id,payload-'records'-'raw_report' AS payload,version,updated_at "
        query+="FROM {oa} WHERE record_type='WS_REPORT' AND workspace_version_ref=%s"
        params=[version['record_id']]
        if report_id is not None:query+=' AND workspace_key=%s';params.append(report_id)
        reports=self.db.execute(query+' ORDER BY workspace_key',params).fetchall()
        check(report_id is None or len(reports)==1,'NOT_FOUND')
        return block,version,reports

    def _preview(self,user_id,block_id,version_id,report_id=None):
        block,version,reports=self._targets(user_id,block_id,version_id,report_id)
        project_id=block['payload']['project_id']
        refs=[r['record_id'] for r in reports]
        heads=self.db.execute("SELECT record_id,version,updated_at FROM {oa} WHERE record_type IN "
            "('WS_REVIEW','WS_CLUSTER','WS_GROUP_REVIEW') AND (workspace_review_report_ref=ANY(%s) "
            "OR workspace_pipeline_report_ref=ANY(%s)) ORDER BY record_id",(refs,refs)).fetchall()
        metadata=lambda r:[str(r['record_id']),r['version'],r['updated_at'].isoformat()]
        blockers=[]
        area_state={'uploads':0,'records':0,'design_artifacts':0,'lineage_referenced':False,'delete_available':True}
        if report_id is None:
            current=self.db.execute("SELECT 1 FROM {oa} WHERE record_type='WS_POR' AND workspace_version_ref=%s",
                (version['record_id'],)).fetchone()
            if current:blockers.append('POR_VERSION_IN_USE')
            dependent=self.db.execute("SELECT 1 FROM {oa} WHERE record_type='WS_VERSION' AND "
                "payload->>'source_pre_id'=%s LIMIT 1",(version_id,)).fetchone()
            lineage_dep=self.db.execute(
                "SELECT 1 FROM {oa} c WHERE c.record_type='WS_CONFIG' AND c.workspace_key LIKE %s "
                "AND c.workspace_key <> %s AND c.payload->>'previous_version_id'=%s "
                "AND EXISTS (SELECT 1 FROM {oa} v WHERE v.record_type='WS_VERSION' AND c.workspace_key=%s || v.workspace_key) "
                "LIMIT 1",
                (VERSION_META_PREFIX+'%',VERSION_META_PREFIX+version_id,version_id,VERSION_META_PREFIX),
            ).fetchone()
            binding_info=_version_binding_info(self.db,version_id)
            area_state=_area_version_state(project_id,block_id,version_id,binding_info)
            if dependent or lineage_dep or area_state['lineage_referenced']:
                blockers.append('VERSION_REFERENCED')
        else:
            rep_art=_report_design_artifact_state(report_id)
            area_state['design_artifacts']=rep_art['design_artifacts']
            area_state['delete_available']=rep_art['delete_available']
        snapshot_parts=[metadata(version),[metadata(r) for r in reports],[metadata(r) for r in heads]]
        if area_state['uploads'] or area_state['records'] or area_state['design_artifacts']:
            snapshot_parts.append([area_state['uploads'],area_state['records'],area_state['design_artifacts']])
        snapshot=digest(snapshot_parts)
        ready=available(self.db) and area_state['delete_available']
        if not ready:blockers.append('DATA_DELETE_NOT_CONFIGURED')
        result={'kind':'REPORT' if report_id else 'VERSION','id':report_id or version_id,
            'report_count':len(reports),'record_count':sum(r['payload'].get('record_count',0) for r in reports),
            'review_count':len(heads),'snapshot_sha256':snapshot,'can_delete':not blockers,'blockers':blockers}
        if report_id is None:
            result['area_upload_count']=area_state['uploads']
            result['area_record_count']=area_state['records']
            result['design_artifact_count']=area_state['design_artifacts']
        return result,reports

    def preview(self,*args):return self._preview(*args)[0]

    def delete(self,*args,**kwargs):
        with self.db.transaction():return self._delete(*args,**kwargs)

    def _delete(self,user_id,block_id,version_id,*,request_id,snapshot_sha256,report_id=None):
        self.ws.access(user_id,block_id,write=True)
        identity=str(uuid_value(request_id))
        command={'user_id':user_id,'block_id':block_id,'version_id':version_id,'report_id':report_id,
                 'snapshot_sha256':snapshot_sha256}
        self.db.execute('SELECT pg_advisory_xact_lock(%s)',(lock_key(REQUEST_PREFIX+identity),))
        prior=self.db.execute("SELECT payload FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s",
                              (REQUEST_PREFIX+identity,)).fetchone()
        if prior:
            check(prior['payload'].get('namespace')=='workspace-removal-request-v1'
                  and prior['payload'].get('command_sha256')==digest(command),'REQUEST_CONFLICT')
            return prior['payload']['result']
        from oa.sanity_ai_store import report_lock
        if report_id is None:
            self.db.execute('SELECT pg_advisory_xact_lock(%s)',(lock_key('design-atlas-catalog'),))
        self.db.execute('SELECT pg_advisory_xact_lock(%s)',(lock_key('source-block-'+block_id),))
        preview,reports=self._preview(user_id,block_id,version_id,report_id)
        block_row=self.ws.get('WS_BLOCK',block_id)
        project_id=block_row['payload']['project_id']
        binding_info=_version_binding_info(self.db,version_id) if report_id is None else None
        check(preview['can_delete'],preview['blockers'][0] if preview['blockers'] else 'FORBIDDEN')
        check(preview['snapshot_sha256']==snapshot_sha256,'REMOVAL_CHANGED')
        report_ids=[r['payload']['id'] for r in reports];report_refs=[r['record_id'] for r in reports]
        for rid in sorted(report_ids):
            report_lock(self.db, rid)
        submissions=self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_SUBMISSION' "
            "AND workspace_block_ref=%s AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(state->'reports') x "
            "WHERE x=ANY(%s)) ORDER BY workspace_key",(record_id('WS_BLOCK',block_id),report_ids)).fetchall()
        if report_id is None:
            submissions=self._pending(submissions,block_id,version_id)
        from common.sanity_raw_sources import RAW_PROTOCOL
        for submission in submissions:
            sid=submission['workspace_key']
            for key in ('submission-v2-'+sid,RAW_PROTOCOL+':'+sid,'oa-submission-'+sid):
                locked=self.db.execute('SELECT pg_try_advisory_xact_lock(%s) AS allowed',(lock_key(key),)).fetchone()
                check(locked['allowed'],'SUBMISSION_BUSY')
        # Fence every related job, including a different current OWNER's job.
        # Target authorization above is separate from the job-card owner rule.
        jobs=self.db.execute("SELECT DISTINCT payload->'data'->'command'->>'request_id' AS id,"
            "payload->'data'->'command'->>'user_id' AS actor FROM {oa} WHERE record_type='WS_CONFIG' "
            "AND payload->>'namespace' IN ('oa-ai-v1','oa-ai-submission-v1') "
            "AND payload->'data'->'command'->>'report_id'=ANY(%s)",(report_ids,)).fetchall()
        service=SimpleNamespace(db=self.db,ws=self.ws)
        from oa.sanity_ai_deletion import purge_locked
        for job in sorted(jobs,key=lambda j:j['id']):purge_locked(service,job['id'],job['actor'])
        self.db.execute("DELETE FROM {oa} WHERE record_type='WS_CONFIG' AND payload->>'namespace'=%s "
                        "AND payload->>'report_id'=ANY(%s)",('ai-evidence-choice-v1',report_ids))
        remaining=self.db.execute("SELECT payload-'records'-'raw_report' AS payload FROM {oa} WHERE "
            "record_type='WS_REPORT' AND workspace_block_ref=%s AND NOT(workspace_key=ANY(%s))",
            (record_id('WS_BLOCK',block_id),report_ids)).fetchall()
        parts=lambda h:{p['id'] for p in h.get('source_parts',[])} | {
            p['id'] for f in h.get('preserved_sources',[]) for p in f.get('extraction',{}).get('parts',[])}
        retained_parts=set().union(*(parts(r['payload']) for r in remaining)) if remaining else set()
        removed_parts=(set().union(*(parts(r['payload']) for r in reports)) if reports else set())-retained_parts
        kept_ids={r['payload']['id'] for r in remaining}
        for submission in submissions:
            if not set(submission['state'].get('reports',[])) & kept_ids:
                removed_parts.update(set(submission['state'].get('seen_parts',[]))-retained_parts)
        part_rows=self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_SOURCE_PART' AND workspace_key=ANY(%s)",
                                  (list(removed_parts),)).fetchall()
        self._private(reports,remaining,submissions,part_rows,block_id,user_id)
        # One statement removes self-referencing heads/events before FK checks.
        self.db.execute("DELETE FROM {oa} WHERE (record_type='WS_REPORT' AND record_id=ANY(%s)) OR "
            "(record_type=ANY(%s) AND (workspace_review_report_ref=ANY(%s) OR workspace_pipeline_report_ref=ANY(%s))) "
            "OR (record_type='WS_SOURCE_PART' AND workspace_key=ANY(%s))",
            (report_refs,list(KINDS),report_refs,report_refs,list(removed_parts)))
        for report in reports:mark(self.ws,'REPORT',report['payload']['id'],block_id,user_id)
        for submission in submissions:mark(self.ws,'SUBMISSION',submission['workspace_key'],block_id,user_id)
        self._packets(submissions,part_rows)
        area_deleted={'uploads':0,'records':0,'design_artifacts':0}
        if report_id is None:
            ref=record_id('WS_VERSION',version_id)
            self.db.execute(
                "DELETE FROM {oa} WHERE (record_type='WS_POR_EVENT' AND workspace_version_ref=%s) "
                "OR (record_type='WS_VERSION' AND record_id=%s) "
                "OR (record_type='WS_CONFIG' AND workspace_key=ANY(%s))",
                (ref,ref,[BINDING_PREFIX+version_id,VERSION_META_PREFIX+version_id]),
            )
            mark(self.ws,'VERSION',version_id,block_id,user_id)
            area_deleted=_purge_area_version(project_id,block_id,version_id,binding_info,user_id)
        else:
            _purge_report_design_artifacts(report_id)
        result={'deleted':True,'kind':preview['kind'],'id':preview['id'],'report_count':len(reports)}
        if report_id is None:
            result['area_upload_count']=area_deleted['uploads']
            result['area_record_count']=area_deleted['records']
            result['design_artifact_count']=area_deleted['design_artifacts']
        self.ws.put('WS_CONFIG',REQUEST_PREFIX+identity,{'namespace':'workspace-removal-request-v1',
            'command_sha256':digest(command),'result':result})
        return result

    def _pending(self,submissions,block_id,version_id):
        known={s['workspace_key'] for s in submissions};result=list(submissions)
        candidates=self.db.execute("SELECT payload,state,status FROM {vwp} WHERE record_type='SUBMISSION' "
            "AND payload->'plan'->'collection'->>'block_key'=%s AND status IN ('VWP_ACCEPTED','PARSING','DB_QUEUED')",
            (block_id,)).fetchall()
        block=self.ws.get('WS_BLOCK',block_id)
        project_id=block['payload']['project_id']
        project=self.ws.get('WS_PROJECT',project_id)
        block_name=(block['payload'].get('name') or '').strip()
        project_name=(project['payload'].get('name') or '').strip()
        block_keys=list(dict.fromkeys(k for k in (block_id,block_name) if k))
        project_keys={k for k in (project_id,project_name) if k}
        raw=self.db.execute("SELECT r.payload,r.created_at FROM {vwp} r WHERE r.record_type='RAW_SUBMISSION' "
            "AND btrim(r.payload#>>'{{request,submission,plan,collection,block_key}}')=ANY(%s) AND NOT EXISTS "
            "(SELECT 1 FROM {vwp} s WHERE s.record_type='SUBMISSION' "
            "AND s.entity_key=r.payload#>>'{{request,submission,submission_id}}')",(block_keys,)).fetchall()
        from common.sanity_submission_intake import unverified
        for row in raw:
            value=row['payload'];submission=value['request']['submission']
            scope=submission['plan']['collection']
            if scope['block_key']!=block_id or scope['project_key']!=project_id:
                if not (unverified(submission['actor']) and scope['block_key'].strip() in block_keys
                        and scope['project_key'].strip() in project_keys):
                    continue
                submission=copy.deepcopy(submission)
                submission['plan']['collection']['project_key']=project_id
                submission['plan']['collection']['block_key']=block_id
            candidates.append({'payload':{**submission,'node_id':value['node_id']},'state':{},'status':'VWP_ACCEPTED'})
        for candidate in candidates:
            value=candidate['payload'];sid=value['submission_id'];plan=value['plan']
            if sid in known or not any(source_version(plan['collection'],u['source'])==version_id
                                       for u in plan['inventory']['units']):continue
            row=self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_SUBMISSION' AND workspace_key=%s",(sid,)).fetchone()
            result.append(row or {'workspace_key':sid,'payload':{'scope':plan['collection']},
                                 'state':{'reports':[],'seen_parts':[]},'_private':candidate})
            known.add(sid)
        return sorted(result,key=lambda s:s['workspace_key'])

    def _private(self,reports,remaining,submissions,part_rows,block_id,actor):
        removed=[r['payload'] for r in reports];kept=[r['payload'] for r in remaining]
        analyses={r['analysis_id'] for r in removed if r.get('analysis_id')}-{r.get('analysis_id') for r in kept}
        executions={r['execution_id'] for r in removed if r.get('execution_id')}-{r.get('execution_id') for r in kept}
        chunks=set()
        from common.sanity_preserved_sources import declarations,anchors
        for submission in submissions:
            sid=submission['workspace_key']
            row=self.db.execute("SELECT * FROM {vwp} WHERE record_type='SUBMISSION' AND entity_key=%s FOR UPDATE",
                                (sid,)).fetchone()
            candidate=row or submission.get('_private')
            if candidate is None:continue
            value=candidate['payload']
            plan=value['plan'];scope=plan['collection']
            check(scope['block_key']==block_id and scope['project_key']==submission['payload']['scope']['project_key'],
                  'SOURCE_SCOPE_MISMATCH')
            submission_reports=set(submission['state'].get('reports',[]))
            kept_units={r['source_unit_key'] for r in kept if r['id'] in submission_reports and r.get('source_unit_key')}
            full=not any(r['id'] in submission_reports for r in kept)
            if full:
                run_sid=None if candidate['state'].get('analysis_run_mode')=='legacy' else sid
                executions.update(source_execution(scope,u,run_sid) for u in plan['inventory']['units'])
            units=plan['inventory']['units']
            deleted_units={source_unit(scope,u) for u in units}-kept_units
            target_paths={u['report'] for u in units if source_unit(scope,u) in deleted_units}
            kept_paths={u['report'] for u in units if source_unit(scope,u) not in deleted_units}
            for file in declarations(plan):
                keys={source_unit(scope,u) for u in anchors(plan,file)}
                (target_paths if keys<=deleted_units else kept_paths).add(file['path'])
            raw_files=self.db.execute("SELECT record_id,payload FROM {vwp} WHERE record_type='RAW_FILE' "
                "AND payload->>'submission_id'=%s",(sid,)).fetchall()
            delete_files=[r for r in raw_files if full or r['payload']['file']['path'] in target_paths-kept_paths]
            for file in delete_files:chunks.update(file['payload']['chunks'])
            self.db.execute("DELETE FROM {vwp} WHERE record_id=ANY(%s)",([r['record_id'] for r in delete_files],))
            if full:
                self.db.execute("DELETE FROM {vwp} WHERE record_type='RAW_SUBMISSION' AND entity_key=%s",('raws.'+sid,))
            tombstone={'namespace':PRIVATE_REMOVED,'submission_id':sid,'actor':value['actor'],'node_id':value['node_id'],
                       'project_key':scope['project_key'],'content_sha256':value['content_sha256']}
            if not full:tombstone['plan']=plan
            state={'blockers':['SOURCE_REMOVED'],**{k:candidate['state'][k] for k in
                ('collection_id','analysis_run_mode') if k in candidate['state']}}
            if row:
                self.db.execute("UPDATE {vwp} SET payload=%s,state=%s,status='REJECTED',version=version+1,"
                    "updated_at=clock_timestamp() WHERE record_id=%s",
                    (json_value(tombstone),json_value(state),row['record_id']))
            else:
                self.db.execute("INSERT INTO {vwp}(record_id,record_type,analysis_id,entity_key,payload,state,status) "
                    "VALUES (%s,'SUBMISSION',NULL,%s,%s,%s,'REJECTED')",
                    (stable_uuid('submission-v2','SUBMISSION',sid),sid,json_value(tombstone),json_value(state)))
        executions-={r.get('execution_id') for r in kept}
        rows=self.db.execute("SELECT record_id FROM {vwp} WHERE record_type='RUN' AND payload->'run'->>'run_id'=ANY(%s)",
                             (list(executions),)).fetchall()
        analyses.update(str(r['record_id']) for r in rows)
        analyses-={r.get('analysis_id') for r in kept}
        self.db.execute("DELETE FROM {vwp} WHERE analysis_id=ANY(%s) OR "
            "(record_type='SOURCE_RUN' AND entity_key=ANY(%s))",([uuid_value(v) for v in analyses],list(executions)))
        self.db.execute("DELETE FROM {vwp} c WHERE c.record_type='RAW_CHUNK' AND c.entity_key=ANY(%s) "
            "AND NOT EXISTS(SELECT 1 FROM {vwp} f WHERE f.record_type='RAW_FILE' "
            "AND f.payload->'chunks' ? (c.payload->>'sha256'))",(['rawc.'+sha for sha in chunks],))

    def _packets(self,submissions,part_rows):
        from common.sanity_shared_sources import SharedSourcePackets
        shared=SharedSourcePackets(self.db)
        messages=set()
        for row in part_rows:
            body=shared.restore_part(row)['payload']
            refs=self.db.execute("SELECT payload FROM {oa} WHERE record_type='WS_SUBMISSION' "
                "AND workspace_block_ref=%s AND state->'seen_parts' ? %s",
                (row['workspace_block_ref'],row['workspace_key'])).fetchall()
            for parent in refs:
                packet={**parent['payload'],'body':{'id':row['workspace_key'],'body':body}}
                messages.add(message_id('SOURCE_PART',packet))
        for submission in submissions:
            sid=submission['workspace_key']
            retained=self.db.execute("SELECT 1 FROM {oa} WHERE record_type='WS_REPORT' "
                "AND workspace_key IN (SELECT jsonb_array_elements_text(%s::jsonb)) LIMIT 1",
                (json_value(submission['state'].get('reports',[])),)).fetchone()
            if not retained:
                rows=self.db.execute("SELECT message_id FROM {vwp_to_oa} WHERE correlation_id=%s "
                    "AND message_type IN ('SOURCE_MANIFEST','SOURCE_PART','SOURCE_COMMIT')",(sid,)).fetchall()
                messages.update(r['message_id'] for r in rows)
                self.db.execute("DELETE FROM {vwp} WHERE record_type='SOURCE_OUTBOX' AND payload->>'submission_id'=%s",(sid,))
                self.db.execute("DELETE FROM {oa_to_vwp} WHERE message_type='SOURCE_RECEIPT' AND payload->>'submission_id'=%s",(sid,))
                self.db.execute("DELETE FROM {oa} WHERE record_type='WS_SUBMISSION' AND workspace_key=%s",(sid,))
        self.db.execute("DELETE FROM {vwp} WHERE record_type='SOURCE_OUTBOX' AND payload->>'message_id'=ANY(%s)",
                        (list(messages),))
        # Schema 013 can retain a packet for another report/outbox. Never erase
        # a shared body until both private-reference sets release it.
        has_shared=shared.enabled
        sql="DELETE FROM {vwp_to_oa} q WHERE q.message_id=ANY(%s)"
        if has_shared:sql+=" AND NOT EXISTS(SELECT 1 FROM {oa} o WHERE o.source_packet_ref=q.message_id) "
        if has_shared:sql+="AND NOT EXISTS(SELECT 1 FROM {vwp} v WHERE v.source_packet_ref=q.message_id)"
        self.db.execute(sql,(list(messages),))
