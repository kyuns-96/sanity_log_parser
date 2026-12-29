"""OA Floorplan service layer for Top Partitioning & Macro Placement Automation (Phases 3-4)."""
from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import logging
import threading
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

from common.area_power.errors import DomainError
from common.floorplan.auto_placement_pack import (
    AutoPlacementRequest,
    PnrFeedbackModel,
    SaveAutoPlacementDecisionInput,
    build_auto_placement_input,
    decode_pin_templates_summary,
    extract_golden_fp_profile,
    render_floorplan_diagnostic_png,
    synthesize_input_pack_from_scene,
)
from oa.floorplan.auto_placement_store import (
    MAX_CONCURRENT_PLACEMENT_JOBS,
    claim_specific_placement_job,
    enqueue_placement_job,
    get_decision_scope,
    get_input_pack_status,
    get_job_with_result,
    list_corpus_examples,
    list_decisions_for_version,
    list_golden_fp_profiles,
    list_jobs_for_version,
    load_input_pack_for_version,
    load_latest_golden_loo_report,
    load_latest_golden_playbook,
    record_decision_pnr_feedback,
    save_golden_fp_profile,
    save_golden_loo_report,
    save_golden_playbook,
    save_human_decision,
    save_placement_result,
    unregister_golden_fp_profile,
    update_job_metadata,
)
from oa.floorplan.auto_placement_worker import (
    build_default_advisor_caller,
    execute_placement_job_core,
)
from oa.floorplan.golden_vlm_engine import (
    MultimodalVlmCaller,
    _png_bytes_to_data_uri,
    induce_team_playbook_and_run_loo,
)

_LOG = logging.getLogger(__name__)
# Hard server-side concurrency cap (1-2 placement jobs simultaneously on 4-CPU / 8GB RAM host)
_LOCAL_JOB_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_PLACEMENT_JOBS)


class TopAutoPartitionInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    base_fp_version_id: UUID | None = None
    die_width_um: float = Field(default=1000.0, gt=10.0, le=1_000_000.0)
    die_height_um: float = Field(default=1000.0, gt=10.0, le=1_000_000.0)
    subblocks: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    bus_links: list[dict[str, Any]] = Field(default_factory=list, max_length=1000)
    target_subblock_count: int = Field(default=0, ge=0, le=16)
    target_util: float = Field(default=0.68, ge=0.2, le=0.95)
    channel_um: float = Field(default=20.0, ge=2.0, le=200.0)
    wisp_alpha: float = Field(default=0.05, ge=0.0, le=1.0)
    wisp_beta: float = Field(default=0.95, ge=0.0, le=1.0)
    candidate_count: int = Field(default=3, ge=1, le=3)
    guidance_constraints: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    enable_llm_review: bool = False
    model_id: str | None = None
    connection_id: str | None = None


class RegisterGoldenFpInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    enabled: bool = True
    note: str = Field(default="", max_length=1000)


class BuildPlaybookLooInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    project_filter: str | None = Field(default=None, max_length=160)
    vlm_connection_id: str | None = Field(default=None, max_length=160)
    vlm_model_id: str | None = Field(default=None, max_length=160)
    image_packing_mode: str = Field(default="auto", max_length=24)
    enable_vlm: bool = True


