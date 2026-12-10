"""Authenticated OA Timing / STA FastAPI router (Zero-DDL, OA CPU/RAM lightweight)."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import date, datetime
from decimal import Decimal
import json
from math import isfinite
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, Response

from common.area_power.config import Settings
from common.area_power.db import Database as AreaDatabase
from common.area_power.errors import DomainError
from common.sanity_db import Database as HostDatabase
from common.timing import TimingSpecInput
from oa.area_power.access import AreaAccess
from oa.area_power.app import SafeAreaRoute
from oa.area_power.service import Service
from oa.sanity_access import require_mutation_request
from oa.timing.service import (
    TimingSdcLookupInput,
    TimingWebUploadInput,
    get_timing_version_detail,
    get_timing_workspace,
    ingest_timing_web_upload,
    lookup_timing_sdc_snippets,
    read_timing_artifact_binary,
    save_timing_spec,
)


def _timing_json(value: Any) -> Any:
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise DomainError("Non-finite numeric value in Timing payload.", code="invalid_number", status_code=500)
        f = float(value)
        return int(f) if f.is_integer() and value == int(f) else f
    if isinstance(value, float):
        if not isfinite(value):
            raise DomainError("Non-finite float in Timing payload.", code="invalid_number", status_code=500)
        return value
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    if isinstance(value, dict):
        return {str(k): _timing_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_timing_json(v) for v in value]
    return value


def _timing_json_default(value: Any) -> Any:
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise DomainError("Non-finite numeric value in Timing payload.", code="invalid_number", status_code=500)
        f = float(value)
        return int(f) if f.is_integer() and value == int(f) else f
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _timing_json_dumps(value: Any) -> bytes:
    try:
        return json.dumps(
            value,
            default=_timing_json_default,
            allow_nan=False,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
    except ValueError:
        raise DomainError("Non-finite float in Timing payload.", code="invalid_number", status_code=500) from None
    except TypeError:
        return json.dumps(
            _timing_json(value),
            allow_nan=False,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")


def create_timing_router(authorized_dependency, authenticated_dependency=None):
    router = APIRouter(prefix="/api/timing", route_class=SafeAreaRoute)

    def json_resp(value: Any, status_code: int = 200) -> Response:
        return Response(content=_timing_json_dumps(value), status_code=status_code, media_type="application/json")

    def context(request: Request, identity=Depends(authorized_dependency, scope="function")):
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            require_mutation_request(request)
        perm = AreaAccess(identity)
        if not perm.development and not perm.projects:
            raise DomainError("Project membership is required.", code="forbidden", status_code=403)
        return Service(AreaDatabase(Settings.from_env()), perm), identity

    @contextmanager
    def _host_db(identity: object):
        store = getattr(identity, "access", None)
        if store is not None and getattr(store, "db", None) is not None:
            yield store.db
            return
        try:
            with HostDatabase("oa") as db:
                yield db
        except Exception:
            yield None

    @router.get("/workspace")
    def timing_workspace_route(
        project_id: UUID = Query(...),
        block_id: UUID | None = Query(default=None),
        ctx=Depends(context),
    ):
        svc, _ = ctx
        return json_resp(get_timing_workspace(svc, project_id, block_id=block_id))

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
        with _host_db(identity) as host_db:
            return json_resp(lookup_timing_sdc_snippets(svc, host_db, tm_summary_id, body))

    return router
