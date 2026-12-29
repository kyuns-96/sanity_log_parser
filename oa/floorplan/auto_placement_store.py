"""PostgreSQL persistence & bounded job queue for Top Partitioning & Macro Placement Automation.

Uses the 4 dedicated `di_design_artifact.artifact_kind` values from `08_auto_placement_migration.sql`:
- `placement_input`    (`application/octet-stream`, `auto_place_input:v1`)
- `placement_job`      (`application/json`, `auto_place_job:<job_id>`)
- `placement_result`   (`application/json`, `auto_place_result:<job_id>`)
- `placement_feedback` (`application/json`, `auto_place_feedback:<decision_id>`)

Resource safety on 4-CPU / 8GB RAM servers:
- Limits concurrently running placement jobs to `MAX_CONCURRENT_PLACEMENT_JOBS = 2` via advisory lock.
- Recovers stalled jobs whose heartbeat exceeds `STALE_HEARTBEAT_SECONDS` up to `MAX_JOB_RESUMES = 5`.
- Automatically falls back to `temp_artifact_fallback` if `di_design_artifact` is absent in minimal mocks.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from typing import Any
from uuid import UUID, uuid4

from psycopg import sql

from common.area_power.errors import DomainError
from common.floorplan.artifact_store import insert_design_artifact_row
from common.floorplan.auto_placement_pack import (
    ARTIFACT_KIND_PLACEMENT_FEEDBACK,
    ARTIFACT_KIND_PLACEMENT_INPUT,
    ARTIFACT_KIND_PLACEMENT_JOB,
    ARTIFACT_KIND_PLACEMENT_RESULT,
    DEFAULT_INPUT_VIEW_NAME,
    VIEW_NAME_GOLDEN_PLAYBOOK,
    VIEW_PREFIX_FEEDBACK,
    VIEW_PREFIX_GOLDEN_LOO,
    VIEW_PREFIX_GOLDEN_PROFILE,
    VIEW_PREFIX_INPUT,
    VIEW_PREFIX_JOB,
    VIEW_PREFIX_RESULT,
    decode_auto_placement_input_pack,
)
from common.floorplan.temp_artifact_fallback import (
    is_temp_fallback_enabled,
    temp_get_artifact,
)

MAX_CONCURRENT_PLACEMENT_JOBS = 2
MAX_JOB_RESUMES = 5
STALE_HEARTBEAT_SECONDS = 300
_JOB_QUEUE_LOCK_KEY = 710482913  # Advisory lock namespace for auto-placement queue


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except Exception:
        return None


def _table_exists(conn: Any, schema: str) -> bool:
    row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    return bool(row and row["ok"])


def _json_bytes(obj: dict[str, Any]) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _extract_scope_from_fp_row(fp_row: dict[str, Any]) -> dict[str, Any]:
    p = fp_row.get("payload") or {}
    return {
        "project_id": str(p.get("native_project_id") or fp_row["project_id"]),
        "block_id": str(p.get("native_block_id") or fp_row["block_id"]),
        "version_id": str(p.get("native_version_id") or fp_row["id"]),
        "design_stage": str(p.get("design_stage") or p.get("eco_num") or "floorplan"),
        "tool_name": str(p.get("tool_name") or "design_atlas_floorplan"),
        "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
        "revision": p.get("revision") or p.get("linked_revision"),
        "eco_num": p.get("eco_num") or p.get("linked_eco_num"),
        "layout": p.get("layout") or p.get("linked_layout"),
        "area_project_id": fp_row.get("project_id"),
        "area_block_id": fp_row.get("block_id"),
        "area_version_id": p.get("area_version_id"),
        "area_upload_id": p.get("area_upload_id"),
    }


def load_input_pack_for_version(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Load the latest persisted `placement_input` (`DAFPOPT1`) for this version if available."""
    scope = _extract_scope_from_fp_row(fp_row)
    if _table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL(
                "SELECT id, metadata, artifact_bytes, created_at FROM {} "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND artifact_kind=%s AND view_name LIKE %s AND state='active' "
                "ORDER BY created_at DESC LIMIT 1"
            ).format(tbl),
            (
                scope["project_id"],
                scope["block_id"],
                scope["version_id"],
                ARTIFACT_KIND_PLACEMENT_INPUT,
                f"{VIEW_PREFIX_INPUT}%",
            ),
        ).fetchone()
        if row:
            pack = decode_auto_placement_input_pack(bytes(row["artifact_bytes"]))
            meta = dict(row["metadata"] or {})
            meta["artifact_id"] = str(row["id"])
            meta["created_at"] = row["created_at"].isoformat() if row.get("created_at") else None
            return pack, meta
    return None, None


def get_input_pack_status(conn: Any, schema: str, fp_row: dict[str, Any]) -> dict[str, Any]:
    scope = _extract_scope_from_fp_row(fp_row)
    if _table_exists(conn, schema):
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL(
                "SELECT id, metadata, byte_length, created_at FROM {} "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND artifact_kind=%s AND view_name LIKE %s AND state='active' "
                "ORDER BY created_at DESC LIMIT 1"
            ).format(tbl),
            (
                scope["project_id"],
                scope["block_id"],
                scope["version_id"],
                ARTIFACT_KIND_PLACEMENT_INPUT,
                f"{VIEW_PREFIX_INPUT}%",
            ),
        ).fetchone()
        if row:
            return {
                "available": True,
                "source": "di_design_artifact",
                "artifact_id": str(row["id"]),
                "byte_length": int(row["byte_length"] or 0),
                "created_at": row["created_at"].isoformat() if row.get("created_at") else None,
                "summary": dict(row["metadata"] or {}),
            }
    return {
        "available": False,
        "source": "scene_synthesized_fallback",
        "artifact_id": None,
        "byte_length": 0,
        "created_at": None,
        "summary": {},
    }


