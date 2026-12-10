"""Production SSO workbench routes on the caller's authorized transaction.

Only the durable AI job endpoint proposes model results. Synthetic login,
reference-engine proposals and legacy whole-report judgments are not mounted.
"""
from __future__ import annotations

from contextlib import nullcontext
from dataclasses import dataclass
import tempfile
from typing import Annotated, Literal
from uuid import UUID, uuid5
import zlib

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt

from common.sanity_clustering import check
from common.sanity_common import ReviewError
from common.sanity_ai_knowledge import shared_case_views
from oa.sanity_production_workspace import ProductionWorkspaceStore
from oa.sanity_workspace_clustering import WorkspaceClusteringStore
from oa.sanity_workspace_group_review import WorkspaceGroupReviewStore
from oa.sanity_workspace_pipeline import WorkspacePipelineStore, compact_review, event_brief
from oa.sanity_workspace import submissions
from oa.workspace_schemas import (
    BatchGroupAIProposal, BulkAdoptReviews, BulkEvidenceChoice, BulkSaveReviews,
    ClusterChange, ClusterEdit, CodexProposal, GroupReviewChange, ID,
    MoveMatchingOperation, PorChange, RationaleChange,
    build_rationale_operation, raw_report_source_response,
)


class AIProposal(CodexProposal):
    model_id: Annotated[str, Field(min_length=1, max_length=200)] | None = None
    connection_id: UUID | None = None


class GroupAIProposal(AIProposal):
    expected_cluster_revision: Annotated[StrictInt, Field(ge=1)]


class AIResume(BaseModel):
    model_config = ConfigDict(extra='forbid')
    request_id: UUID


class AIDeleteJob(BaseModel):
    model_config = ConfigDict(extra='forbid')


class RemoveWorkspaceData(BaseModel):
    model_config = ConfigDict(extra='forbid')
    request_id: UUID
    snapshot_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')


