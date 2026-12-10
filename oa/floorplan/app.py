"""OA Floorplan Review FastAPI router mounted under /api/floorplan."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import date, datetime
from decimal import Decimal
from math import isfinite
import time
from typing import Any, Literal
from uuid import UUID
import zlib

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.config import Settings
from common.area_power.db import Database as AreaDatabase
from common.area_power.errors import DomainError
from common.floorplan import ConfluenceNotConfigured, ConfluencePublishError
from common.sanity_common import ReviewError
from common.sanity_db import Database as HostDatabase
from oa.area_power.access import AreaAccess
from oa.area_power.app import SafeAreaRoute
from oa.area_power.service import Service
from oa.confluence_pat_store import ConfluencePatStore
from oa.sanity_access import require_mutation_request
from oa.sanity_workspace import WorkspaceStore
from .ai_planner import (
    FloorplanAiPlanInput,
    iter_floorplan_command_sse,
    list_oa_floorplan_models,
    plan_floorplan_command,
    resolve_oa_floorplan_advisor,
    review_error_to_domain,
)
from .preset_store import ChecklistPresetStore, ViewerPresetStore
from .service import (
    ConfluencePublishOptionsInput,
    QueryNetRoutesBinaryInput,
    QueryNetRoutesInput,
    ReadArtifactSlicesInput,
    SaveBlockSettingsInput,
    SaveChecklistTemplateInput,
    SaveConfluenceConfigInput,
    SaveFloorplanReviewInput,
    SavePlacementProposalInput,
    SaveTopFloorplanPlanInput,
    SearchVersionCellsInput,
    UploadWebAttachmentInput,
    delete_top_plan,
    diff_version_net_routes,
    diff_version_net_routes_binary,
    execute_confluence_publish,
    export_proposal_script,
    get_reusable_review_settings,
    get_top_catalog,
    get_top_subblock_bundle,
    get_version_detail,
    get_version_ppa_context,
    get_workspace_overview,
    list_reusable_checklist_sources,
    preview_confluence_publish,
    query_version_net_routes,
    query_version_net_routes_binary,
    read_artifact_binary,
    read_artifact_slices_packed,
    save_block_settings,
    save_checklist_template,
    save_confluence_config,
    save_proposal,
    save_review,
    save_top_plan,
    search_version_cells,
    upload_web_attachment,
)


class PatSaveInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=4096)
    expected_revision: int = Field(ge=0)


class _TokenBucketLimiter:
    """Bounded-RAM per-user token bucket to deter automated F12 scraping without hurting interactive pan/zoom."""

    def __init__(self, *, max_buckets: int = 2048):
        self._max_buckets = max_buckets
        self._buckets: dict[tuple[str, str], list[float]] = {}

    def check(self, user_id: str, bucket: str, *, capacity: float, refill_per_sec: float, cost: float = 1.0) -> None:
        now = time.monotonic()
        key = (user_id, bucket)
        entry = self._buckets.get(key)
        if entry is None:
            if len(self._buckets) >= self._max_buckets:
                self._buckets.pop(next(iter(self._buckets)))
            tokens = capacity - cost
            self._buckets[key] = [tokens, now]
            return
        tokens = min(capacity, entry[0] + max(0.0, now - entry[1]) * refill_per_sec)
        if tokens < cost:
            entry[0] = tokens
            entry[1] = now
            raise DomainError("Too many rapid design data requests; slow down and retry.", code="rate_limited", status_code=429)
        entry[0] = tokens - cost
        entry[1] = now


_PACK_RATE_LIMITER = _TokenBucketLimiter()


def _binary_route_response(request: Request, payload: bytes) -> Response:
    headers = {"Cache-Control": "private, no-store", "Vary": "Accept-Encoding", "X-Content-Type-Options": "nosniff"}
    accept_enc = (request.headers.get("accept-encoding") or "").lower()
    if "gzip" in accept_enc and len(payload) >= 4096:
        comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=31)
        gz = comp.compress(payload) + comp.flush()
        if len(gz) < len(payload):
            headers["Content-Encoding"] = "gzip"
            return Response(content=gz, media_type="application/octet-stream", headers=headers)
    return Response(content=payload, media_type="application/octet-stream", headers=headers)


class PatRemoveInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=0)


class SaveChecklistPresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope: Literal["personal", "shared"] = "personal"
    preset_id: str | None = Field(default=None, max_length=80)
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)
    scope_kind: Literal["both", "top", "subblock"] = "both"
    checklist_template: dict[str, Any] | None = None
    checklist_views: dict[str, list[dict[str, Any]]] | None = None
    custom_views: list[dict[str, Any]] | None = None
    ahb_sram_list: list[dict[str, Any]] | None = None
    source_project_name: str = Field(default="", max_length=160)
    source_block_name: str = Field(default="", max_length=160)


class DeleteChecklistPresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope: Literal["personal", "shared"] = "personal"


class SaveViewerPresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope: Literal["personal", "shared"] = "personal"
    preset_id: str | None = Field(default=None, max_length=80)
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)
    preset_kind: Literal["single", "tabset"] = "single"
    views: list[dict[str, Any]] = Field(min_length=1, max_length=12)
    active_view_index: int = Field(default=0, ge=0, le=11)
    source_project_name: str = Field(default="", max_length=160)
    source_block_name: str = Field(default="", max_length=160)


def _host_unit_area(identity: object, process_name: str | None) -> float | None:
    if not process_name:
        return None
    try:
        store = getattr(identity, "access", None)
        if store is not None:
            procs = WorkspaceStore(store.db).list_processes()
        else:
            with HostDatabase("oa") as host:
                procs = WorkspaceStore(host).list_processes()
        hit = next((p for p in procs if p.get("name") == process_name), None)
        return float(hit["unit_area"]) if hit and hit.get("unit_area") else None
    except Exception:
        return None


def _pat_store_context(identity: object):
    store = getattr(identity, "access", None)
    local_mode = getattr(identity, "auth_method", None) == "local_token"
    if store is not None:
        return ConfluencePatStore(store.db, local_mode=local_mode), None
    host = HostDatabase("oa")
    host.__enter__()
    tx = host.transaction()
    tx.__enter__()
    return ConfluencePatStore(host, local_mode=local_mode), (tx, host)


def _close_pat_context(ctx) -> None:
    if ctx is not None:
        tx, host = ctx
        try:
            tx.__exit__(None, None, None)
        finally:
            host.__exit__(None, None, None)


@contextmanager
def _preset_store_context(identity: object):
    store = getattr(identity, "access", None)
    if store is not None:
        yield ChecklistPresetStore(store.db)
        return
    with HostDatabase("oa") as host:
        with host.transaction():
            yield ChecklistPresetStore(host)


@contextmanager
def _viewer_preset_store_context(identity: object):
    store = getattr(identity, "access", None)
    if store is not None:
        yield ViewerPresetStore(store.db)
        return
    with HostDatabase("oa") as host:
        with host.transaction():
            yield ViewerPresetStore(host)


def _can_manage_shared_presets(identity: object) -> bool:
    if getattr(identity, "auth_method", None) == "local_token":
        return True
    store = getattr(identity, "access", None)
    return bool(store is not None and store.is_admin(identity.user_id))


def _floorplan_json(value: Any) -> Any:
    """Serialize Floorplan payloads preserving real JSON numbers (not Decimal strings) for SVG/CAD geometry."""
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise DomainError("Non-finite numeric value in Floorplan payload.", code="invalid_number", status_code=500)
        f = float(value)
        return int(f) if f.is_integer() and value == int(f) else f
    if isinstance(value, float):
        if not isfinite(value):
            raise DomainError("Non-finite float value in Floorplan payload.", code="invalid_number", status_code=500)
        return value
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    if isinstance(value, dict):
        return {str(k): _floorplan_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_floorplan_json(v) for v in value]
    return value


def create_floorplan_router(authorized_dependency, authenticated_dependency=None):
    router = APIRouter(prefix="/api/floorplan", route_class=SafeAreaRoute)
    authorization_scope = contextmanager(authorized_dependency) if authenticated_dependency is not None else None

    def json_resp(value, status_code: int = 200) -> JSONResponse:
        return JSONResponse(
            _floorplan_json(value),
            status_code=status_code,
            headers={"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"},
        )

    def require_any_project_membership(perm: AreaAccess) -> None:
        if not perm.development and not perm.projects:
            raise DomainError("Project membership is required.", code="forbidden", status_code=403)

    def context(request: Request, identity=Depends(authorized_dependency, scope="function")):
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            require_mutation_request(request)
        perm = AreaAccess(identity)
        return Service(AreaDatabase(Settings.from_env()), perm), identity

    @router.get("/pat")
    def pat_status_route(ctx=Depends(context)):
        _, identity = ctx
        pat_store, handle = _pat_store_context(identity)
        try:
            return json_resp(pat_store.status(identity.user_id))
        finally:
            _close_pat_context(handle)

    @router.post("/pat")
    def pat_save_route(body: PatSaveInput, ctx=Depends(context)):
        _, identity = ctx
        pat_store, handle = _pat_store_context(identity)
        try:
            return json_resp(pat_store.save(identity.user_id, body.token, body.expected_revision))
        finally:
            _close_pat_context(handle)

    @router.post("/pat/remove")
    def pat_remove_route(body: PatRemoveInput, ctx=Depends(context)):
        _, identity = ctx
        pat_store, handle = _pat_store_context(identity)
        try:
            return json_resp(pat_store.remove(identity.user_id, body.expected_revision))
        finally:
            _close_pat_context(handle)

    @router.get("/projects/{project_id}/workspace")
    def workspace_route(project_id: UUID, block_id: UUID | None = None, ctx=Depends(context)):
        svc, identity = ctx
        pat_info = {"registered": False, "revision": 0, "updated_at": None}
        try:
            pat_store, handle = _pat_store_context(identity)
            try:
                pat_info = pat_store.status(identity.user_id)
            finally:
                _close_pat_context(handle)
        except ReviewError:
            pass
        return json_resp(get_workspace_overview(svc, project_id, block_id=block_id, pat_status=pat_info))

    @router.get("/versions/{fp_version_id}")
    def version_detail_route(
        fp_version_id: UUID,
        compare_fp_version_id: UUID | None = None,
        area_upload_id: UUID | None = None,
        process: str | None = None,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        u_area = _host_unit_area(identity, process)
        return json_resp(
            get_version_detail(
                svc,
                fp_version_id,
                compare_fp_version_id=compare_fp_version_id,
                area_upload_id=area_upload_id,
                unit_area=u_area,
            )
        )

    @router.get("/versions/{fp_version_id}/ppa-context")
    def version_ppa_context_route(
        fp_version_id: UUID,
        comparison_id: UUID | None = None,
        ctx=Depends(context),
    ):
        svc, _ = ctx
        return json_resp(get_version_ppa_context(svc, fp_version_id, comparison_id=comparison_id))

    @router.post("/versions/{fp_version_id}/nets/routes")
    def query_net_routes_route(
        fp_version_id: UUID,
        body: QueryNetRoutesInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "net_routes", capacity=60.0, refill_per_sec=20.0)
        return json_resp(query_version_net_routes(svc, fp_version_id, body))

    @router.post("/versions/{fp_version_id}/nets/routes/binary")
    def query_net_routes_binary_route(
        request: Request,
        fp_version_id: UUID,
        body: QueryNetRoutesBinaryInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "net_routes", capacity=60.0, refill_per_sec=20.0)
        payload = query_version_net_routes_binary(svc, fp_version_id, body)
        return _binary_route_response(request, payload)

    @router.post("/versions/{fp_version_id}/cells/search")
    def search_version_cells_route(
        fp_version_id: UUID,
        body: SearchVersionCellsInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "cell_search", capacity=60.0, refill_per_sec=20.0)
        return json_resp(search_version_cells(svc, fp_version_id, body))

    @router.get("/versions/{fp_version_id}/nets/diff")
    def diff_net_routes_route(
        fp_version_id: UUID,
        compare_fp_version_id: UUID = Query(...),
        max_changed_nets: int = Query(default=500, ge=1, le=5000),
        include_geometry: bool = Query(default=False),
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "net_routes", capacity=60.0, refill_per_sec=20.0)
        return json_resp(
            diff_version_net_routes(
                svc,
                fp_version_id,
                compare_fp_version_id,
                max_changed_nets=max_changed_nets,
                include_geometry=include_geometry,
            )
        )

    @router.get("/versions/{fp_version_id}/nets/diff/binary")
    def diff_net_routes_binary_route(
        request: Request,
        fp_version_id: UUID,
        compare_fp_version_id: UUID = Query(...),
        max_changed_nets: int = Query(default=2000, ge=1, le=5000),
        max_segments: int = Query(default=250_000, ge=1, le=500_000),
        include_vias: bool = Query(default=True),
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "net_routes", capacity=60.0, refill_per_sec=20.0)
        payload = diff_version_net_routes_binary(
            svc,
            fp_version_id,
            compare_fp_version_id,
            max_changed_nets=max_changed_nets,
            max_segments=max_segments,
            include_vias=include_vias,
        )
        return _binary_route_response(request, payload)

    @router.post("/artifacts/{artifact_id}/slices")
    def artifact_slices_route(
        artifact_id: UUID,
        body: ReadArtifactSlicesInput,
        ctx=Depends(context),
    ):
        svc, identity = ctx
        _PACK_RATE_LIMITER.check(identity.user_id, "pack_slices", capacity=200.0, refill_per_sec=60.0)
        art = read_artifact_slices_packed(svc, artifact_id, body.slices)
        return Response(
            content=art["bytes"],
            media_type="application/octet-stream",
            headers={
                "Cache-Control": "no-store, private",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @router.get("/artifacts/{artifact_id}/content")
    def artifact_content_route(
        request: Request,
        artifact_id: UUID,
        offset: int | None = Query(default=None, ge=0),
        length: int | None = Query(default=None, ge=1, le=16_777_216),
        ctx=Depends(context),
    ):
        svc, identity = ctx
        range_header = (request.headers.get("range") or "").strip()
        is_http_range = False
        req_offset = offset
        req_length = length
        if req_offset is None and req_length is None and range_header.lower().startswith("bytes="):
            spec = range_header[6:].split(",", 1)[0].strip()
            lo_s, sep, hi_s = spec.partition("-")
            if sep and lo_s.isdigit() and hi_s.isdigit():
                lo_i = int(lo_s)
                hi_i = int(hi_s)
                if hi_i < lo_i:
                    return Response(status_code=416, headers={"Accept-Ranges": "bytes"})
                req_offset = lo_i
                req_length = hi_i - lo_i + 1
                is_http_range = True
            else:
                return Response(status_code=416, headers={"Accept-Ranges": "bytes"})

        if req_offset is not None or req_length is not None:
            _PACK_RATE_LIMITER.check(identity.user_id, "pack_slices", capacity=200.0, refill_per_sec=60.0)
        accept_gzip = "gzip" in (request.headers.get("accept-encoding") or "").lower()
        art = read_artifact_binary(
            svc,
            artifact_id,
            thumbnail=False,
            byte_offset=req_offset,
            byte_length=req_length,
            accept_gzip=accept_gzip and not is_http_range and req_offset is None and req_length is None,
            enforce_pack_part_slice_only=True,
        )
        headers = {
            "ETag": f'"{art["etag"]}"',
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store, private",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        }
        if art.get("content_encoding") == "gzip":
            headers["Content-Encoding"] = "gzip"
            headers["Vary"] = "Accept-Encoding"
        if is_http_range and "start" in art and "end" in art:
            headers["Content-Range"] = f'bytes {art["start"]}-{art["end"]}/{art["total_length"]}'
            return Response(content=art["bytes"], status_code=206, media_type=art["mime_type"], headers=headers)
        return Response(content=art["bytes"], media_type=art["mime_type"], headers=headers)

    @router.get("/artifacts/{artifact_id}/thumbnail")
    def artifact_thumb_route(artifact_id: UUID, ctx=Depends(context)):
        svc, _ = ctx
        art = read_artifact_binary(svc, artifact_id, thumbnail=True)
        return Response(
            content=art["bytes"],
            media_type=art["mime_type"],
            headers={
                "ETag": f'"{art["etag"]}"',
                "Cache-Control": "no-store, private",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @router.post("/projects/{project_id}/checklist-template")
    def save_checklist_route(project_id: UUID, body: SaveChecklistTemplateInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_checklist_template(svc, project_id, body, identity.user_id))

    @router.get("/checklist-reuse/sources")
    def checklist_reuse_sources_route(target_project_id: UUID | None = None, ctx=Depends(context)):
        svc, _ = ctx
        return json_resp(list_reusable_checklist_sources(svc, target_project_id=target_project_id))

    @router.get("/versions/{fp_version_id}/reusable-settings")
    def reusable_review_settings_route(fp_version_id: UUID, ctx=Depends(context)):
        svc, _ = ctx
        return json_resp(get_reusable_review_settings(svc, fp_version_id))

    @router.get("/checklist-presets")
    def list_checklist_presets_route(ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        with _preset_store_context(identity) as pstore:
            data = pstore.list_presets(identity.user_id)
        return json_resp({**data, "can_manage_shared": _can_manage_shared_presets(identity)})

    @router.post("/checklist-presets")
    def save_checklist_preset_route(body: SaveChecklistPresetInput, ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        is_admin = _can_manage_shared_presets(identity)
        actor_label = getattr(identity, "reviewer", None) or identity.user_id
        with _preset_store_context(identity) as pstore:
            res = pstore.save_preset(
                identity.user_id,
                actor_label,
                scope=body.scope,
                is_admin=is_admin,
                name=body.name,
                description=body.description,
                preset_id=body.preset_id,
                scope_kind=body.scope_kind,
                checklist_template=body.checklist_template,
                checklist_views=body.checklist_views,
                custom_views=body.custom_views,
                ahb_sram_list=body.ahb_sram_list,
                source_project_name=body.source_project_name,
                source_block_name=body.source_block_name,
            )
        return json_resp(res)

    @router.post("/checklist-presets/{preset_id}/delete")
    def delete_checklist_preset_route(preset_id: str, body: DeleteChecklistPresetInput, ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        is_admin = _can_manage_shared_presets(identity)
        with _preset_store_context(identity) as pstore:
            res = pstore.delete_preset(
                identity.user_id,
                scope=body.scope,
                is_admin=is_admin,
                preset_id=preset_id,
            )
        return json_resp(res)

    @router.get("/viewer-presets")
    def list_viewer_presets_route(ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        with _viewer_preset_store_context(identity) as vstore:
            data = vstore.list_presets(identity.user_id)
        return json_resp({**data, "can_manage_shared": _can_manage_shared_presets(identity)})

    @router.post("/viewer-presets")
    def save_viewer_preset_route(body: SaveViewerPresetInput, ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        is_admin = _can_manage_shared_presets(identity)
        actor_label = getattr(identity, "reviewer", None) or identity.user_id
        with _viewer_preset_store_context(identity) as vstore:
            res = vstore.save_preset(
                identity.user_id,
                actor_label,
                scope=body.scope,
                is_admin=is_admin,
                name=body.name,
                description=body.description,
                preset_id=body.preset_id,
                preset_kind=body.preset_kind,
                views=body.views,
                active_view_index=body.active_view_index,
                source_project_name=body.source_project_name,
                source_block_name=body.source_block_name,
            )
        return json_resp(res)

    @router.post("/viewer-presets/{preset_id}/delete")
    def delete_viewer_preset_route(preset_id: str, body: DeleteChecklistPresetInput, ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        is_admin = _can_manage_shared_presets(identity)
        with _viewer_preset_store_context(identity) as vstore:
            res = vstore.delete_preset(
                identity.user_id,
                scope=body.scope,
                is_admin=is_admin,
                preset_id=preset_id,
            )
        return json_resp(res)

    @router.post("/projects/{project_id}/confluence-config")
    def save_conf_cfg_route(project_id: UUID, body: SaveConfluenceConfigInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_confluence_config(svc, project_id, body, identity.user_id))

    @router.post("/projects/{project_id}/block-settings")
    def save_block_settings_route(project_id: UUID, body: SaveBlockSettingsInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_block_settings(svc, project_id, body, identity.user_id))

    @router.post("/versions/{fp_version_id}/review")
    def save_review_route(fp_version_id: UUID, body: SaveFloorplanReviewInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_review(svc, fp_version_id, body, identity.user_id))

    @router.post("/versions/{fp_version_id}/attachments", status_code=201)
    def upload_attachment_route(fp_version_id: UUID, body: UploadWebAttachmentInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(upload_web_attachment(svc, fp_version_id, body, identity.user_id), status_code=201)

    @router.post("/versions/{fp_version_id}/proposals")
    def save_proposal_route(fp_version_id: UUID, body: SavePlacementProposalInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_proposal(svc, fp_version_id, body, identity.user_id))

    @router.get("/projects/{project_id}/top-catalog")
    def top_catalog_route(project_id: UUID, process: str | None = None, ctx=Depends(context)):
        svc, identity = ctx
        u_area = _host_unit_area(identity, process)
        return json_resp(get_top_catalog(svc, project_id, unit_area=u_area))

    @router.get("/versions/{fp_version_id}/top-subblock-bundle")
    def top_subblock_bundle_route(fp_version_id: UUID, process: str | None = None, ctx=Depends(context)):
        svc, identity = ctx
        u_area = _host_unit_area(identity, process)
        return json_resp(get_top_subblock_bundle(svc, fp_version_id, unit_area=u_area))

    @router.post("/projects/{project_id}/top-plans")
    def save_top_plan_route(project_id: UUID, body: SaveTopFloorplanPlanInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(save_top_plan(svc, project_id, body, identity.user_id))

    @router.post("/top-plans/{plan_id}/delete")
    def delete_top_plan_route(plan_id: UUID, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(delete_top_plan(svc, plan_id, identity.user_id))

    @router.get("/proposals/{proposal_id}/export")
    def export_proposal_route(
        proposal_id: UUID,
        fmt: Literal["innovus", "icc2", "csv"] = Query(default="innovus"),
        only_changed: bool = Query(default=False),
        ctx=Depends(context),
    ):
        svc, _ = ctx
        text_body, fname, mime = export_proposal_script(svc, proposal_id, fmt=fmt, only_changed=only_changed)
        return Response(
            content=text_body.encode("utf-8"),
            media_type=mime,
            headers={"Content-Disposition": f'attachment; filename="{fname}"'},
        )

    @router.post("/versions/{fp_version_id}/confluence-preview")
    def confluence_preview_route(fp_version_id: UUID, body: ConfluencePublishOptionsInput, ctx=Depends(context)):
        svc, identity = ctx
        return json_resp(preview_confluence_publish(svc, fp_version_id, body, identity.reviewer))

    @router.post("/versions/{fp_version_id}/confluence-publish")
    def confluence_publish_route(fp_version_id: UUID, body: ConfluencePublishOptionsInput, ctx=Depends(context)):
        svc, identity = ctx
        pat_store, handle = _pat_store_context(identity)
        try:
            pat = pat_store.get_pat(identity.user_id)
        finally:
            _close_pat_context(handle)
        try:
            return json_resp(
                execute_confluence_publish(
                    svc, fp_version_id, body,
                    personal_pat=pat, actor_user_id=identity.user_id, reviewer=identity.reviewer,
                )
            )
        except ConfluenceNotConfigured as exc:
            raise DomainError(str(exc), code="confluence_not_configured", status_code=503) from None
        except ConfluencePublishError as exc:
            raise DomainError(str(exc), code="confluence_publish_failed", status_code=502) from None

    @router.get("/ai/models")
    def ai_models_route(ctx=Depends(context)):
        svc, identity = ctx
        require_any_project_membership(svc.access)
        try:
            return json_resp(list_oa_floorplan_models(identity))
        except ReviewError as exc:
            raise review_error_to_domain(exc) from None

    _SSE_HEADERS = {
        "Cache-Control": "no-cache, no-store",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
    }

    if authenticated_dependency is not None and authorization_scope is not None:
        def _resolve_auth_advisor(request: Request, body: FloorplanAiPlanInput, actor):
            t0 = time.monotonic()
            # Resolve authorization and OAAdvisor inside a short DB transaction,
            # then release the DB connection/access_lock BEFORE outbound LLM HTTP I/O.
            with authorization_scope(request, actor) as identity:
                perm = AreaAccess(identity)
                require_any_project_membership(perm)
                if body.project_id is not None:
                    svc = Service(AreaDatabase(Settings.from_env()), perm)
                    with svc.db.connect() as conn:
                        proj = svc.db.record(conn, body.project_id, kind="project")
                        svc.authorize(conn, proj, write=False)
                advisor = resolve_oa_floorplan_advisor(
                    identity,
                    connection_id=body.connection_id,
                    model_id=body.model_id,
                )
            auth_ms = int(round((time.monotonic() - t0) * 1000))
            return advisor, auth_ms

        @router.post("/ai/plan")
        def ai_plan_route(
            request: Request,
            body: FloorplanAiPlanInput,
            actor=Depends(authenticated_dependency),
        ):
            require_mutation_request(request)
            try:
                advisor, auth_ms = _resolve_auth_advisor(request, body, actor)
                result = plan_floorplan_command(advisor, body, auth_ms=auth_ms)
                return json_resp(result)
            except ReviewError as exc:
                raise review_error_to_domain(exc) from None

        @router.post("/ai/plan/stream")
        def ai_plan_stream_route(
            request: Request,
            body: FloorplanAiPlanInput,
            actor=Depends(authenticated_dependency),
        ):
            require_mutation_request(request)
            try:
                advisor, auth_ms = _resolve_auth_advisor(request, body, actor)
                return StreamingResponse(
                    iter_floorplan_command_sse(advisor, body, auth_ms=auth_ms),
                    media_type="text/event-stream; charset=utf-8",
                    headers=_SSE_HEADERS,
                )
            except ReviewError as exc:
                raise review_error_to_domain(exc) from None
    else:
        def _resolve_fallback_advisor(body: FloorplanAiPlanInput, ctx):
            svc, identity = ctx
            t0 = time.monotonic()
            require_any_project_membership(svc.access)
            if body.project_id is not None:
                with svc.db.connect() as conn:
                    proj = svc.db.record(conn, body.project_id, kind="project")
                    svc.authorize(conn, proj, write=False)
            advisor = resolve_oa_floorplan_advisor(
                identity,
                connection_id=body.connection_id,
                model_id=body.model_id,
            )
            auth_ms = int(round((time.monotonic() - t0) * 1000))
            return advisor, auth_ms

        @router.post("/ai/plan")
        def ai_plan_route_fallback(body: FloorplanAiPlanInput, ctx=Depends(context)):
            try:
                advisor, auth_ms = _resolve_fallback_advisor(body, ctx)
                return json_resp(plan_floorplan_command(advisor, body, auth_ms=auth_ms))
            except ReviewError as exc:
                raise review_error_to_domain(exc) from None

        @router.post("/ai/plan/stream")
        def ai_plan_stream_route_fallback(body: FloorplanAiPlanInput, ctx=Depends(context)):
            try:
                advisor, auth_ms = _resolve_fallback_advisor(body, ctx)
                return StreamingResponse(
                    iter_floorplan_command_sse(advisor, body, auth_ms=auth_ms),
                    media_type="text/event-stream; charset=utf-8",
                    headers=_SSE_HEADERS,
                )
            except ReviewError as exc:
                raise review_error_to_domain(exc) from None

    return router