def enqueue_placement_job(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    request_dict: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    """Persist a new `placement_job` record (`status='queued'`) into `di_design_artifact`."""
    scope = _extract_scope_from_fp_row(fp_row)
    job_id = str(uuid4())
    now = _now_iso()
    payload_doc = {
        "job_id": job_id,
        "fp_version_id": str(fp_row["id"]),
        "request": request_dict,
    }
    raw_bytes = _json_bytes(payload_doc)
    meta = {
        "job_id": job_id,
        "fp_version_id": str(fp_row["id"]),
        "mode": str(request_dict.get("mode") or "clean_slate_re_floorplan"),
        "ignore_existing_cells": bool(request_dict.get("ignore_existing_cells", True)),
        "enable_llm_review": bool(request_dict.get("enable_llm_review", True)),
        "enable_gwtw": bool(request_dict.get("enable_gwtw", False)),
        "status": "queued",
        "progress_stage": "queued",
        "progress_pct": 0,
        "attempt": 0,
        "resume_count": 0,
        "worker_owner": None,
        "heartbeat_at": now,
        "submitted_at": now,
        "started_at": None,
        "completed_at": None,
        "eta_seconds": None,
        "completed_calls": 0,
        "total_calls_est": 0,
        "result_artifact_id": None,
        "error_code": None,
        "error_message": None,
    }
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=scope["project_id"],
        block_id=scope["block_id"],
        version_id=scope["version_id"],
        design_stage=scope["design_stage"],
        tool_name=scope["tool_name"],
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        eco_num=scope["eco_num"],
        layout=scope["layout"],
        area_project_id=scope["area_project_id"],
        area_block_id=scope["area_block_id"],
        area_version_id=scope["area_version_id"],
        area_upload_id=scope["area_upload_id"],
        artifact_kind=ARTIFACT_KIND_PLACEMENT_JOB,
        view_name=f"{VIEW_PREFIX_JOB}{job_id}",
        title=f"Auto-Placement Job ({meta['mode']})",
        caption=f"mode={meta['mode']} clean_slate={meta['ignore_existing_cells']}",
        metadata=meta,
        original_filename=f"auto_place_job_{job_id}.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {
        "artifact_id": str(res["id"]),
        "job_id": job_id,
        **meta,
        "request": request_dict,
    }


def update_job_metadata(
    conn: Any,
    schema: str,
    job_id: str,
    patch: dict[str, Any],
) -> dict[str, Any] | None:
    """Atomically patch `metadata` JSONB of a `placement_job` row (does not touch sha256/artifact_bytes)."""
    if not _table_exists(conn, schema):
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    view = f"{VIEW_PREFIX_JOB}{job_id}"
    row = conn.execute(
        sql.SQL(
            "SELECT id, metadata FROM {} "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_JOB, view),
    ).fetchone()
    if row is None:
        return None
    meta = dict(row["metadata"] or {})
    meta.update(patch)
    meta["heartbeat_at"] = _now_iso()
    conn.execute(
        sql.SQL("UPDATE {} SET metadata=%s::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=%s").format(tbl),
        (json.dumps(meta, ensure_ascii=False), row["id"]),
    )
    return meta


def claim_specific_placement_job(
    conn: Any,
    schema: str,
    job_id: str,
    worker_owner: str,
) -> bool:
    """Atomically transition a specific `queued` job to `running` so inline & external workers never double-run."""
    if not _table_exists(conn, schema):
        return False
    conn.execute("SELECT pg_advisory_xact_lock(%s)", (_JOB_QUEUE_LOCK_KEY,))
    tbl = sql.Identifier(schema, "di_design_artifact")
    view = f"{VIEW_PREFIX_JOB}{job_id}"
    row = conn.execute(
        sql.SQL(
            "SELECT id, metadata FROM {} "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_JOB, view),
    ).fetchone()
    if row is None:
        return False
    meta = dict(row["metadata"] or {})
    if str(meta.get("status") or "") != "queued":
        return False
    now = _now_iso()
    meta["status"] = "running"
    meta["progress_stage"] = "loading_input"
    meta["progress_pct"] = 10
    meta["worker_owner"] = worker_owner
    meta["heartbeat_at"] = now
    meta["attempt"] = int(meta.get("attempt") or 0) + 1
    if not meta.get("started_at"):
        meta["started_at"] = now
    conn.execute(
        sql.SQL("UPDATE {} SET metadata=%s::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=%s").format(tbl),
        (json.dumps(meta, ensure_ascii=False), row["id"]),
    )
    return True


