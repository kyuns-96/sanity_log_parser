"""OA Floorplan service layer for Top Partitioning & Macro Placement Automation (Phases 3-4)."""
from __future__ import annotations

from datetime import datetime, timezone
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
    evaluate_placement_metrics,
    synthesize_input_pack_from_scene,
)
from common.floorplan.models import MacroOverride
from oa.floorplan.auto_placement_store import (
    MAX_CONCURRENT_PLACEMENT_JOBS,
    claim_specific_placement_job,
    enqueue_placement_job,
    get_decision_scope,
    get_input_pack_status,
    get_job_with_result,
    list_corpus_examples,
    list_decisions_for_version,
    list_jobs_for_version,
    load_input_pack_for_version,
    record_decision_pnr_feedback,
    save_human_decision,
    save_placement_result,
    update_job_metadata,
)
from oa.floorplan.auto_placement_worker import (
    build_default_advisor_caller,
    execute_placement_job_core,
)

_LOG = logging.getLogger(__name__)
# Hard server-side concurrency cap (1-2 placement jobs simultaneously on 4-CPU / 8GB RAM host)
_LOCAL_JOB_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_PLACEMENT_JOBS)


class EvaluateLivePlacementInput(BaseModel):
    model_config = ConfigDict(extra="ignore")
    placements: list[dict[str, Any]] = Field(default_factory=list, max_length=4000)
    request: AutoPlacementRequest = Field(default_factory=AutoPlacementRequest)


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


def _resolve_optional_advisor(
    service: Any,
    *,
    connection_id: str | None = None,
    model_id: str | None = None,
) -> Any | None:
    """Best-effort resolution of OA configured LLM advisor; returns None when unconfigured."""
    try:
        from common.sanity_db import Database as HostDatabase
        from oa.sanity_ai_connections import resolve_oa_direct_advisor

        with HostDatabase("oa") as hdb:
            return resolve_oa_direct_advisor(hdb, connection_id=connection_id, model_id=model_id)
    except Exception:
        return None


def _load_input_pack_or_synthesize(
    service: Any,
    conn: Any,
    schema: str,
    fp_row: dict[str, Any],
    req_dict: dict[str, Any],
) -> dict[str, Any]:
    from oa.floorplan.service import _load_master_scene

    input_pack, _ = load_input_pack_for_version(conn, schema, fp_row)
    if input_pack is not None:
        return input_pack
    scene = _load_master_scene(conn, schema, fp_row)
    locked_names = [
        str(m.get("inst_name"))
        for m in (req_dict.get("locked_macros") or [])
        if isinstance(m, dict) and m.get("inst_name")
    ]
    return synthesize_input_pack_from_scene(
        scene,
        locked_macro_names=locked_names,
        ignore_existing_cells=bool(req_dict.get("ignore_existing_cells", True)),
    )


def get_auto_placement_input_status(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        return get_input_pack_status(conn, schema, fp_row)


def _run_job_body(
    service: Any,
    fp_version_id: UUID,
    job_id: str,
    req_dict: dict[str, Any],
    actor: str,
    *,
    advisor: Any | None = None,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    acquired = _LOCAL_JOB_SEMAPHORE.acquire(timeout=300)
    if not acquired:
        with service.db.connect() as conn:
            update_job_metadata(conn, schema, job_id, {
                "status": "failed",
                "progress_stage": "queue_timeout",
                "error_code": "QUEUE_BUSY",
                "error_message": "Auto-placement worker pool is busy (max 2 concurrent jobs).",
            })
        raise DomainError("Auto-placement worker pool is busy.", code="queue_busy", status_code=503)

    try:
        with service.db.connect() as conn:
            if not claim_specific_placement_job(conn, schema, job_id, "oa-inline-worker"):
                return {}
            fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
            input_pack = _load_input_pack_or_synthesize(service, conn, schema, fp_row, req_dict)
            p = fp_row.get("payload") or {}
            scope = {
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
            corpus = list_corpus_examples(
                conn,
                schema,
                project_id=scope["project_id"],
                block_id=scope["block_id"],
                limit=5,
            )

        def _on_progress(stage: str, pct: int, done_calls: int, eta: float | None) -> None:
            try:
                with service.db.connect() as pconn:
                    update_job_metadata(pconn, schema, job_id, {
                        "status": "reviewing" if ("llm" in stage or "gwtw" in stage) else "running",
                        "progress_stage": stage,
                        "progress_pct": pct,
                        "completed_calls": done_calls,
                        "eta_seconds": eta,
                    })
            except Exception:
                pass

        eff_advisor = advisor
        if eff_advisor is None and req_dict.get("enable_llm_review"):
            eff_advisor = _resolve_optional_advisor(
                service,
                connection_id=req_dict.get("connection_id"),
                model_id=req_dict.get("model_id"),
            )
        llm_caller = build_default_advisor_caller(eff_advisor, model_id=req_dict.get("model_id"))

        result_doc = execute_placement_job_core(
            input_pack,
            req_dict,
            corpus_examples=corpus,
            llm_call=llm_caller,
            on_progress=_on_progress,
        )
        result_doc["job_id"] = job_id

        with service.db.connect() as conn:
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
            with service.db.connect() as conn:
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
    advisor: Any | None = None,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    req_dict = body.model_dump(mode="python")
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
        job = enqueue_placement_job(conn, schema, fp_row, req_dict, actor)

    job_id = str(job["job_id"])
    if body.run_inline:
        result_doc = _run_job_body(service, fp_version_id, job_id, req_dict, actor, advisor=advisor)
        return {
            **job,
            "status": "completed",
            "progress_stage": "completed",
            "progress_pct": 100,
            "result": result_doc,
        }

    # Execute asynchronously on bounded 2-slot worker pool so HTTP returns immediately without blocking UI
    t = threading.Thread(
        target=_run_job_body,
        args=(service, fp_version_id, job_id, req_dict, actor),
        kwargs={"advisor": advisor},
        daemon=True,
        name=f"auto-place-{job_id[:8]}",
    )
    t.start()
    return job


def list_auto_placement_jobs(service: Any, fp_version_id: UUID) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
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
        fp_row = service.db.record(conn, UUID(str(fp_version_id)), kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=write)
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


def evaluate_auto_placement_live(
    service: Any,
    fp_version_id: UUID,
    body: EvaluateLivePlacementInput,
) -> dict[str, Any]:
    schema = service.db.raw.settings.db_schema
    req_dict = body.request.model_dump(mode="python")
    with service.db.connect() as conn:
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        input_pack = _load_input_pack_or_synthesize(service, conn, schema, fp_row, req_dict)
    return evaluate_placement_metrics(input_pack, body.placements, req_dict)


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
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=True)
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
        fp_row = service.db.record(conn, fp_version_id, kind="fp_version")
        proj = service.db.record(conn, fp_row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        return {"decisions": list_decisions_for_version(conn, schema, fp_row)}


def run_top_auto_partition(
    service: Any,
    project_id: UUID,
    body: TopAutoPartitionInput,
    actor: str,
    *,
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
