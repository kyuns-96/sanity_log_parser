"""Authenticated OA Timing / STA FastAPI router (Zero-DDL, OA CPU/RAM lightweight)."""
from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import Response

from common.timing import TimingSpecInput
from oa.area_power.app import SafeAreaRoute, build_member_area_service, numeric_json_dumps
from oa.common_artifacts import host_db_context
from oa.timing.service import (
    TimingSdcLookupInput,
    TimingWebUploadInput,
    get_timing_version_detail,
    get_timing_workspace,
    ingest_timing_web_upload,
    lookup_timing_sdc_snippets,
    match_timing_for_floorplan,
    read_timing_artifact_binary,
    save_timing_spec,
)


def create_timing_router(authorized_dependency, authenticated_dependency=None):
    router = APIRouter(prefix="/api/timing", route_class=SafeAreaRoute)

    def json_resp(value: Any, status_code: int = 200) -> Response:
        return Response(content=numeric_json_dumps(value), status_code=status_code, media_type="application/json")

    def context(request: Request, identity=Depends(authorized_dependency, scope="function")):
        return build_member_area_service(request, identity)

    @router.get("/workspace")
    def timing_workspace_route(
        project_id: UUID = Query(...),
        block_id: UUID | None = Query(default=None),
        ctx=Depends(context),
    ):
        svc, _ = ctx
        return json_resp(get_timing_workspace(svc, project_id, block_id=block_id))

    @router.get("/match")
    def timing_match_floorplan_route(
        project_id: UUID = Query(...),
        block_id: UUID = Query(...),
        version_id: UUID | None = Query(default=None),
        net_ver: str | None = Query(default=None),
        revision: str | None = Query(default=None),
        layout: str | None = Query(default=None),
        eco_num: str | None = Query(default=None),
        design_stage: str | None = Query(default=None),
        ctx=Depends(context),
    ):
        svc, _ = ctx
        return json_resp(
            match_timing_for_floorplan(
                svc,
                project_id,
                block_id,
                version_id=version_id,
                net_ver=net_ver,
                revision=revision,
                layout=layout,
                eco_num=eco_num,
                design_stage=design_stage,
            )
        )

    @router.get("/versions/{tm_summary_id}")
    def timing_version_detail_route(tm_summary_id: UUID, ctx=Depends(context)):
        svc, _ = ctx
        return json_resp(get_timing_version_detail(svc, tm_summary_id))

    @router.get("/artifacts/{artifact_id}/content")
    def timing_artifact_content_route(artifact_id: UUID, request: Request, ctx=Depends(context)):
        svc, _ = ctx
        inm = request.headers.get("if-none-match")
        result = read_timing_artifact_binary(svc, artifact_id, if_none_match=inm)
        etag = f'"{result["etag"]}"'
        if result.get("not_modified") or inm == etag:
            return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "private, max-age=300"})
        return Response(
            content=result["bytes"],
            media_type="application/octet-stream",
            headers={
                "ETag": etag,
                "Cache-Control": "private, max-age=300",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @router.post("/projects/{project_id}/blocks/{block_id}/spec")
    def timing_save_spec_route(
        project_id: UUID,
        block_id: UUID,
        body: TimingSpecInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        actor = str(getattr(identity, "user_id", "unknown"))
        return json_resp(save_timing_spec(svc, project_id, block_id, body, actor))

    @router.post("/projects/{project_id}/web-upload", status_code=201)
    def timing_web_upload_route(
        project_id: UUID,
        body: TimingWebUploadInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        actor = str(getattr(identity, "user_id", "unknown"))
        return json_resp(ingest_timing_web_upload(svc, project_id, body, actor), status_code=201)

    @router.post("/versions/{tm_summary_id}/sdc-snippets")
    def timing_sdc_snippets_route(
        tm_summary_id: UUID,
        body: TimingSdcLookupInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        with host_db_context(identity, optional=True) as host_db:
            return json_resp(lookup_timing_sdc_snippets(svc, host_db, tm_summary_id, body))

    return router