def claim_next_placement_job(
    conn: Any,
    schema: str,
    worker_owner: str,
    *,
    max_concurrent: int = MAX_CONCURRENT_PLACEMENT_JOBS,
) -> dict[str, Any] | None:
    """Claim at most 1 queued (or stale-heartbeat resumable) job while enforcing <= 2 active jobs."""
    if not _table_exists(conn, schema):
        return None
    conn.execute("SELECT pg_advisory_xact_lock(%s)", (_JOB_QUEUE_LOCK_KEY,))
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, project_id, block_id, version_id, design_stage, net_ver, revision, eco_num, layout, "
            "area_project_id, area_block_id, area_version_id, area_upload_id, metadata, artifact_bytes, uploaded_by "
            "FROM {} "
            "WHERE artifact_kind=%s AND state='active' "
            "AND COALESCE(metadata->>'status','') IN ('queued', 'running', 'reviewing') "
            "ORDER BY created_at ASC LIMIT 32"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_JOB,),
    ).fetchall()

    now = datetime.now(timezone.utc)
    stale_cutoff = now - timedelta(seconds=STALE_HEARTBEAT_SECONDS)
    active_count = 0
    candidate_row = None

    for r in rows:
        m = dict(r["metadata"] or {})
        st = str(m.get("status") or "")
        if st in ("running", "reviewing"):
            hb = _parse_iso(m.get("heartbeat_at"))
            if hb is not None and hb > stale_cutoff:
                active_count += 1
            elif candidate_row is None and int(m.get("resume_count") or 0) < MAX_JOB_RESUMES:
                candidate_row = (r, True)
        elif st == "queued" and candidate_row is None:
            candidate_row = (r, False)

    if active_count >= max_concurrent or candidate_row is None:
        return None

    row, is_resume = candidate_row
    meta = dict(row["metadata"] or {})
    meta["status"] = "running"
    meta["progress_stage"] = "resumed" if is_resume else "loading_input"
    meta["worker_owner"] = worker_owner
    meta["heartbeat_at"] = now.isoformat()
    meta["attempt"] = int(meta.get("attempt") or 0) + 1
    if is_resume:
        meta["resume_count"] = int(meta.get("resume_count") or 0) + 1
    if not meta.get("started_at"):
        meta["started_at"] = now.isoformat()

    conn.execute(
        sql.SQL("UPDATE {} SET metadata=%s::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=%s").format(tbl),
        (json.dumps(meta, ensure_ascii=False), row["id"]),
    )
    payload_doc = json.loads(bytes(row["artifact_bytes"]).decode("utf-8"))
    return {
        "artifact_id": str(row["id"]),
        "job_id": str(meta["job_id"]),
        "fp_version_id": str(meta.get("fp_version_id") or payload_doc.get("fp_version_id") or ""),
        "scope": {
            "project_id": row["project_id"],
            "block_id": row["block_id"],
            "version_id": row["version_id"],
            "design_stage": row["design_stage"],
            "net_ver": row["net_ver"],
            "revision": row["revision"],
            "eco_num": row["eco_num"],
            "layout": row["layout"],
            "area_project_id": row["area_project_id"],
            "area_block_id": row["area_block_id"],
            "area_version_id": row["area_version_id"],
            "area_upload_id": row["area_upload_id"],
        },
        "uploaded_by": row["uploaded_by"],
        "metadata": meta,
        "request": payload_doc.get("request") or {},
    }


def save_placement_result(
    conn: Any,
    schema: str,
    scope: dict[str, Any],
    job_id: str,
    result_doc: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    """Persist multi-candidate placement results into `di_design_artifact` (`placement_result`)."""
    candidates = result_doc.get("candidates") or []
    summary_cands = []
    for c in candidates:
        summary_cands.append({
            "candidate_id": c.get("candidate_id"),
            "profile": c.get("profile"),
            "label": c.get("label"),
            "legality_pass": bool((c.get("legality_check") or {}).get("passed")),
            "human_likeness_scores": c.get("human_likeness_scores") or {},
            "proxy_metrics": c.get("proxy_metrics") or {},
            "llm_review_verdict": (c.get("llm_review") or {}).get("verdict"),
        })
    meta = {
        "job_id": job_id,
        "mode": result_doc.get("mode") or "macro_place",
        "candidate_count": len(candidates),
        "candidates_summary": summary_cands,
        "llm_review_summary": result_doc.get("llm_review_summary") or {},
        "generated_at": _now_iso(),
    }
    raw_bytes = _json_bytes(result_doc)
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=str(scope["project_id"]),
        block_id=str(scope["block_id"]),
        version_id=scope.get("version_id"),
        design_stage=scope.get("design_stage"),
        tool_name=str(scope.get("tool_name") or "design_atlas_floorplan"),
        net_ver=scope.get("net_ver"),
        revision=scope.get("revision"),
        eco_num=scope.get("eco_num"),
        layout=scope.get("layout"),
        area_project_id=scope.get("area_project_id"),
        area_block_id=scope.get("area_block_id"),
        area_version_id=scope.get("area_version_id"),
        area_upload_id=scope.get("area_upload_id"),
        artifact_kind=ARTIFACT_KIND_PLACEMENT_RESULT,
        view_name=f"{VIEW_PREFIX_RESULT}{job_id}",
        title=f"Auto-Placement Result ({len(candidates)} candidates)",
        caption=f"job_id={job_id} mode={meta['mode']}",
        metadata=meta,
        original_filename=f"auto_place_result_{job_id}.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {"artifact_id": str(res["id"]), "metadata": meta}


def list_jobs_for_version(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    *,
    limit: int = 20,
) -> list[dict[str, Any]]:
    scope = _extract_scope_from_fp_row(fp_row)
    if not _table_exists(conn, schema):
        return []
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, metadata, created_at, updated_at, uploaded_by FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND artifact_kind=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT %s"
        ).format(tbl),
        (
            scope["project_id"],
            scope["block_id"],
            scope["version_id"],
            ARTIFACT_KIND_PLACEMENT_JOB,
            max(1, min(100, limit)),
        ),
    ).fetchall()
    out = []
    for r in rows:
        m = dict(r["metadata"] or {})
        m["artifact_id"] = str(r["id"])
        m["created_by"] = r["uploaded_by"]
        m["created_at"] = r["created_at"].isoformat() if r.get("created_at") else None
        m["updated_at"] = r["updated_at"].isoformat() if r.get("updated_at") else None
        out.append(m)
    return out