def _resolve_optional_advisor(
    service: Any,
    *,
    identity: Any | None = None,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> Any | None:
    """Best-effort resolution of OA configured LLM/VLM advisor; returns None when unconfigured."""
    try:
        from common.sanity_db import Database as HostDatabase
        from oa.sanity_ai_connections import resolve_oa_direct_advisor

        user_id = getattr(identity, "user_id", None) if identity is not None else None
        is_sso = (
            getattr(identity, "auth_method", None) == "sso"
            or bool(getattr(identity, "is_sso", False))
        ) if identity is not None else False
        with HostDatabase("oa") as hdb:
            return resolve_oa_direct_advisor(
                hdb,
                user_id=user_id,
                is_sso=is_sso,
                connection_id=connection_id,
                model_id=model_id,
                required=False,
                feature_label="Floorplan Auto-Placement VLM",
            )
    except Exception:
        return None


def _extract_optional_pin_templates(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    scene: Any,
) -> dict[str, list[dict[str, Any]]]:
    """Decode DAFPPIN1 `PINT` v1 macro pin templates into `{master: [pin_specs]}` when available (D6/D16)."""
    p = fp_row.get("payload") or {}
    pin_pack = p.get("pin_pack")
    if not isinstance(pin_pack, dict) or not pin_pack.get("index_artifact_id"):
        return {}
    try:
        from common.floorplan.pin_pack import decode_pin_index_artifact, unpack_pin_frame
        from common.floorplan.temp_artifact_fallback import temp_get_artifact
        from psycopg import sql as psql

        def _read_bytes(aid_str: str) -> bytes | None:
            aid = UUID(str(aid_str))
            tbl = psql.Identifier(schema, "di_design_artifact")
            try:
                row = conn.execute(psql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s").format(tbl), (aid,)).fetchone()
                if row and row.get("artifact_bytes"):
                    return bytes(row["artifact_bytes"])
            except Exception:
                pass
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("artifact_bytes"):
                return bytes(trow["artifact_bytes"])
            return None

        idx_bytes = _read_bytes(str(pin_pack["index_artifact_id"]))
        if not idx_bytes:
            return {}
        idx = decode_pin_index_artifact(idx_bytes)
        tp_no, tp_off, tp_len = idx.templates_block
        part_ids = pin_pack.get("part_artifact_ids") or []
        if tp_no >= len(part_ids):
            return {}
        part_bytes = _read_bytes(str(part_ids[tp_no]))
        if not part_bytes:
            return {}
        _atype, _ver, body = unpack_pin_frame(part_bytes)
        comp_pint = body[tp_off : tp_off + tp_len]
        summaries = decode_pin_templates_summary(
            comp_pint,
            coord_gcd_dbu=idx.coord_gcd_dbu,
            dbu=idx.dbu,
            pin_layers=list(idx.pin_layers),
        )
        out: dict[str, list[dict[str, Any]]] = {}
        for m_idx, m in enumerate(scene.macros):
            if m_idx >= len(idx.macro_templates):
                break
            tid = idx.macro_templates[m_idx]
            if 0 <= tid < len(summaries) and m.master not in out:
                out[m.master] = summaries[tid].get("pins") or []
        return out
    except Exception:
        return {}


def _extract_optional_congestion_summary(
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    scene: Any,
) -> dict[str, Any] | None:
    """Extract routing congestion hotspots (>= 85%) from DAFPRTG1 when present (D6/D14)."""
    p = fp_row.get("payload") or {}
    rtg = p.get("routing_pack")
    if not isinstance(rtg, dict) or not rtg.get("index_artifact_id"):
        return None
    try:
        from common.floorplan.routing_pack import decode_routing_index_artifact
        from common.floorplan.temp_artifact_fallback import temp_get_artifact
        from psycopg import sql as psql

        aid = UUID(str(rtg["index_artifact_id"]))
        idx_bytes = None
        try:
            tbl = psql.Identifier(schema, "di_design_artifact")
            row = conn.execute(psql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s").format(tbl), (aid,)).fetchone()
            if row and row.get("artifact_bytes"):
                idx_bytes = bytes(row["artifact_bytes"])
        except Exception:
            pass
        if idx_bytes is None:
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("artifact_bytes"):
                idx_bytes = bytes(trow["artifact_bytes"])
        if not idx_bytes:
            return None
        ridx = decode_routing_index_artifact(idx_bytes)
        kpis = getattr(ridx, "kpis", None) or {}
        peak_pct = float(kpis.get("peak_pct") or 0.0) if isinstance(kpis, dict) else float(getattr(kpis, "peak_pct", 0.0) or 0.0)
        return {"peak_pct": peak_pct, "hotspots": []}
    except Exception:
        return None


def _load_input_pack_or_synthesize(
    service: Any,
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    req_dict: dict[str, Any],
    *,
    force_preserve_coords: bool = False,
) -> dict[str, Any]:
    from oa.floorplan.service import _load_master_scene
    from oa.circuit.service import load_circuit_bundle

    if not force_preserve_coords:
        input_pack, _ = load_input_pack_for_version(conn, schema, fp_row)
        if input_pack is not None:
            return input_pack

    scene = _load_master_scene(conn, schema, fp_row)
    p = fp_row.get("payload") or {}
    graph = None
    try:
        native_pid = str(p.get("native_project_id") or fp_row["project_id"])
        native_bid = str(p.get("native_block_id") or fp_row["block_id"])
        native_vid = str(p.get("native_version_id") or p.get("artifact_version_id") or "")
        bundle = load_circuit_bundle(
            conn,
            schema,
            project_id=native_pid,
            block_id=native_bid,
            version_id=native_vid,
            net_ver=p.get("net_ver") or p.get("linked_net_ver"),
            revision=p.get("revision") or p.get("linked_revision"),
            layout=p.get("layout") or p.get("linked_layout"),
        )
        graph = bundle.netlist_graph
    except Exception:
        graph = None

    pin_templates = _extract_optional_pin_templates(conn, schema, fp_row, scene)
    locked_names = [
        str(m.get("inst_name"))
        for m in (req_dict.get("locked_macros") or [])
        if isinstance(m, dict) and m.get("inst_name")
    ]
    return synthesize_input_pack_from_scene(
        scene,
        graph=graph,
        pin_templates=pin_templates or None,
        locked_macro_names=locked_names,
        ignore_existing_cells=False if force_preserve_coords else bool(req_dict.get("ignore_existing_cells", True)),
    )


def get_auto_placement_input_status(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=False)
        return get_input_pack_status(conn, schema, fp_row)


def _authorized_project_ids(
    service: Any,
    conn: Any,
    *,
    write: bool = False,
) -> set[str] | None:
    """Return authorized project IDs (native + area UUIDs) for SSO users, or None in local dev mode."""
    access = getattr(service, "access", None)
    if access is None:
        return set()
    if getattr(access, "development", False):
        return None
    if write:
        host_ids = {str(p) for p in (getattr(access, "writable_projects", None) or ()) if p}
    else:
        projs = getattr(access, "projects", None) or {}
        host_ids = {str(p) for p in (projs.keys() if isinstance(projs, dict) else projs) if p}
    if not host_ids:
        return set()
    allowed = set(host_ids)
    try:
        raw_db = getattr(getattr(service, "db", None), "raw", None)
        if raw_db is not None and hasattr(raw_db, "records"):
            for row in raw_db.records(conn, "project", limit=500, offset=0):
                payload = row.get("payload") or {}
                if str(payload.get("sanity_project_id") or "") in host_ids and row.get("id") is not None:
                    allowed.add(str(row["id"]))
    except Exception:
        pass
    return allowed


def _run_job_body(
    service: Any,
    fp_version_id: UUID,
    job_id: str,
    req_dict: dict[str, Any],
    actor: str,
    *,
    identity: Any | None = None,
    advisor: Any | None = None,
    fp_row: dict[str, Any] | None = None,
    allowed_project_ids: set[str] | None = None,
    advisor_resolved: bool = False,
) -> dict[str, Any]:
    raw_db = getattr(service.db, "raw", service.db)
    schema = raw_db.settings.db_schema
    acquired = _LOCAL_JOB_SEMAPHORE.acquire(timeout=300)
    if not acquired:
        with raw_db.connect() as conn:
            update_job_metadata(conn, schema, job_id, {
                "status": "failed",
                "progress_stage": "queue_timeout",
                "error_code": "QUEUE_BUSY",
                "error_message": "Auto-placement worker pool is busy (max 2 concurrent jobs).",
            })
        raise DomainError("Auto-placement worker pool is busy.", code="queue_busy", status_code=503)

    try:
        with raw_db.connect() as conn:
            if not claim_specific_placement_job(conn, schema, job_id, "oa-inline-worker"):
                return {}
            eff_fp_row = fp_row if fp_row is not None else raw_db.record(conn, fp_version_id, kind="fp_version")
            input_pack = _load_input_pack_or_synthesize(service, conn, schema, eff_fp_row, req_dict)
            p = eff_fp_row.get("payload") or {}
            scope = {
                "project_id": str(p.get("native_project_id") or eff_fp_row["project_id"]),
                "block_id": str(p.get("native_block_id") or eff_fp_row["block_id"]),
                "version_id": str(p.get("native_version_id") or eff_fp_row["id"]),
                "design_stage": str(p.get("design_stage") or p.get("eco_num") or "floorplan"),
                "tool_name": str(p.get("tool_name") or "design_atlas_floorplan"),
                "net_ver": p.get("net_ver") or p.get("linked_net_ver"),
                "revision": p.get("revision") or p.get("linked_revision"),
                "eco_num": p.get("eco_num") or p.get("linked_eco_num"),
                "layout": p.get("layout") or p.get("linked_layout"),
                "area_project_id": eff_fp_row.get("project_id"),
                "area_block_id": eff_fp_row.get("block_id"),
                "area_version_id": p.get("area_version_id"),
                "area_upload_id": p.get("area_upload_id"),
            }
            corpus = list_corpus_examples(
                conn,
                schema,
                project_id=scope["project_id"],
                block_id=scope["block_id"],
                limit=5,
            )
            eff_allowed = allowed_project_ids
            if eff_allowed is None and not getattr(getattr(service, "access", None), "development", False):
                raw_snap = req_dict.get("allowed_golden_project_ids")
                if isinstance(raw_snap, list):
                    eff_allowed = {str(x) for x in raw_snap if x}
                else:
                    eff_allowed = {scope["project_id"]}
                    if scope.get("area_project_id"):
                        eff_allowed.add(str(scope["area_project_id"]))
            golden_entries = list_golden_fp_profiles(
                conn,
                schema,
                project_filter=req_dict.get("golden_project_filter"),
                prefer_project_id=scope["project_id"],
                allowed_project_ids=eff_allowed,
                include_full_pack=False,
                limit=20,
            ) if req_dict.get("use_golden_pool", True) else []
            playbook = load_latest_golden_playbook(
                conn,
                schema,
                allowed_project_ids=eff_allowed,
                project_filter=req_dict.get("golden_project_filter"),
            ) if req_dict.get("use_golden_pool", True) else None

        def _on_progress(stage: str, pct: int, done_calls: int, eta: float | None) -> None:
            try:
                with raw_db.connect() as pconn:
                    update_job_metadata(pconn, schema, job_id, {
                        "status": "reviewing" if ("llm" in stage or "vlm" in stage or "gwtw" in stage) else "running",
                        "progress_stage": stage,
                        "progress_pct": pct,
                        "completed_calls": done_calls,
                        "eta_seconds": eta,
                    })
            except Exception:
                pass

        eff_conn_id = req_dict.get("vlm_connection_id") or req_dict.get("connection_id")
        eff_model_id = req_dict.get("vlm_model_id") or req_dict.get("model_id")
        eff_advisor = advisor
        if eff_advisor is None and not advisor_resolved and req_dict.get("enable_llm_review", True):
            eff_advisor = _resolve_optional_advisor(
                service,
                identity=identity,
                connection_id=eff_conn_id,
                model_id=eff_model_id,
            )
        vlm_caller = MultimodalVlmCaller(
            eff_advisor,
            model_id=eff_model_id,
            image_packing_mode=str(req_dict.get("image_packing_mode") or "auto"),
        )
        llm_caller = build_default_advisor_caller(eff_advisor, model_id=eff_model_id)

        result_doc = execute_placement_job_core(
            input_pack,
            {**req_dict, "_target_project_id": scope["project_id"]},
            corpus_examples=corpus,
            golden_entries=golden_entries,
            playbook=playbook,
            llm_call=llm_caller,
            vlm_caller=vlm_caller,
            on_progress=_on_progress,
        )
        result_doc["job_id"] = job_id

        with raw_db.connect() as conn:
            saved_res = save_placement_result(conn, schema, scope, job_id, result_doc, actor)
            update_job_metadata(conn, schema, job_id, {
                "status": "completed",
                "progress_stage": "completed",
                "progress_pct": 100,
                "completed_at": datetime.now(timezone.utc).isoformat(),
                "result_artifact_id": saved_res["artifact_id"],
                "candidate_count": len(result_doc.get("candidates") or []),
                "recommended_candidate_id": (result_doc.get("llm_review_summary") or {}).get("recommended_candidate_id"),
            })
        return result_doc
    except Exception as exc:
        _LOG.exception("Auto-placement execution failed for job %s", job_id)
        try:
            with raw_db.connect() as conn:
                update_job_metadata(conn, schema, job_id, {
                    "status": "failed",
                    "progress_stage": "failed",
                    "error_code": type(exc).__name__,
                    "error_message": str(exc)[:400],
                })
        except Exception:
            pass
        raise
    finally:
        _LOCAL_JOB_SEMAPHORE.release()


def submit_auto_placement_job(
    service: Any,
    fp_version_id: UUID,
    body: AutoPlacementRequest,
    actor: str,
    *,
    identity: Any | None = None,
    advisor: Any | None = None,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    req_dict = body.model_dump(mode="python")
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=True)
        allowed_ids = _authorized_project_ids(service, conn, write=False)
        if allowed_ids is not None:
            req_dict["allowed_golden_project_ids"] = sorted(allowed_ids)
        job = enqueue_placement_job(conn, schema, fp_row, req_dict, actor)

    # Resolve VLM/LLM advisor synchronously while the request identity is still live.
    eff_advisor = advisor
    if eff_advisor is None and req_dict.get("enable_llm_review", True):
        eff_conn_id = req_dict.get("vlm_connection_id") or req_dict.get("connection_id")
        eff_model_id = req_dict.get("vlm_model_id") or req_dict.get("model_id")
        eff_advisor = _resolve_optional_advisor(
            service,
            identity=identity,
            connection_id=eff_conn_id,
            model_id=eff_model_id,
        )

    job_id = str(job["job_id"])
    if body.run_inline:
        result_doc = _run_job_body(
            service,
            fp_version_id,
            job_id,
            req_dict,
            actor,
            advisor=eff_advisor,
            fp_row=fp_row,
            allowed_project_ids=allowed_ids,
            advisor_resolved=True,
        )
        return {
            **job,
            "status": "completed",
            "progress_stage": "completed",
            "progress_pct": 100,
            "result": result_doc,
        }

    # Execute asynchronously on bounded 2-slot worker pool using pre-authorized scope & advisor
    t = threading.Thread(
        target=_run_job_body,
        args=(service, fp_version_id, job_id, req_dict, actor),
        kwargs={
            "advisor": eff_advisor,
            "fp_row": fp_row,
            "allowed_project_ids": allowed_ids,
            "advisor_resolved": True,
        },
        daemon=True,
        name=f"auto-place-{job_id[:8]}",
    )
    t.start()
    return job


def list_auto_placement_jobs(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=False)
        jobs = list_jobs_for_version(conn, schema, fp_row)
        return {"jobs": jobs}


def _authorize_artifact_project(
    service: Any,
    conn: Any,
    *,
    fp_version_id: str | None = None,
    area_project_id: str | None = None,
    write: bool = False,
) -> None:
    """Fail-closed project authorization for artifact-backed job/decision endpoints."""
    if fp_version_id:
        service.authorize_fp_version(conn, fp_version_id, write=write)
        return
    if area_project_id:
        proj = service.db.record(conn, UUID(str(area_project_id)), kind="project")
        service.authorize(conn, proj, write=write)
        return
    raise DomainError("Project scope could not be authorized.", code="forbidden", status_code=403)


def get_auto_placement_job(service: Any, job_id: str) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        job = get_job_with_result(conn, schema, job_id)
        if job is None:
            raise DomainError("Auto-placement job not found.", code="job_not_found", status_code=404)
        _authorize_artifact_project(
            service,
            conn,
            fp_version_id=job.get("fp_version_id"),
            area_project_id=job.get("area_project_id"),
            write=False,
        )
        return job


def cancel_auto_placement_job(service: Any, job_id: str, actor: str) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        job = get_job_with_result(conn, schema, job_id)
        if job is None:
            raise DomainError("Auto-placement job not found.", code="job_not_found", status_code=404)
        _authorize_artifact_project(
            service,
            conn,
            fp_version_id=job.get("fp_version_id"),
            area_project_id=job.get("area_project_id"),
            write=True,
        )
        meta = update_job_metadata(conn, schema, job_id, {
            "status": "cancelled",
            "progress_stage": "cancelled",
            "cancelled_by": actor,
        })
        return {"job_id": job_id, "status": "cancelled", "metadata": meta}


def save_auto_placement_decision(
    service: Any,
    fp_version_id: UUID,
    body: SaveAutoPlacementDecisionInput,
    actor: str,
) -> dict[str, Any]:
    from oa.floorplan.service import SavePlacementProposalInput, save_proposal

    proposal_id = body.proposal_id
    proposal_out = None
    if body.create_proposal and body.overrides:
        prop_in = SavePlacementProposalInput(
            title=body.title,
            note=body.approval_reason[:4000],
            overrides=body.overrides,
            proposal_id=UUID(proposal_id) if proposal_id else None,
        )
        proposal_out = save_proposal(service, fp_version_id, prop_in, actor)
        proposal_id = str(proposal_out["id"])

    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=True)
        decision_doc = {
            "decision_id": str(uuid4()),
            "job_id": body.job_id,
            "selected_candidate_id": body.selected_candidate_id,
            "proposal_id": proposal_id,
            "top_plan_id": body.top_plan_id,
            "title": body.title,
            "human_edits": body.human_edits,
            "approval_reason": body.approval_reason,
            "applicability_conditions": body.applicability_conditions,
            "is_corpus_enabled": body.is_corpus_enabled,
            "pnr_feedback": body.pnr_feedback.model_dump(mode="python") if body.pnr_feedback else None,
        }
        saved = save_human_decision(conn, schema, fp_row, decision_doc, actor)
        if proposal_out is not None:
            saved["proposal"] = proposal_out
        return saved


def record_auto_placement_pnr_feedback(
    service: Any,
    decision_id: str,
    body: PnrFeedbackModel,
    actor: str,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        scope = get_decision_scope(conn, schema, decision_id)
        if scope is None:
            raise DomainError("Placement decision not found.", code="decision_not_found", status_code=404)
        _authorize_artifact_project(
            service,
            conn,
            fp_version_id=scope.get("fp_version_id"),
            area_project_id=scope.get("area_project_id"),
            write=True,
        )
        return record_decision_pnr_feedback(conn, schema, decision_id, body.model_dump(mode="python"))


def list_auto_placement_decisions(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=False)
        return {"decisions": list_decisions_for_version(conn, schema, fp_row)}


def run_top_auto_partition(
    service: Any,
    project_id: UUID,
    body: TopAutoPartitionInput,
    actor: str,
    *,
    identity: Any | None = None,
    advisor: Any | None = None,
) -> dict[str, Any]:
    """Run Rust TritonPart + RPolyPlan/PARSAC + WISP Top Partitioning & L-Shape Shaping from TOP workspace."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=False)
        input_pack = None
        if body.base_fp_version_id is not None:
            fp_row = service.db.record(conn, body.base_fp_version_id, kind="fp_version")
            if fp_row["project_id"] != project_id:
                raise DomainError("Base floorplan version does not belong to project.", code="scope_mismatch", status_code=422)
            input_pack = _load_input_pack_or_synthesize(service, conn, schema, fp_row, {"ignore_existing_cells": True})

        corpus = list_corpus_examples(conn, schema, project_id=str(project_id), limit=5)

    if input_pack is None:
        # Synthesize 7-domain input pack directly from TOP planning canvas sub-blocks & bus links
        std_groups = []
        for idx, sb in enumerate(body.subblocks):
            name = str(sb.get("name") or sb.get("inst_name") or f"subblock_{idx}")
            w = float(sb.get("width_um") or sb.get("width") or 150.0)
            h = float(sb.get("height_um") or sb.get("height") or 150.0)
            area = max(100.0, float(sb.get("area_um2") or (w * h * body.target_util)))
            std_groups.append({
                "hier_name": name,
                "parent_hier": "(top)",
                "std_cell_count": int(area / 2.0),
                "ff_count": int(area / 12.0),
                "total_std_area_um2": area,
                "pin_count": int(sb.get("pin_count") or 64),
            })
        hyperedges = []
        for idx, bl in enumerate(body.bus_links):
            src = str(bl.get("src_block") or bl.get("src_inst") or bl.get("src") or "")
            dst = str(bl.get("dst_block") or bl.get("dst_inst") or bl.get("dst") or "")
            if src and dst and src != dst:
                hyperedges.append({
                    "net_id": f"top_bus_{idx}",
                    "weight": float(max(1, int(bl.get("bit_width") or bl.get("width") or 32))),
                    "timing_weight": 1.0,
                    "is_virtual_ff_hop": False,
                    "ff_hops": 0,
                    "nodes": [f"sc:{src}", f"sc:{dst}"],
                })
        w = float(body.die_width_um)
        h = float(body.die_height_um)
        input_pack = build_auto_placement_input({
            "design_name": f"top_{str(project_id)[:8]}",
            "canvas": {
                "die_bbox": [0.0, 0.0, w, h],
                "die_polygon": [[0.0, 0.0], [w, 0.0], [w, h], [0.0, h]],
                "core_bbox": [0.0, 0.0, w, h],
                "core_polygon": [[0.0, 0.0], [w, 0.0], [w, h], [0.0, h]],
            },
            "std_cell_groups": std_groups,
            "existing_hyperedges": hyperedges,
            "ignore_existing_cells": True,
        })

    req_dict = {
        "mode": "top_partition",
        "ignore_existing_cells": True,
        "target_subblock_count": body.target_subblock_count or max(2, min(8, len(body.subblocks) or 4)),
        "target_util": body.target_util,
        "channel_um": body.channel_um,
        "wisp_alpha": body.wisp_alpha,
        "wisp_beta": body.wisp_beta,
        "candidate_count": body.candidate_count,
        "guidance_constraints": body.guidance_constraints,
        "enable_llm_review": body.enable_llm_review,
        "model_id": body.model_id,
        "connection_id": body.connection_id,
    }
    eff_advisor = advisor
    if eff_advisor is None and body.enable_llm_review:
        eff_advisor = _resolve_optional_advisor(
            service,
            identity=identity,
            connection_id=body.connection_id,
            model_id=body.model_id,
        )
    llm_caller = build_default_advisor_caller(eff_advisor, model_id=body.model_id)
    return execute_placement_job_core(
        input_pack,
        req_dict,
        corpus_examples=corpus,
        llm_call=llm_caller,
    )


def get_golden_pool_summary(
    service: Any,
    *,
    project_filter: str | None = None,
    prefer_project_id: str | None = None,
) -> dict[str, Any]:
    """Return authorized Golden FP pool, cached Team Playbook, and latest Leave-One-Out report (D8/D9)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        allowed_ids = _authorized_project_ids(service, conn, write=False)
        goldens = list_golden_fp_profiles(
            conn,
            schema,
            project_filter=project_filter,
            prefer_project_id=prefer_project_id,
            allowed_project_ids=allowed_ids,
            include_full_pack=False,
            limit=30,
        )
        playbook = load_latest_golden_playbook(
            conn,
            schema,
            allowed_project_ids=allowed_ids,
            project_filter=project_filter,
        )
        loo_report = load_latest_golden_loo_report(
            conn,
            schema,
            allowed_project_ids=allowed_ids,
            project_filter=project_filter,
        )
    return {
        "golden_fps": [
            {
                "golden_id": g["golden_id"],
                "fp_version_id": g["fp_version_id"],
                "project_id": g["project_id"],
                "block_id": g["block_id"],
                "design_name": g["design_name"],
                "note": g["note"],
                "registered_by": g["registered_by"],
                "registered_at": g["registered_at"],
                "analog_ip_count": g["analog_ip_count"],
                "sram_count": g["sram_count"],
                "bank_count": g["bank_count"],
                "quality_score": g["quality_score"],
                "congestion_peak_pct": g["congestion_peak_pct"],
                "median_abut_gap_um": (g.get("profile") or {}).get("median_abut_gap_um"),
                "median_pin_channel_um": (g.get("profile") or {}).get("median_pin_channel_um"),
                "diagnostic_png_data_uri": g.get("diagnostic_png_data_uri"),
            }
            for g in goldens
        ],
        "playbook": playbook,
        "loo_report": loo_report,
    }


def register_version_as_golden_fp(
    service: Any,
    fp_version_id: UUID,
    body: RegisterGoldenFpInput,
    actor: str,
) -> dict[str, Any]:
    """Register or unregister a Floorplan version in the Golden-10 pool (immediate Rust pattern extraction + PNG)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = service.authorize_fp_version(conn, fp_version_id, write=True)
        if not body.enabled:
            res = unregister_golden_fp_profile(conn, schema, str(fp_version_id))
            return {"enabled": False, **res}

        from oa.floorplan.service import _load_master_scene

        scene = _load_master_scene(conn, schema, fp_row)
        full_pack = _load_input_pack_or_synthesize(
            service,
            conn,
            schema,
            fp_row,
            {"ignore_existing_cells": False},
            force_preserve_coords=True,
        )
        cong_sum = _extract_optional_congestion_summary(conn, schema, fp_row, scene)
        profile = extract_golden_fp_profile(full_pack, congestion_summary=cong_sum)
        diag_uri = None
        if isinstance(profile.get("diagnostic_render_spec"), dict):
            sp = dict(profile["diagnostic_render_spec"])
            sp["width"] = 640
            sp["height"] = 640
            diag_uri = _png_bytes_to_data_uri(render_floorplan_diagnostic_png(sp))

        saved = save_golden_fp_profile(
            conn,
            schema,
            fp_row,
            profile,
            input_pack=full_pack,
            diagnostic_png_data_uri=diag_uri,
            note=body.note,
            actor=actor,
        )
        return {"enabled": True, **saved}


def run_golden_playbook_and_loo(
    service: Any,
    body: BuildPlaybookLooInput,
    actor: str,
    *,
    identity: Any | None = None,
    advisor: Any | None = None,
) -> dict[str, Any]:
    """1-click VLM Team Playbook induction + Leave-One-Out verification across authorized Golden FPs (D4/D8)."""
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        writable_ids = _authorized_project_ids(service, conn, write=True)
        if writable_ids is not None and not writable_ids:
            raise DomainError("Write permission is required to rebuild Golden Playbook & LOO.", code="forbidden", status_code=403)
        if body.project_filter and writable_ids is not None and body.project_filter not in writable_ids:
            raise DomainError("Write permission is required for the requested project.", code="forbidden", status_code=403)
        goldens = list_golden_fp_profiles(
            conn,
            schema,
            project_filter=body.project_filter,
            allowed_project_ids=writable_ids,
            include_full_pack=True,
            limit=20,
        )
    if not goldens:
        raise DomainError("등록된 Golden FP가 없습니다. 먼저 1개 이상의 FP를 Golden으로 등록해 주세요.", code="no_golden_fps", status_code=400)

    eff_advisor = advisor
    if eff_advisor is None and body.enable_vlm:
        eff_advisor = _resolve_optional_advisor(
            service,
            identity=identity,
            connection_id=body.vlm_connection_id,
            model_id=body.vlm_model_id,
        )
    vlm_caller = MultimodalVlmCaller(
        eff_advisor,
        model_id=body.vlm_model_id,
        image_packing_mode=body.image_packing_mode,
    ) if body.enable_vlm else None

    playbook, loo_report = induce_team_playbook_and_run_loo(
        goldens,
        vlm_caller=vlm_caller,
    )
    source_project_ids = sorted({str(g.get("project_id")) for g in goldens if g.get("project_id")})
    scope_key = (
        sha256(",".join(source_project_ids).encode("utf-8")).hexdigest()[:12]
        if (writable_ids is not None or body.project_filter) and source_project_ids
        else None
    )
    first_scope = {
        "project_id": goldens[0].get("project_id") or "global",
        "block_id": goldens[0].get("block_id") or "global",
        "version_id": goldens[0].get("fp_version_id"),
        "design_stage": "floorplan",
        "tool_name": "design_atlas_floorplan",
    }
    with service.db.connect() as conn:
        saved_pb = save_golden_playbook(
            conn,
            schema,
            first_scope,
            playbook,
            actor,
            source_project_ids=source_project_ids,
            scope_key=scope_key,
        )
        saved_loo = save_golden_loo_report(
            conn,
            schema,
            first_scope,
            loo_report,
            actor,
            source_project_ids=source_project_ids,
        )
    return {
        "playbook": saved_pb["playbook"],
        "playbook_artifact_id": saved_pb["artifact_id"],
        "loo_report": saved_loo["report"],
        "loo_artifact_id": saved_loo["artifact_id"],
    }