class EvidenceChoice(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: StrictBool
    expected_revision: Annotated[StrictInt, Field(ge=0,lt=9999999999)]
    binding_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    request_id: UUID


class AIRetryUnknown(AIResume):
    expected_event_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    expected_step_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    acknowledge_duplicate: StrictBool


class IntakeDecision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    decision: Literal['CONFIRM','REJECT']
    expected_revision: Annotated[StrictInt, Field(ge=0)]
    request_id: UUID
    reason: str = Field(min_length=1,max_length=2000)
    content_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    manifest_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    scope_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    confirmed_scope: StrictBool


@dataclass(frozen=True)
class WorkbenchScope:
    user_id: str
    ws: ProductionWorkspaceStore

    @property
    def db(self):
        return self.ws.db


def jobs(scope):
    # No model invocation is performed by this service's enqueue/capability.
    from oa.sanity_ai_jobs import AIJobService
    return AIJobService(scope.db, scope.ws)


def create_workbench_router(authorized_actor):
    router = APIRouter(prefix="/api/workbench")
    report_path = "/blocks/{block_id}/versions/{version_id}/reports/{report_id}"

    def workspace(actor=Depends(authorized_actor)):
        access = getattr(actor, "access", None)
        check(getattr(actor, "auth_method", None) == "sso" and access is not None,
              "FORBIDDEN", "The production workbench requires an authorized SSO identity")
        return WorkbenchScope(actor.user_id, ProductionWorkspaceStore(access.db, access))

    @router.get("/session")
    def session(scope=Depends(workspace)):
        return {"user": scope.ws.user(scope.user_id), "csrf": "", "expires_at": "",
                "environment": "PRODUCTION_SSO", "is_admin": scope.ws.authorization.is_admin(scope.user_id)}

    @router.get("/overview")
    def overview(scope=Depends(workspace)):
        return scope.ws.overview(scope.user_id)

    @router.get("/ai/jobs")
    def ai_jobs(scope=Depends(workspace)):
        from oa.sanity_ai_monitor import Monitor
        return Monitor(jobs(scope)).items(scope.user_id)

    @router.post("/ai/jobs/{job_id}/cancel")
    def cancel_ai_job(job_id: UUID,scope=Depends(workspace)):
        return jobs(scope).cancel(scope.user_id,str(job_id))

    @router.post("/ai/jobs/{job_id}/resume",status_code=202)
    def resume_ai_job(job_id: UUID,body: AIResume,scope=Depends(workspace)):
        return jobs(scope).resume(scope.user_id,str(job_id),body.request_id)

    @router.post("/ai/jobs/{job_id}/retry-unknown",status_code=202)
    def retry_unknown_ai_job(job_id: UUID,body: AIRetryUnknown,scope=Depends(workspace)):
        check(body.acknowledge_duplicate is True, "AI_UNKNOWN_CONFIRM_REQUIRED")
        return jobs(scope).retry_unknown(scope.user_id,str(job_id),body.request_id,
            body.expected_event_sha256,body.expected_step_sha256,body.acknowledge_duplicate)

    @router.post("/ai/jobs/{job_id}/delete")
    def delete_ai_job(job_id: UUID, body: AIDeleteJob, scope=Depends(workspace)):
        return jobs(scope).delete(scope.user_id, str(job_id))

    @router.get("/blocks/{block_id}/versions")
    def versions(block_id: ID, scope=Depends(workspace)):
        return scope.ws.versions(scope.user_id, block_id)

    @router.get("/blocks/{block_id}/submissions")
    def submission_list(block_id: ID, offset: Annotated[int, Query(ge=0)] = 0,
                        limit: Annotated[int, Query(ge=1, le=100)] = 25, scope=Depends(workspace)):
        return submissions(scope.db, scope.user_id, block_id, offset=offset, limit=limit, workspace=scope.ws)

    @router.get("/blocks/{block_id}/history")
    def history(block_id: ID, scope=Depends(workspace)):
        return scope.ws.history(scope.user_id, block_id)

    @router.get('/blocks/{block_id}/intake')
    def intake_list(block_id: ID, offset: Annotated[int,Query(ge=0)]=0,
                    limit: Annotated[int,Query(ge=1,le=100)]=25, scope=Depends(workspace)):
        from oa.sanity_submission_intake import SubmissionIntake
        return SubmissionIntake(scope.ws).list(scope.user_id,block_id,offset=offset,limit=limit)

    @router.get('/blocks/{block_id}/intake/{sid}')
    def intake_detail(block_id: ID, sid: UUID, offset: Annotated[int,Query(ge=0)]=0,
                      limit: Annotated[int,Query(ge=1,le=100)]=50, scope=Depends(workspace)):
        from oa.sanity_submission_intake import SubmissionIntake
        return SubmissionIntake(scope.ws).detail(scope.user_id,block_id,str(sid),offset=offset,limit=limit)

    @router.post('/blocks/{block_id}/intake/{sid}')
    def intake_decide(block_id: ID, sid: UUID, body: IntakeDecision, scope=Depends(workspace)):
        from oa.sanity_submission_intake import SubmissionIntake
        return SubmissionIntake(scope.ws).decide(scope.user_id,block_id,str(sid),**body.model_dump())

    @router.get("/blocks/{block_id}/por")
    def current_por(block_id: ID, scope=Depends(workspace)):
        scope.ws.access(scope.user_id, block_id)
        return scope.ws.por(block_id)

    @router.post("/blocks/{block_id}/por")
    def por(block_id: ID, body: PorChange, scope=Depends(workspace)):
        return scope.ws.assign_por(scope.user_id, block_id, body.version_id,
                                   body.expected_revision, body.request_id, body.reason)

    @router.get("/blocks/{block_id}/versions/{version_id}/reports")
    def reports(block_id: ID, version_id: ID, eco: Annotated[str | None, Query(max_length=100)] = None,
                item_id: Annotated[str | None, Query(max_length=200)] = None,
                family: Annotated[str | None, Query(pattern=r"^(GCA|VCLP|SPYGLASS)$")] = None,
                status: Annotated[str | None, Query(pattern=r"^(PASS|FAIL|UNKNOWN|MISSING)$")] = None,
                search: Annotated[str, Query(max_length=100)] = "", offset: Annotated[int, Query(ge=0)] = 0,
                limit: Annotated[int, Query(ge=1, le=100)] = 25, include_history: bool = False,
                scope=Depends(workspace)):
        return scope.ws.reports(scope.user_id, block_id, version_id, eco=eco, item_id=item_id,
                                family=family, status=status, search=search, offset=offset,
                                limit=limit, include_history=include_history)

    @router.get(report_path)
    def report(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        return scope.ws.report(scope.user_id, block_id, version_id, report_id, hydrate_source=False)

    @router.get('/blocks/{block_id}/versions/{version_id}/delete-preview')
    def version_delete_preview(block_id: ID, version_id: ID, scope=Depends(workspace)):
        from oa.sanity_workspace_removal import Removal
        return Removal(scope.ws).preview(scope.user_id,block_id,version_id)

    @router.post('/blocks/{block_id}/versions/{version_id}/delete')
    def delete_version(block_id: ID, version_id: ID, body: RemoveWorkspaceData, scope=Depends(workspace)):
        from oa.sanity_workspace_removal import Removal
        return Removal(scope.ws).delete(scope.user_id,block_id,version_id,**body.model_dump())

    @router.get(report_path+'/delete-preview')
    def report_delete_preview(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        from oa.sanity_workspace_removal import Removal
        return Removal(scope.ws).preview(scope.user_id,block_id,version_id,report_id)

    @router.post(report_path+'/delete')
    def delete_report(block_id: ID, version_id: ID, report_id: ID, body: RemoveWorkspaceData, scope=Depends(workspace)):
        from oa.sanity_workspace_removal import Removal
        return Removal(scope.ws).delete(scope.user_id,block_id,version_id,report_id=report_id,**body.model_dump())

    @router.get(report_path + "/source")
    def source(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        value = scope.ws.report(scope.user_id, block_id, version_id, report_id, hydrate_source=False)
        return raw_report_source_response(value, report_id)

    @router.get(report_path + "/preserved/{source_id}")
    def preserved_text(block_id: ID, version_id: ID, report_id: ID, source_id: ID,
                       request: Request,
                       offset: Annotated[int, Query(ge=0)] = 0,
                       limit: Annotated[int, Query(ge=1, le=20)] = 10, download: bool = False,
                       scope=Depends(workspace)):
        from oa.sanity_preserved_text import iter_segments, read_page
        report = scope.ws.report(scope.user_id, block_id, version_id, report_id, hydrate_source=False)
        if download:
            accept_enc = (request.headers.get("accept-encoding") or "").lower()
            base_headers = {
                'Content-Disposition': 'attachment; filename="preserved-masked.txt"',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'private, no-store',
                'Vary': 'Accept-Encoding',
            }
            # Stream part-by-part (~8 MiB in flight) into gzip or spooled temp file before DB transaction exits.
            if "gzip" in accept_enc:
                comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS)
                buf = bytearray()
                for seg in iter_segments(scope.db, report, source_id):
                    chunk = comp.compress(seg['text'].encode('utf-8'))
                    if chunk:
                        buf.extend(chunk)
                tail = comp.flush()
                if tail:
                    buf.extend(tail)
                return Response(
                    bytes(buf),
                    media_type='text/plain; charset=utf-8',
                    headers={**base_headers, 'Content-Encoding': 'gzip'},
                )
            spool = tempfile.SpooledTemporaryFile(max_size=4 * 1024 * 1024)
            try:
                for seg in iter_segments(scope.db, report, source_id):
                    spool.write(seg['text'].encode('utf-8'))
                spool.seek(0)
            except BaseException:
                spool.close()
                raise

            def _iter_spool():
                try:
                    while True:
                        blk = spool.read(65536)
                        if not blk:
                            break
                        yield blk
                finally:
                    spool.close()

            return StreamingResponse(_iter_spool(), media_type='text/plain', headers=base_headers)
        file, items, total = read_page(scope.db, report, source_id, offset=offset, limit=limit)
        return {'source': file, 'items': items, 'total': total,
                'offset': offset, 'limit': limit, 'complete': True, 'masked': True}

    @router.get(report_path + "/clustering")
    def clustering_detail(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        value = WorkspaceClusteringStore(scope.db, ws=scope.ws).view(scope.user_id, block_id, version_id, report_id)
        value["ai"] = jobs(scope).capability(scope.user_id, block_id, version_id, report_id)
        value["corporate_ai_connected"] = value["ai"]["enabled"]
        return value

    @router.post(report_path + "/clustering")
    def clustering_change(block_id: ID, version_id: ID, report_id: ID, body: ClusterChange,
                          compact: bool = False, scope=Depends(workspace)):
        value = WorkspaceClusteringStore(scope.db, ws=scope.ws).change(
            scope.user_id, block_id, version_id, report_id, **body.model_dump())
        return event_brief(value) if compact else shared_case_views(value)

    @router.get(report_path + "/workbench")
    def workbench(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        value = WorkspacePipelineStore(scope.db, ws=scope.ws).view_paged(scope.user_id, block_id, version_id, report_id)
        value["ai"] = jobs(scope).capability(scope.user_id, block_id, version_id, report_id)
        value["corporate_ai_connected"] = value["ai"]["enabled"]
        return value

    @router.get(report_path + "/clustering/ai")
    def cluster_ai_status(block_id: ID, version_id: ID, report_id: ID, scope=Depends(workspace)):
        return jobs(scope).capability(scope.user_id, block_id, version_id, report_id)

    @router.post(report_path + "/clustering/ai", status_code=202)
    def cluster_ai_enqueue(block_id: ID, version_id: ID, report_id: ID, body: AIProposal,
                           scope=Depends(workspace)):
        return jobs(scope).request(scope.user_id, block_id, version_id, report_id, **body.model_dump(exclude_none=True))

    @router.get(report_path + "/clustering/groups")
    def groups_page(block_id: ID, version_id: ID, report_id: ID, expected_revision: Annotated[int, Query(ge=0)],
                    offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=200)] = 25,
                    search: Annotated[str, Query(max_length=100)] = "", event_id: UUID | None = None,
                    status: Literal["", "UNREVIEWED", "PENDING", "PASS", "FAIL", "DEFER", "STALE"] = "",
                    rationale_status: Literal["", "UNRESOLVED", "MISSING", "DRAFT", "CONFIRMED", "STALE"] = "",
                    scope=Depends(workspace)):
        return WorkspacePipelineStore(scope.db, ws=scope.ws).groups_page(
            scope.user_id, block_id, version_id, report_id, expected_revision=expected_revision,
            offset=offset, limit=limit, search=search, status=status,
            event_id=str(event_id) if event_id else None, rationale_status=rationale_status)

    @router.get(report_path + "/diff")
    def report_diff(block_id: ID, version_id: ID, report_id: ID,
                    baseline_report_id: ID | None = None, scope=Depends(workspace)):
        from oa.sanity_workspace_diff import compute_diff
        return compute_diff(scope.ws, scope.user_id, block_id, version_id, report_id,
                            baseline_report_id=baseline_report_id)

    @router.get(report_path + "/clustering/records")
    def records_page(block_id: ID, version_id: ID, report_id: ID, expected_revision: Annotated[int, Query(ge=0)],
                     offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=100)] = 50,
                     search: Annotated[str, Query(max_length=100)] = "", group_id: ID | None = None,
                     event_id: UUID | None = None,
                     code: Annotated[str, Query(max_length=100)] = "",
                     mode: Annotated[str, Query(max_length=100)] = "",
                     severity: Annotated[str, Query(max_length=32)] = "",
                     check_status: Literal["", "PASS", "FAIL", "UNKNOWN"] = "",
                     diff_status: Literal["", "NEW", "CARRIED_OVER"] = "",
                     baseline_report_id: ID | None = None,
                     scope=Depends(workspace)):
        return WorkspacePipelineStore(scope.db, ws=scope.ws).records_page(
            scope.user_id, block_id, version_id, report_id, expected_revision=expected_revision,
            offset=offset, limit=limit, search=search, group_id=group_id,
            event_id=str(event_id) if event_id else None, code=code, mode=mode,
            severity=severity, check_status=check_status, diff_status=diff_status,
            baseline_report_id=baseline_report_id)

    @router.get(report_path + "/groups/{group_id}/anatomy")
    def group_anatomy_view(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                           expected_revision: Annotated[int, Query(ge=1)],
                           event_id: UUID | None = None, scope=Depends(workspace)):
        return WorkspacePipelineStore(scope.db, ws=scope.ws).group_anatomy(
            scope.user_id, block_id, version_id, report_id, group_id,
            expected_revision=expected_revision, event_id=str(event_id) if event_id else None,
        )

    @router.post(report_path + "/clustering/move-matching")
    def cluster_move_matching(block_id: ID, version_id: ID, report_id: ID, body: MoveMatchingOperation,
                              scope=Depends(workspace)):
        pipeline = WorkspacePipelineStore(scope.db, ws=scope.ws)
        matched = pipeline.matching_record_ids(
            scope.user_id, block_id, version_id, report_id, expected_revision=body.expected_revision,
            source_group_id=body.source_group_id, search=body.search, code=body.code, mode=body.mode,
            severity=body.severity, check_status=body.check_status, diff_status=body.diff_status,
            baseline_report_id=body.baseline_report_id,
            hierarchy_prefix=body.hierarchy_prefix, pattern_key=body.pattern_key,
        )
        check(bool(matched), "INVALID_REQUEST", "No records matched the current filter")
        operation: dict = {"kind": "MOVE", "record_ids": matched}
        if body.destination_id:
            operation["destination_id"] = body.destination_id
        if body.new_group_id:
            operation["new_group_id"] = body.new_group_id
        if body.label:
            operation["label"] = body.label
        result = event_brief(pipeline.change(
            scope.user_id, block_id, version_id, report_id, action="EDIT",
            expected_revision=body.expected_revision, request_id=body.request_id,
            reason=body.reason, operation=operation,
        ))
        return {**result, "moved_count": len(matched)}

    @router.get(report_path + "/clustering/history")
    def cluster_history(block_id: ID, version_id: ID, report_id: ID, offset: Annotated[int, Query(ge=0)] = 0,
                        limit: Annotated[int, Query(ge=1, le=100)] = 25, removed: bool = False, scope=Depends(workspace)):
        return WorkspacePipelineStore(scope.db, ws=scope.ws).history_page(
            scope.user_id, block_id, version_id, report_id, offset=offset, limit=limit, removed=removed)

    @router.post(report_path + "/clustering/operations")
    def cluster_edit(block_id: ID, version_id: ID, report_id: ID, body: ClusterEdit, scope=Depends(workspace)):
        return event_brief(WorkspacePipelineStore(scope.db, ws=scope.ws).change(
            scope.user_id, block_id, version_id, report_id, action="EDIT",
            operation=body.operation.model_dump(exclude_defaults=True, exclude_none=True),
            **body.model_dump(exclude={"operation"})))

    @router.get(report_path + "/groups/{group_id}/rationale")
    def group_rationale(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                        expected_revision: Annotated[int, Query(ge=1)], event_id: UUID | None = None,
                        offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=25)] = 10,
                        scope=Depends(workspace)):
        return WorkspacePipelineStore(scope.db, ws=scope.ws).rationale_detail(
            scope.user_id, block_id, version_id, report_id, group_id, expected_revision=expected_revision,
            event_id=str(event_id) if event_id else None, offset=offset, limit=limit)

    @router.get(report_path+'/groups/{group_id}/evidence/{stage}')
    def evidence_choice(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                        stage: Literal['CLUSTER','REVIEW'], scope=Depends(workspace)):
        from oa.sanity_ai_evidence_choices import EvidenceChoices
        return EvidenceChoices(scope.db,scope.ws).view(scope.user_id,block_id,version_id,report_id,group_id,stage)

    @router.post(report_path+'/groups/{group_id}/evidence/{stage}')
    def save_evidence_choice(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                             stage: Literal['CLUSTER','REVIEW'], body: EvidenceChoice, scope=Depends(workspace)):
        from oa.sanity_ai_evidence_choices import EvidenceChoices
        return EvidenceChoices(scope.db,scope.ws).save(scope.user_id,block_id,version_id,report_id,group_id,stage,
                                                     **body.model_dump())

    @router.post(report_path + "/groups/{group_id}/rationale")
    def group_rationale_save(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                            body: RationaleChange, scope=Depends(workspace)):
        operation = build_rationale_operation(group_id, body)
        return event_brief(WorkspaceClusteringStore(scope.db, ws=scope.ws).change(
            scope.user_id, block_id, version_id, report_id, action="EDIT", expected_revision=body.expected_revision,
            request_id=body.request_id, reason=body.reason, rationale_operation=operation))

    @router.get(report_path + "/groups/{group_id}/review")
    def group_review_detail(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                            compact: bool = False, scope=Depends(workspace)):
        value = WorkspaceGroupReviewStore(scope.db, group_id, ws=scope.ws).view(scope.user_id, block_id, version_id, report_id)
        value["ai"] = jobs(scope).capability(scope.user_id, block_id, version_id, report_id, group_id=group_id)
        value["corporate_ai_connected"] = value["ai"]["enabled"]
        return compact_review(value) if compact else value

    @router.post(report_path + '/evidence/bulk')
    def save_bulk_evidence_choice(block_id: ID, version_id: ID, report_id: ID,
                                  body: BulkEvidenceChoice, scope=Depends(workspace)):
        from oa.sanity_ai_evidence_choices import EvidenceChoices
        pipeline = WorkspacePipelineStore(scope.db, ws=scope.ws)
        cluster, _ = pipeline.current(report_id)
        check(cluster is not None, "CLUSTER_NOT_READY")
        targets = [g["id"] for g in cluster["groups"]]
        if body.group_ids is not None:
            wanted = set(body.group_ids)
            targets = [gid for gid in targets if gid in wanted]
        choices = EvidenceChoices(scope.db, scope.ws)
        updated, skipped = [], []
        for gid in targets:
            try:
                state = choices.view(scope.user_id, block_id, version_id, report_id, gid, body.stage)
                if not state.get("can_toggle") or state.get("active") is body.enabled:
                    skipped.append(gid)
                    continue
                req_id = str(uuid5(body.request_id, f"evidence:{body.stage}:{gid}:{int(body.enabled)}"))
                choices.save(
                    scope.user_id, block_id, version_id, report_id, gid, body.stage,
                    enabled=body.enabled, expected_revision=state["revision"],
                    binding_sha256=state["binding_sha256"], request_id=req_id,
                )
                updated.append(gid)
            except ReviewError:
                skipped.append(gid)
        return {"stage": body.stage, "enabled": body.enabled, "updated": updated, "skipped": skipped,
                "updated_count": len(updated), "skipped_count": len(skipped)}

    @router.post(report_path + "/groups/review/ai-batch", status_code=202)
    def groups_ai_batch_enqueue(block_id: ID, version_id: ID, report_id: ID,
                                body: BatchGroupAIProposal, scope=Depends(workspace)):
        pipeline = WorkspacePipelineStore(scope.db, ws=scope.ws)
        cluster, cluster_rev = pipeline.current(report_id)
        check(cluster is not None and cluster.get("confirmed"), "CLUSTER_NOT_CONFIRMED")
        check(cluster_rev == body.expected_cluster_revision, "REVISION_CONFLICT")
        decisions = pipeline.judgments(report_id)
        targets = [g for g in cluster["groups"]]
        if body.group_ids is not None:
            wanted = set(body.group_ids)
            targets = [g for g in targets if g["id"] in wanted]
        job_service = jobs(scope)
        queued, skipped, errors = [], [], []
        for grp in targets:
            gid = grp["id"]
            dec = decisions.get(gid)
            is_done = bool(dec and pipeline._decision_matches_group(dec, cluster, grp)
                           and dec["conclusion"] in ("PASS", "FAIL"))
            if body.only_unreviewed and is_done:
                skipped.append({"group_id": gid, "reason": "ALREADY_JUDGED"})
                continue
            expected_rev = dec["revision"] if dec else 0
            req_id = str(uuid5(body.request_id, f"ai-review:{gid}:{cluster_rev}:{expected_rev}"))
            kwargs: dict = {
                "expected_revision": expected_rev,
                "expected_cluster_revision": cluster_rev,
                "request_id": req_id,
                "group_id": gid,
            }
            if body.connection_id is not None:
                kwargs["connection_id"] = str(body.connection_id)
            if body.model_id is not None:
                kwargs["model_id"] = body.model_id
            try:
                job = job_service.request(scope.user_id, block_id, version_id, report_id, **kwargs)
                queued.append({"group_id": gid, "job_id": job["id"], "status": job["status"]})
            except ReviewError as exc:
                if exc.code == "AI_JOB_ACTIVE":
                    skipped.append({"group_id": gid, "reason": "AI_JOB_ACTIVE"})
                else:
                    errors.append({"group_id": gid, "code": exc.code})
        return {"queued": queued, "skipped": skipped, "errors": errors,
                "queued_count": len(queued), "skipped_count": len(skipped), "error_count": len(errors)}

    @router.post(report_path + "/groups/review/bulk-adopt")
    def groups_bulk_adopt(block_id: ID, version_id: ID, report_id: ID,
                          body: BulkAdoptReviews, scope=Depends(workspace)):
        from oa.sanity_ai_evidence_choices import EvidenceChoices
        pipeline = WorkspacePipelineStore(scope.db, ws=scope.ws)
        cluster, cluster_rev = pipeline.current(report_id)
        check(cluster is not None and cluster.get("confirmed"), "CLUSTER_NOT_CONFIRMED")
        check(cluster_rev == body.expected_cluster_revision, "REVISION_CONFLICT")
        targets = [g["id"] for g in cluster["groups"]]
        if body.group_ids is not None:
            wanted = set(body.group_ids)
            targets = [gid for gid in targets if gid in wanted]
        allowed_conclusions = set(body.conclusions)
        adopted, skipped = [], []
        choices = EvidenceChoices(scope.db, scope.ws) if body.register_evidence else None
        for gid in targets:
            store = WorkspaceGroupReviewStore(scope.db, gid, cluster_rev, ws=scope.ws)
            try:
                detail = store.view(scope.user_id, block_id, version_id, report_id)
                proposal = detail.get("proposal")
                current_ev = detail.get("current")
                if not proposal or proposal.get("stale") or proposal.get("conclusion") not in allowed_conclusions:
                    skipped.append({"group_id": gid, "reason": "NO_ELIGIBLE_PROPOSAL"})
                    continue
                if current_ev and not detail.get("stale") and current_ev.get("conclusion") in ("PASS", "FAIL"):
                    skipped.append({"group_id": gid, "reason": "ALREADY_JUDGED"})
                    continue
                rev = detail["revision"]
                req_id = str(uuid5(body.request_id, f"bulk-adopt:{gid}:{rev}:{proposal['id']}"))
                store.save(
                    scope.user_id, block_id, version_id, report_id,
                    conclusion=proposal["conclusion"], reason=proposal["reason"],
                    criteria="", conditions={}, reusable=False, compatible_versions=False,
                    expected_revision=rev, request_id=req_id, proposal_id=proposal["id"], exception=None,
                )
                if choices is not None:
                    ev_state = choices.view(scope.user_id, block_id, version_id, report_id, gid, "REVIEW")
                    if ev_state.get("can_toggle") and not ev_state.get("active"):
                        ev_req = str(uuid5(body.request_id, f"bulk-adopt-ev:{gid}:{ev_state['revision']}"))
                        choices.save(
                            scope.user_id, block_id, version_id, report_id, gid, "REVIEW",
                            enabled=True, expected_revision=ev_state["revision"],
                            binding_sha256=ev_state["binding_sha256"], request_id=ev_req,
                        )
                adopted.append({"group_id": gid, "conclusion": proposal["conclusion"]})
            except ReviewError as exc:
                skipped.append({"group_id": gid, "reason": exc.code})
        return {"adopted": adopted, "skipped": skipped,
                "adopted_count": len(adopted), "skipped_count": len(skipped)}

    @router.post(report_path + "/groups/review/bulk-save")
    def groups_bulk_save(block_id: ID, version_id: ID, report_id: ID,
                         body: BulkSaveReviews, scope=Depends(workspace)):
        """Apply one human first-judgment (conclusion + shared rationale) across multiple homogeneous groups."""
        from oa.sanity_ai_evidence_choices import EvidenceChoices
        pipeline = WorkspacePipelineStore(scope.db, ws=scope.ws)
        cluster, cluster_rev = pipeline.current(report_id)
        check(cluster is not None and cluster.get("confirmed"), "CLUSTER_NOT_CONFIRMED")
        check(cluster_rev == body.expected_cluster_revision, "REVISION_CONFLICT")
        valid_ids = {g["id"] for g in cluster["groups"]}
        saved, skipped = [], []
        choices = EvidenceChoices(scope.db, scope.ws) if (body.register_evidence and body.conclusion in ("PASS", "FAIL")) else None
        exc_payload = body.exception.model_dump() if body.exception is not None else None
        for gid in dict.fromkeys(body.group_ids):
            if gid not in valid_ids:
                skipped.append({"group_id": gid, "reason": "NOT_FOUND"})
                continue
            store = WorkspaceGroupReviewStore(scope.db, gid, cluster_rev, ws=scope.ws)
            try:
                detail = store.view(scope.user_id, block_id, version_id, report_id)
                current_ev = detail.get("current")
                if not body.overwrite_existing and current_ev and not detail.get("stale") and current_ev.get("conclusion") in ("PASS", "FAIL"):
                    skipped.append({"group_id": gid, "reason": "ALREADY_JUDGED"})
                    continue
                rev = detail["revision"]
                req_id = str(uuid5(body.request_id, f"bulk-save:{gid}:{rev}:{body.conclusion}"))
                store.save(
                    scope.user_id, block_id, version_id, report_id,
                    conclusion=body.conclusion, reason=body.reason,
                    criteria=body.criteria, conditions={},
                    reusable=body.reusable, compatible_versions=body.compatible_versions,
                    expected_revision=rev, request_id=req_id, proposal_id=None, exception=exc_payload,
                )
                if choices is not None:
                    ev_state = choices.view(scope.user_id, block_id, version_id, report_id, gid, "REVIEW")
                    if ev_state.get("can_toggle") and not ev_state.get("active"):
                        ev_req = str(uuid5(body.request_id, f"bulk-save-ev:{gid}:{ev_state['revision']}"))
                        choices.save(
                            scope.user_id, block_id, version_id, report_id, gid, "REVIEW",
                            enabled=True, expected_revision=ev_state["revision"],
                            binding_sha256=ev_state["binding_sha256"], request_id=ev_req,
                        )
                saved.append({"group_id": gid, "conclusion": body.conclusion})
            except ReviewError as exc:
                skipped.append({"group_id": gid, "reason": exc.code})
        return {"saved": saved, "skipped": skipped,
                "saved_count": len(saved), "skipped_count": len(skipped)}

    @router.post(report_path + "/groups/{group_id}/review")
    def group_review_save(block_id: ID, version_id: ID, report_id: ID, group_id: ID, body: GroupReviewChange,
                          compact: bool = False, scope=Depends(workspace)):
        value = WorkspaceGroupReviewStore(scope.db, group_id, body.expected_cluster_revision, ws=scope.ws).save(
            scope.user_id, block_id, version_id, report_id,
            **body.model_dump(exclude={"expected_cluster_revision", "register_evidence"}))
        if body.register_evidence and body.conclusion in ("PASS", "FAIL"):
            from oa.sanity_ai_evidence_choices import EvidenceChoices
            choices = EvidenceChoices(scope.db, scope.ws)
            ev_state = choices.view(scope.user_id, block_id, version_id, report_id, group_id, "REVIEW")
            if ev_state.get("can_toggle") and not ev_state.get("active"):
                ev_req = str(uuid5(body.request_id, f"save-ev:{group_id}:{ev_state['revision']}"))
                choices.save(
                    scope.user_id, block_id, version_id, report_id, group_id, "REVIEW",
                    enabled=True, expected_revision=ev_state["revision"],
                    binding_sha256=ev_state["binding_sha256"], request_id=ev_req,
                )
        return shared_case_views(compact_review(value) if compact else value)

    @router.get(report_path + "/groups/{group_id}/review/ai")
    def group_ai_status(block_id: ID, version_id: ID, report_id: ID, group_id: ID,
                        expected_cluster_revision: Annotated[int | None, Query(ge=1)] = None, scope=Depends(workspace)):
        return jobs(scope).capability(scope.user_id, block_id, version_id, report_id, group_id=group_id,
                                      expected_cluster_revision=expected_cluster_revision)

    @router.post(report_path + "/groups/{group_id}/review/ai", status_code=202)
    def group_ai_enqueue(block_id: ID, version_id: ID, report_id: ID, group_id: ID, body: GroupAIProposal,
                         scope=Depends(workspace)):
        return jobs(scope).request(scope.user_id, block_id, version_id, report_id, group_id=group_id, **body.model_dump(exclude_none=True))

    from oa.circuit.workbench_routes import register_circuit_routes

    register_circuit_routes(
        router,
        report_path=report_path,
        auth_dep=workspace,
        open_scope=lambda scope: nullcontext((scope.ws, scope.db, scope.user_id)),
        id_type=ID,
        is_sso=True,
    )

    return router