def get_job_with_result(
    conn: Any,
    schema: str,
    job_id: str,
) -> dict[str, Any] | None:
    if not _table_exists(conn, schema):
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    jrow = conn.execute(
        sql.SQL(
            "SELECT id, project_id, block_id, version_id, area_project_id, metadata, artifact_bytes, created_at, updated_at, uploaded_by "
            "FROM {} WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_JOB, f"{VIEW_PREFIX_JOB}{job_id}"),
    ).fetchone()
    if jrow is None:
        return None
    meta = dict(jrow["metadata"] or {})
    try:
        job_doc = json.loads(bytes(jrow["artifact_bytes"]).decode("utf-8"))
    except Exception:
        job_doc = {}

    result_doc = None
    rrow = conn.execute(
        sql.SQL(
            "SELECT id, artifact_bytes, created_at FROM {} "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_RESULT, f"{VIEW_PREFIX_RESULT}{job_id}"),
    ).fetchone()
    if rrow is not None:
        try:
            result_doc = json.loads(bytes(rrow["artifact_bytes"]).decode("utf-8"))
        except Exception:
            result_doc = None

    return {
        "artifact_id": str(jrow["id"]),
        "project_id": jrow["project_id"],
        "block_id": jrow["block_id"],
        "version_id": jrow["version_id"],
        "area_project_id": str(jrow["area_project_id"]) if jrow.get("area_project_id") else None,
        "created_by": jrow["uploaded_by"],
        "created_at": jrow["created_at"].isoformat() if jrow.get("created_at") else None,
        "updated_at": jrow["updated_at"].isoformat() if jrow.get("updated_at") else None,
        **meta,
        "request": job_doc.get("request") or {},
        "result": result_doc,
    }


def save_human_decision(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    decision_doc: dict[str, Any],
    actor: str,
) -> dict[str, Any]:
    """Persist human confirmation, rationale, corpus toggle, and optional P&R feedback into `placement_feedback`."""
    scope = _extract_scope_from_fp_row(fp_row)
    decision_id = str(decision_doc.get("decision_id") or uuid4())
    decision_doc["decision_id"] = decision_id
    decision_doc["confirmed_by"] = actor
    decision_doc["confirmed_at"] = _now_iso()
    pnr = decision_doc.get("pnr_feedback") or {}

    meta = {
        "decision_id": decision_id,
        "fp_version_id": str(fp_row["id"]),
        "job_id": decision_doc.get("job_id"),
        "selected_candidate_id": decision_doc.get("selected_candidate_id") or "",
        "proposal_id": decision_doc.get("proposal_id"),
        "top_plan_id": decision_doc.get("top_plan_id"),
        "title": decision_doc.get("title") or "",
        "is_corpus_enabled": bool(decision_doc.get("is_corpus_enabled", False)),
        "approval_reason_preview": str(decision_doc.get("approval_reason") or "")[:240],
        "applicability_conditions": str(decision_doc.get("applicability_conditions") or "")[:240],
        "human_edit_count": len(decision_doc.get("human_edits") or []),
        "pnr_status": "recorded" if pnr else "pending",
        "routed_wl_um": pnr.get("routed_wl_um"),
        "wns_ns": pnr.get("wns_ns"),
        "tns_ns": pnr.get("tns_ns"),
        "post_route_drc": pnr.get("post_route_drc"),
    }
    raw_bytes = _json_bytes(decision_doc)
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=scope["project_id"],
        block_id=scope["block_id"],
        version_id=scope["version_id"],
        design_stage=scope["design_stage"],
        tool_name=scope["tool_name"],
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        eco_num=scope["eco_num"],
        layout=scope["layout"],
        area_project_id=scope["area_project_id"],
        area_block_id=scope["area_block_id"],
        area_version_id=scope["area_version_id"],
        area_upload_id=scope["area_upload_id"],
        artifact_kind=ARTIFACT_KIND_PLACEMENT_FEEDBACK,
        view_name=f"{VIEW_PREFIX_FEEDBACK}{decision_id}",
        title=meta["title"] or f"Confirmed Placement Decision {decision_id[:8]}",
        caption=meta["approval_reason_preview"],
        metadata=meta,
        original_filename=f"auto_place_feedback_{decision_id}.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {
        "artifact_id": str(res["id"]),
        **meta,
        "decision": decision_doc,
    }


def get_decision_scope(
    conn: Any,
    schema: str,
    decision_id: str,
) -> dict[str, Any] | None:
    """Resolve authorization scope (`area_project_id`, `fp_version_id`) for a stored placement decision."""
    if not _table_exists(conn, schema):
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    view = f"{VIEW_PREFIX_FEEDBACK}{decision_id}"
    row = conn.execute(
        sql.SQL(
            "SELECT id, project_id, area_project_id, metadata FROM {} "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_FEEDBACK, view),
    ).fetchone()
    if row is None:
        return None
    meta = dict(row["metadata"] or {})
    return {
        "artifact_id": str(row["id"]),
        "project_id": row["project_id"],
        "area_project_id": str(row["area_project_id"]) if row.get("area_project_id") else None,
        "fp_version_id": str(meta["fp_version_id"]) if meta.get("fp_version_id") else None,
    }


def record_decision_pnr_feedback(
    conn: Any,
    schema: str,
    decision_id: str,
    pnr_feedback: dict[str, Any],
) -> dict[str, Any]:
    """Attach/update EDA P&R metrics (routed WL, WNS, TNS, post-route DRC) on an existing decision."""
    if not _table_exists(conn, schema):
        raise DomainError("di_design_artifact table is not provisioned.", code="table_not_provisioned", status_code=503)
    tbl = sql.Identifier(schema, "di_design_artifact")
    view = f"{VIEW_PREFIX_FEEDBACK}{decision_id}"
    row = conn.execute(
        sql.SQL(
            "SELECT id, metadata, artifact_bytes FROM {} "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_FEEDBACK, view),
    ).fetchone()
    if row is None:
        raise DomainError("Placement decision not found.", code="decision_not_found", status_code=404)

    now = _now_iso()
    pnr = dict(pnr_feedback)
    pnr["recorded_at"] = pnr.get("recorded_at") or now
    meta = dict(row["metadata"] or {})
    try:
        full = json.loads(bytes(row["artifact_bytes"]).decode("utf-8"))
    except Exception:
        full = {"decision_id": decision_id}
    full["pnr_feedback"] = pnr
    meta.update({
        "pnr_status": "recorded",
        "routed_wl_um": pnr.get("routed_wl_um"),
        "wns_ns": pnr.get("wns_ns"),
        "tns_ns": pnr.get("tns_ns"),
        "post_route_drc": pnr.get("post_route_drc"),
        "pnr_recorded_at": now,
    })
    new_bytes = _json_bytes(full)
    new_sha = sha256(new_bytes).digest()
    conn.execute(
        sql.SQL(
            "UPDATE {} SET metadata=%s::jsonb, artifact_bytes=%s, byte_length=%s, sha256=%s, updated_at=CURRENT_TIMESTAMP "
            "WHERE id=%s"
        ).format(tbl),
        (json.dumps(meta, ensure_ascii=False), new_bytes, len(new_bytes), new_sha, row["id"]),
    )
    return {"artifact_id": str(row["id"]), "decision_id": decision_id, **meta, "pnr_feedback": pnr}


def list_decisions_for_version(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    *,
    limit: int = 30,
) -> list[dict[str, Any]]:
    scope = _extract_scope_from_fp_row(fp_row)
    if not _table_exists(conn, schema):
        return []
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, metadata, artifact_bytes, created_at, updated_at, uploaded_by FROM {} "
            "WHERE project_id=%s AND block_id=%s AND artifact_kind=%s AND state='active' "
            "ORDER BY created_at DESC LIMIT %s"
        ).format(tbl),
        (scope["project_id"], scope["block_id"], ARTIFACT_KIND_PLACEMENT_FEEDBACK, max(1, min(100, limit))),
    ).fetchall()
    out = []
    for r in rows:
        m = dict(r["metadata"] or {})
        try:
            full = json.loads(bytes(r["artifact_bytes"]).decode("utf-8"))
        except Exception:
            full = {}
        out.append({
            "artifact_id": str(r["id"]),
            "created_by": r["uploaded_by"],
            "created_at": r["created_at"].isoformat() if r.get("created_at") else None,
            "updated_at": r["updated_at"].isoformat() if r.get("updated_at") else None,
            **m,
            "approval_reason": full.get("approval_reason") or m.get("approval_reason_preview") or "",
            "applicability_conditions": full.get("applicability_conditions") or m.get("applicability_conditions") or "",
            "pnr_feedback": full.get("pnr_feedback"),
        })
    return out


def list_corpus_examples(
    conn: Any,
    schema: str,
    *,
    project_id: str | None = None,
    block_id: str | None = None,
    limit: int = 5,
) -> list[dict[str, Any]]:
    """Retrieve project-scoped human-approved placement strategies with `is_corpus_enabled = true`."""
    if not project_id or not _table_exists(conn, schema):
        return []
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT project_id, block_id, net_ver, revision, eco_num, metadata, artifact_bytes, created_at "
            "FROM {} "
            "WHERE artifact_kind=%s AND state='active' AND (metadata->>'is_corpus_enabled')='true' "
            "AND (project_id=%s OR area_project_id::text=%s) "
            "ORDER BY (CASE WHEN block_id=%s THEN 0 ELSE 1 END), "
            "created_at DESC LIMIT %s"
        ).format(tbl),
        (
            ARTIFACT_KIND_PLACEMENT_FEEDBACK,
            project_id,
            project_id,
            block_id or "",
            max(1, min(10, limit)),
        ),
    ).fetchall()
    examples = []
    for r in rows:
        m = dict(r["metadata"] or {})
        try:
            full = json.loads(bytes(r["artifact_bytes"]).decode("utf-8"))
        except Exception:
            full = {}
        examples.append({
            "project_id": r["project_id"],
            "block_id": r["block_id"],
            "net_ver": r["net_ver"],
            "revision": r["revision"],
            "eco_num": r["eco_num"],
            "title": m.get("title") or "",
            "selected_candidate_id": m.get("selected_candidate_id") or "",
            "approval_reason": str(full.get("approval_reason") or "")[:600],
            "applicability_conditions": str(full.get("applicability_conditions") or "")[:400],
            "human_edit_count": int(m.get("human_edit_count") or 0),
            "pnr_feedback": full.get("pnr_feedback"),
        })
    return examples


# ---------------------------------------------------------------------------
# Golden-10 Cross-Project Pool, Playbook & Leave-One-Out Persistence
# (Zero SQL Migration: reuses `di_design_artifact` with `placement_feedback`)
# ---------------------------------------------------------------------------


def save_golden_fp_profile(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    profile: dict[str, Any],
    *,
    input_pack: dict[str, Any] | None = None,
    diagnostic_png_data_uri: str | None = None,
    note: str = "",
    actor: str = "system",
) -> dict[str, Any]:
    """Register or update a Golden FP profile in `di_design_artifact` (zero DB migration)."""
    scope = _extract_scope_from_fp_row(fp_row)
    fp_ver_id = str(fp_row["id"])
    view_name = f"{VIEW_PREFIX_GOLDEN_PROFILE}{fp_ver_id}"
    tbl = sql.Identifier(schema, "di_design_artifact")

    # Archive any previous active golden profile for the same fp_version_id
    if _table_exists(conn, schema):
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                "WHERE artifact_kind=%s AND view_name=%s AND state='active'"
            ).format(tbl),
            (ARTIFACT_KIND_PLACEMENT_FEEDBACK, view_name),
        )

    doc = {
        "golden_id": fp_ver_id,
        "fp_version_id": fp_ver_id,
        "project_id": scope["project_id"],
        "block_id": scope["block_id"],
        "design_name": profile.get("design_name") or "",
        "note": note[:1000],
        "registered_by": actor,
        "registered_at": _now_iso(),
        "profile": profile,
        "input_pack": input_pack,
        "diagnostic_png_data_uri": diagnostic_png_data_uri,
    }
    meta = {
        "golden_fp": True,
        "golden_id": fp_ver_id,
        "fp_version_id": fp_ver_id,
        "design_name": profile.get("design_name") or "",
        "analog_ip_count": int(profile.get("analog_ip_count") or 0),
        "sram_count": int(profile.get("sram_count") or 0),
        "bank_count": len(profile.get("banks") or []),
        "quality_score": float(profile.get("quality_score") or 1.0),
        "congestion_peak_pct": float(profile.get("congestion_peak_pct") or 0.0),
        "note": note[:240],
        "registered_by": actor,
        "registered_at": doc["registered_at"],
    }
    raw_bytes = _json_bytes(doc)
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=scope["project_id"],
        block_id=scope["block_id"],
        version_id=scope["version_id"],
        design_stage=scope["design_stage"],
        tool_name=scope["tool_name"],
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        eco_num=scope["eco_num"],
        layout=scope["layout"],
        area_project_id=scope["area_project_id"],
        area_block_id=scope["area_block_id"],
        area_version_id=scope["area_version_id"],
        area_upload_id=scope["area_upload_id"],
        artifact_kind=ARTIFACT_KIND_PLACEMENT_FEEDBACK,
        view_name=view_name,
        title=f"Golden FP: {meta['design_name'] or fp_ver_id[:8]}",
        caption=meta["note"],
        metadata=meta,
        original_filename=f"golden_fp_{fp_ver_id[:8]}.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {"artifact_id": str(res["id"]), **meta, "diagnostic_png_data_uri": diagnostic_png_data_uri}


def unregister_golden_fp_profile(conn: Any, schema: str, fp_version_id: str) -> dict[str, Any]:
    if not _table_exists(conn, schema):
        return {"fp_version_id": fp_version_id, "removed": False}
    tbl = sql.Identifier(schema, "di_design_artifact")
    view_name = f"{VIEW_PREFIX_GOLDEN_PROFILE}{fp_version_id}"
    cur = conn.execute(
        sql.SQL(
            "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
            "WHERE artifact_kind=%s AND view_name=%s AND state='active'"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_FEEDBACK, view_name),
    )
    return {"fp_version_id": fp_version_id, "removed": (cur.rowcount or 0) > 0}


def list_golden_fp_profiles(
    conn: Any,
    schema: str,
    *,
    project_filter: str | None = None,
    prefer_project_id: str | None = None,
    allowed_project_ids: set[str] | None = None,
    include_full_pack: bool = False,
    limit: int = 20,
) -> list[dict[str, Any]]:
    """Retrieve Golden FP pool (D9), restricted to `allowed_project_ids` when provided."""
    if not _table_exists(conn, schema):
        return []
    if allowed_project_ids is not None and not allowed_project_ids:
        return []
    tbl = sql.Identifier(schema, "di_design_artifact")
    where_parts = [
        "artifact_kind=%s",
        "state='active'",
        "view_name LIKE %s",
    ]
    params: list[Any] = [ARTIFACT_KIND_PLACEMENT_FEEDBACK, f"{VIEW_PREFIX_GOLDEN_PROFILE}%"]
    if allowed_project_ids is not None:
        allowed_list = sorted(str(x) for x in allowed_project_ids if x)
        if not allowed_list:
            return []
        where_parts.append("(project_id = ANY(%s) OR area_project_id::text = ANY(%s))")
        params.extend([allowed_list, allowed_list])
    if project_filter:
        where_parts.append("(project_id=%s OR area_project_id::text=%s)")
        params.extend([project_filter, project_filter])
    params.extend([prefer_project_id or "", prefer_project_id or "", max(1, min(50, limit))])
    rows = conn.execute(
        sql.SQL(
            "SELECT id, project_id, block_id, metadata, artifact_bytes, created_at, uploaded_by "
            "FROM {} WHERE "
            + " AND ".join(where_parts)
            + " ORDER BY (CASE WHEN project_id=%s OR area_project_id::text=%s THEN 0 ELSE 1 END), "
            "created_at DESC LIMIT %s"
        ).format(tbl),
        tuple(params),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        meta = dict(r["metadata"] or {})
        try:
            doc = json.loads(bytes(r["artifact_bytes"]).decode("utf-8"))
        except Exception:
            doc = {}
        entry = {
            "artifact_id": str(r["id"]),
            "golden_id": doc.get("golden_id") or meta.get("golden_id") or "",
            "fp_version_id": doc.get("fp_version_id") or meta.get("fp_version_id") or "",
            "project_id": r["project_id"],
            "block_id": r["block_id"],
            "design_name": doc.get("design_name") or meta.get("design_name") or "",
            "note": doc.get("note") or meta.get("note") or "",
            "registered_by": doc.get("registered_by") or r["uploaded_by"],
            "registered_at": doc.get("registered_at") or (r["created_at"].isoformat() if r.get("created_at") else None),
            "analog_ip_count": int(meta.get("analog_ip_count") or 0),
            "sram_count": int(meta.get("sram_count") or 0),
            "bank_count": int(meta.get("bank_count") or 0),
            "quality_score": float(meta.get("quality_score") or 1.0),
            "congestion_peak_pct": float(meta.get("congestion_peak_pct") or 0.0),
            "profile": doc.get("profile") or {},
            "diagnostic_png_data_uri": doc.get("diagnostic_png_data_uri"),
        }
        if include_full_pack:
            entry["input_pack"] = doc.get("input_pack")
        out.append(entry)
    return out


def _row_source_projects(row: dict[str, Any], doc: dict[str, Any]) -> set[str]:
    meta = row.get("metadata") or {}
    raw = doc.get("source_project_ids") or meta.get("source_project_ids")
    if isinstance(raw, list) and raw:
        return {str(x) for x in raw if x}
    fallback: set[str] = set()
    if row.get("project_id") and str(row["project_id"]) != "global":
        fallback.add(str(row["project_id"]))
    if row.get("area_project_id"):
        fallback.add(str(row["area_project_id"]))
    return fallback


def save_golden_playbook(
    conn: Any,
    schema: str,
    scope: dict[str, Any],
    playbook: dict[str, Any],
    actor: str,
    *,
    source_project_ids: list[str] | None = None,
    scope_key: str | None = None,
) -> dict[str, Any]:
    tbl = sql.Identifier(schema, "di_design_artifact")
    src_projects = sorted({str(x) for x in (source_project_ids or []) if x})
    if not src_projects and scope.get("project_id") and str(scope["project_id"]) != "global":
        src_projects = [str(scope["project_id"])]
    playbook = {**playbook, "source_project_ids": src_projects}
    view_name = (
        f"{VIEW_NAME_GOLDEN_PLAYBOOK}:{scope_key}"
        if scope_key
        else VIEW_NAME_GOLDEN_PLAYBOOK
    )
    if _table_exists(conn, schema):
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                "WHERE artifact_kind=%s AND view_name=%s AND state='active'"
            ).format(tbl),
            (ARTIFACT_KIND_PLACEMENT_FEEDBACK, view_name),
        )
    meta = {
        "golden_playbook": True,
        "golden_count": int(playbook.get("golden_count") or 0),
        "vlm_induced": bool(playbook.get("vlm_induced")),
        "source_project_ids": src_projects,
        "generated_at": playbook.get("generated_at") or _now_iso(),
        "summary_preview": str(playbook.get("summary_ko") or "")[:240],
    }
    raw_bytes = _json_bytes(playbook)
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=str(scope.get("project_id") or "global"),
        block_id=str(scope.get("block_id") or "global"),
        version_id=scope.get("version_id"),
        design_stage=str(scope.get("design_stage") or "floorplan"),
        tool_name=str(scope.get("tool_name") or "design_atlas_floorplan"),
        net_ver=scope.get("net_ver"),
        revision=scope.get("revision"),
        eco_num=scope.get("eco_num"),
        layout=scope.get("layout"),
        area_project_id=scope.get("area_project_id"),
        area_block_id=scope.get("area_block_id"),
        area_version_id=scope.get("area_version_id"),
        area_upload_id=scope.get("area_upload_id"),
        artifact_kind=ARTIFACT_KIND_PLACEMENT_FEEDBACK,
        view_name=view_name,
        title="Team Floorplan Golden Playbook",
        caption=meta["summary_preview"],
        metadata=meta,
        original_filename="golden_playbook.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {"artifact_id": str(res["id"]), **meta, "playbook": playbook}


def load_latest_golden_playbook(
    conn: Any,
    schema: str,
    *,
    allowed_project_ids: set[str] | None = None,
    project_filter: str | None = None,
) -> dict[str, Any] | None:
    if not _table_exists(conn, schema):
        return None
    if allowed_project_ids is not None and not allowed_project_ids:
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT project_id, area_project_id, metadata, artifact_bytes FROM {} "
            "WHERE artifact_kind=%s AND view_name LIKE %s AND state='active' "
            "ORDER BY created_at DESC LIMIT 20"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_FEEDBACK, f"{VIEW_NAME_GOLDEN_PLAYBOOK}%"),
    ).fetchall()
    for row in rows:
        try:
            doc = json.loads(bytes(row["artifact_bytes"]).decode("utf-8"))
        except Exception:
            continue
        src = _row_source_projects(row, doc)
        if allowed_project_ids is not None:
            if not src or not src.issubset(allowed_project_ids):
                continue
        if project_filter and src and project_filter not in src:
            continue
        return doc
    return None


def save_golden_loo_report(
    conn: Any,
    schema: str,
    scope: dict[str, Any],
    loo_report: dict[str, Any],
    actor: str,
    *,
    source_project_ids: list[str] | None = None,
) -> dict[str, Any]:
    run_id = str(uuid4())
    src_projects = sorted({str(x) for x in (source_project_ids or []) if x})
    if not src_projects and scope.get("project_id") and str(scope["project_id"]) != "global":
        src_projects = [str(scope["project_id"])]
    loo_report = {**loo_report, "run_id": run_id, "source_project_ids": src_projects}
    meta = {
        "golden_loo_report": True,
        "run_id": run_id,
        "source_project_ids": src_projects,
        "total_cases": int(loo_report.get("total_cases") or 0),
        "legal_pass_rate_pct": float(loo_report.get("legal_pass_rate_pct") or 0.0),
        "avg_b2b_regularity": float(loo_report.get("avg_b2b_regularity") or 0.0),
        "avg_zone_match_pct": float(loo_report.get("avg_zone_match_pct") or 0.0),
        "generated_at": loo_report.get("generated_at") or _now_iso(),
    }
    raw_bytes = _json_bytes(loo_report)
    res = insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=str(scope.get("project_id") or "global"),
        block_id=str(scope.get("block_id") or "global"),
        version_id=scope.get("version_id"),
        design_stage=str(scope.get("design_stage") or "floorplan"),
        tool_name=str(scope.get("tool_name") or "design_atlas_floorplan"),
        net_ver=scope.get("net_ver"),
        revision=scope.get("revision"),
        eco_num=scope.get("eco_num"),
        layout=scope.get("layout"),
        area_project_id=scope.get("area_project_id"),
        area_block_id=scope.get("area_block_id"),
        area_version_id=scope.get("area_version_id"),
        area_upload_id=scope.get("area_upload_id"),
        artifact_kind=ARTIFACT_KIND_PLACEMENT_FEEDBACK,
        view_name=f"{VIEW_PREFIX_GOLDEN_LOO}{run_id}",
        title=f"Golden Leave-One-Out Verification ({meta['total_cases']} cases)",
        caption=f"Pass {meta['legal_pass_rate_pct']:.1f}% / B2B {meta['avg_b2b_regularity']:.2f}",
        metadata=meta,
        original_filename=f"golden_loo_{run_id[:8]}.json",
        mime_type="application/json",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )
    return {"artifact_id": str(res["id"]), **meta, "report": loo_report}


def load_latest_golden_loo_report(
    conn: Any,
    schema: str,
    *,
    allowed_project_ids: set[str] | None = None,
    project_filter: str | None = None,
) -> dict[str, Any] | None:
    if not _table_exists(conn, schema):
        return None
    if allowed_project_ids is not None and not allowed_project_ids:
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL(
            "SELECT project_id, area_project_id, metadata, artifact_bytes FROM {} "
            "WHERE artifact_kind=%s AND view_name LIKE %s AND state='active' "
            "ORDER BY created_at DESC LIMIT 20"
        ).format(tbl),
        (ARTIFACT_KIND_PLACEMENT_FEEDBACK, f"{VIEW_PREFIX_GOLDEN_LOO}%"),
    ).fetchall()
    for row in rows:
        try:
            doc = json.loads(bytes(row["artifact_bytes"]).decode("utf-8"))
        except Exception:
            continue
        src = _row_source_projects(row, doc)
        if allowed_project_ids is not None:
            if not src or not src.issubset(allowed_project_ids):
                continue
        if project_filter and src and project_filter not in src:
            continue
        return doc
    return None
