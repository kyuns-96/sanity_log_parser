"""Area/Power routes for the authenticated Sanity host; no standalone app/login."""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from datetime import date, datetime
from decimal import Decimal
import json as _json
import logging
from math import isfinite
import threading
import traceback
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import ValidationError

from common.area_power.config import Settings
from common.area_power.db import Database
from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import public, public_dumps
from common.area_power.layered_csv import (
    base_upload_id_of,
    is_power_layer_upload,
    load_base_upload,
    reconstruct_full_csv_gzip,
    reconstruct_standalone_csv_gzip,
)
from common.area_power.models import ComparisonRequest
from oa.sanity_auth import AuthError
from .access import AreaAccess
from .schemas import (
    AlertStateInput, BaselineInput, CONFIG_TYPES, ConfigInput, ProcessInput, RejudgeInput,
    RerunInput, SelectionInput, UploadDeleteInput,
)
from .service import Service
from . import analysis_deletion, mapping_suggestions, multi_presets, tracking, triage, upload_deletion
from .mapping_suggestions import Approval, ProposalInput
from .multi_presets import DeleteMultiComparePresetInput, SaveMultiComparePresetInput
from .tracking import PreviewInput
from .triage import TriageFeedbackInput, TriageInput, TriageMailInput
from common.area_power.tracking import (
    BlockTrackingConfigInput,
    ExpectationApprovalInput,
    ExpectationInput,
    ExpectationProposalInput,
    ProjectTrackingConfigInput,
    RoundInput,
)

LOG = logging.getLogger('oa.area_power')

_HIER_CACHE_LOCK = threading.Lock()
_HIER_CACHE: OrderedDict[tuple[str, str, str], bytes] = OrderedDict()
_HIER_CACHE_MAX_ITEMS = 4
_HIER_CACHE_MAX_BYTES = 16 * 1024 * 1024


def _hier_sha_hex(upload: dict) -> str:
    val = upload.get("original_sha256")
    if isinstance(val, (bytes, bytearray, memoryview)):
        return bytes(val).hex()
    return str(val or "")


def _get_cached_hier_bytes(schema: str, upload_id: UUID, sha_hex: str) -> bytes | None:
    if not sha_hex:
        return None
    key = (schema, str(upload_id), sha_hex)
    with _HIER_CACHE_LOCK:
        hit = _HIER_CACHE.get(key)
        if hit is not None:
            _HIER_CACHE.move_to_end(key)
        return hit


def _put_cached_hier_bytes(schema: str, upload_id: UUID, sha_hex: str, payload_bytes: bytes) -> None:
    if not sha_hex or len(payload_bytes) > _HIER_CACHE_MAX_BYTES:
        return
    key = (schema, str(upload_id), sha_hex)
    with _HIER_CACHE_LOCK:
        _HIER_CACHE[key] = payload_bytes
        _HIER_CACHE.move_to_end(key)
        while len(_HIER_CACHE) > _HIER_CACHE_MAX_ITEMS or sum(len(v) for v in _HIER_CACHE.values()) > _HIER_CACHE_MAX_BYTES:
            if len(_HIER_CACHE) <= 1:
                break
            _HIER_CACHE.popitem(last=False)


class SafeAreaRoute(APIRoute):
    """Use the host's fixed-code error contract without exposing domain inputs."""
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def safe(request):
            try:
                return await handler(request)
            except ConfigurationError as exc:
                cause = exc.__cause__ or exc.__context__ or exc
                state = getattr(cause, 'sqlstate', None) or getattr(cause, 'pgcode', None)
                if not isinstance(state, str) or len(state) != 5 or any(char not in '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' for char in state):
                    state = None
                frames = [f'{frame.filename.rsplit("/", 1)[-1]}:{frame.name}:{frame.lineno}'
                          for frame in traceback.extract_tb(cause.__traceback__)]
                LOG.error('Area API unavailable: code=AREA_POWER_UNAVAILABLE type=%s sqlstate=%s at=%s',
                          type(cause).__name__, state, '; '.join(frames))
                return JSONResponse({"code": "AREA_POWER_UNAVAILABLE"}, 503)
            except DomainError as exc:
                return JSONResponse({"code": exc.code.upper()}, exc.status_code)
            except ValidationError:
                return JSONResponse({"code": "INVALID_REQUEST"}, 400)
            except Exception as exc:
                # Diagnostics contain code locations only, never exception
                # messages, request values, SQL, credentials or CSV contents.
                frames = [f'{frame.filename.rsplit("/", 1)[-1]}:{frame.name}:{frame.lineno}'
                          for frame in traceback.extract_tb(exc.__traceback__)]
                missing = exc.name if isinstance(exc, ModuleNotFoundError) else None
                if (not isinstance(missing, str) or len(missing) > 200
                        or not all(part.isascii() and part.isidentifier() for part in missing.split('.'))):
                    missing = None
                LOG.error('Unhandled Area API error: %s module=%s (%s)',
                          type(exc).__name__, missing, '; '.join(frames))
                raise
        return safe


def numeric_json(value: Any) -> Any:
    """Serialize domain payloads preserving real JSON numbers (not Decimal strings) for SVG/CAD/Timing UI."""
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise DomainError("Non-finite numeric value in payload.", code="invalid_number", status_code=500)
        f = float(value)
        return int(f) if f.is_integer() and value == int(f) else f
    if isinstance(value, float):
        if not isfinite(value):
            raise DomainError("Non-finite float value in payload.", code="invalid_number", status_code=500)
        return value
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    if isinstance(value, dict):
        return {str(k): numeric_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [numeric_json(v) for v in value]
    return value


def _numeric_json_default(value: Any) -> Any:
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise DomainError("Non-finite numeric value in payload.", code="invalid_number", status_code=500)
        f = float(value)
        return int(f) if f.is_integer() and value == int(f) else f
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def numeric_json_dumps(value: Any) -> bytes:
    """Single-pass C-extension JSON serializer preserving real JSON numbers for SVG/CAD/Timing UI."""
    try:
        return _json.dumps(
            value,
            default=_numeric_json_default,
            allow_nan=False,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
    except ValueError:
        raise DomainError("Non-finite float value in payload.", code="invalid_number", status_code=500) from None
    except TypeError:
        return _json.dumps(
            numeric_json(value),
            allow_nan=False,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")


def build_member_area_service(request: Request, identity: Any) -> tuple[Service, Any]:
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        from oa.sanity_access import require_mutation_request

        require_mutation_request(request)
    perm = AreaAccess(identity)
    if not perm.development and not perm.projects:
        raise DomainError("Project membership is required.", code="forbidden", status_code=403)
    return Service(Database(Settings.from_env()), perm), identity


def create_area_power_router(authorized_dependency, authenticated_dependency):
    router = APIRouter(prefix="/api/area-power", route_class=SafeAreaRoute)
    authorization_scope = contextmanager(authorized_dependency)

    def json(value, status_code=200):
        return Response(content=public_dumps(value), status_code=status_code, media_type="application/json")

    def reauthenticated(request, actor):
        current = authenticated_dependency(request)
        if (current.user_id, current.auth_method) != (actor.user_id, actor.auth_method):
            raise AuthError('UNAUTHORIZED')
        return current

    @contextmanager
    def authorized_service(request, actor, raw, *, reauth=False):
        target_actor = reauthenticated(request, actor) if reauth else actor
        with authorization_scope(request, target_actor) as identity:
            yield Service(raw, AreaAccess(identity)), identity

    def access(request: Request, identity=Depends(authorized_dependency, scope="function")):
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            from oa.sanity_access import require_mutation_request
            require_mutation_request(request)
        return AreaAccess(identity)

    def service(permission=Depends(access)):
        # Runtime settings/connections are independent from Sanity's OA DB. No
        # eager DB connection and no HTTP forwarding to a numerical worker.
        return Service(Database(Settings.from_env()), permission)

    def filters(project_id: UUID | None = None, version_id: UUID | None = None,
                block_id: UUID | None = None, snapshot_id: UUID | None = None):
        return {key: value for key, value in {
            "project_id": project_id, "version_id": version_id,
            "block_id": block_id, "snapshot_id": snapshot_id,
        }.items() if value is not None}

    @router.get("/access")
    def permissions(permission=Depends(access)):
        return json(permission.public())

    @router.get("/health")
    def health(context=Depends(service)):
        context.db.raw.check_schema()
        return json({"ready": True})

    @router.get("/projects/{identifier}/baseline")
    def project_baseline(identifier: UUID, context=Depends(service)):
        return json(context.project_baseline(identifier))

    @router.post("/projects/{identifier}/baseline")
    def set_project_baseline(identifier: UUID, body: BaselineInput, context=Depends(service)):
        return json(context.project_baseline(identifier, body, context.access.actor.user_id))

    @router.post("/projects/{identifier}/process")
    def set_project_process(identifier: UUID, body: ProcessInput, context=Depends(service)):
        return json(context.project_process(identifier, body, context.access.actor.user_id))

    @router.get("/projects/{identifier}/multi-presets")
    def list_multi_presets(identifier: UUID, context=Depends(service)):
        return json(multi_presets.list_project_presets(context, identifier))

    @router.post("/projects/{identifier}/multi-presets")
    def save_multi_preset(identifier: UUID, body: SaveMultiComparePresetInput, context=Depends(service)):
        return json(multi_presets.save_project_preset(context, identifier, body))

    @router.post("/projects/{identifier}/multi-presets/{preset_id}/delete")
    def delete_multi_preset(
        identifier: UUID,
        preset_id: str,
        body: DeleteMultiComparePresetInput,
        context=Depends(service),
    ):
        return json(multi_presets.delete_project_preset(context, identifier, preset_id, body))

    @router.get("/dashboard")
    def dashboard(scope=Depends(filters), context=Depends(service),
                  limit: int = Query(default=100, ge=1, le=500),
                  offset: int = Query(default=0, ge=0)):
        return json(context.dashboard(scope, limit, offset))

    @router.get("/uploads")
    def uploads(scope=Depends(filters), context=Depends(service), state: str | None = None,
                limit: int = Query(default=100, ge=1, le=500),
                offset: int = Query(default=0, ge=0)):
        with context.db.connect() as conn:
            return json({"items": context.db.uploads(conn, **scope, state=state,
                                                     limit=limit, offset=offset)})

    @router.get("/uploads/{identifier}")
    def upload(identifier: UUID, context=Depends(service)):
        with context.db.connect() as conn:
            return json(context.db.upload(conn, identifier))

    @router.get("/uploads/{identifier}/hierarchy")
    def hierarchy(identifier: UUID, request: Request, actor=Depends(authenticated_dependency)):
        from common.area_power.analysis import validate_frozen_upload

        raw = Database(Settings.from_env())
        schema = raw.settings.db_schema
        with authorized_service(request, actor, raw) as (context, _):
            with context.db.connect() as conn:
                selected = context.ready_upload(conn, identifier)
            sha_hex = _hier_sha_hex(selected)
            cached_bytes = _get_cached_hier_bytes(schema, identifier, sha_hex)
            if cached_bytes is not None:
                return Response(content=cached_bytes, media_type="application/json")

        # Cache miss: release the host permission lock while reading the compressed
        # original, parsing CSV, and serializing the response.
        with raw.connect() as conn:
            upload = raw.upload(conn, identifier, include_blob=True)
            base_upload = load_base_upload(raw, conn, upload)
        validate_frozen_upload(selected, upload)
        serialized = _json.dumps(
            public(Service(raw).upload_hierarchy(upload, base_upload=base_upload)),
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")

        with authorized_service(request, actor, raw, reauth=True) as (context, _):
            with context.db.connect() as conn:
                current = context.ready_upload(conn, identifier)
                validate_frozen_upload(upload, current)
            _put_cached_hier_bytes(schema, identifier, _hier_sha_hex(current), serialized)
            return Response(content=serialized, media_type="application/json")

    @router.get("/uploads/{identifier}/download")
    def download(identifier: UUID, context=Depends(service)):
        with context.db.connect() as conn:
            row = context.db.upload(conn, identifier, include_blob=True)
            base_row = load_base_upload(context.db, conn, row) if is_power_layer_upload(row) else None
        blob = (
            reconstruct_full_csv_gzip(row, base_row, context.db.raw.settings.max_uncompressed_bytes)
            if base_row is not None
            else reconstruct_standalone_csv_gzip(bytes(row["csv_gzip"]), context.db.raw.settings.max_uncompressed_bytes)
        )
        return Response(blob, media_type="application/gzip", headers={
            "Content-Disposition": f'attachment; filename="{identifier}.csv.gz"',
            "X-Content-Type-Options": "nosniff",
        })

    @router.get("/uploads/{identifier}/delete-preview")
    def upload_delete_preview(identifier: UUID, context=Depends(service)):
        return json(upload_deletion.preview(context, identifier))

    @router.post("/uploads/{identifier}/delete")
    def delete_upload(identifier: UUID, body: UploadDeleteInput, context=Depends(service)):
        return json(upload_deletion.remove(context, identifier, force=body.force, reason=body.reason))

    @router.get("/records")
    def records(scope=Depends(filters), context=Depends(service),
                record_type: str | None = None, parent_id: UUID | None = None,
                state: str | None = None, latest: bool | None = None,
                limit: int = Query(default=100, ge=1, le=500),
                offset: int = Query(default=0, ge=0)):
        with context.db.connect() as conn:
            return json({"items": context.db.records(
                conn, record_type, **scope, parent_id=parent_id, state=state,
                latest=(record_type is None or record_type in CONFIG_TYPES) if latest is None else latest,
                limit=limit, offset=offset,
            )})

    @router.get("/records/{identifier}")
    def record(identifier: UUID, context=Depends(service)):
        with context.db.connect() as conn:
            return json(context.db.record(conn, identifier))

    @router.post("/config")
    def config(body: ConfigInput, context=Depends(service)):
        return json(context.config(body, context.access.actor.user_id), 201)

    @router.post("/selections")
    def selection(body: SelectionInput, context=Depends(service)):
        return json(context.selection(body, context.access.actor.user_id))

    @router.post("/analyses/{identifier}/delete")
    def delete_analysis(identifier: UUID, context=Depends(service)):
        return json(analysis_deletion.remove(context, identifier))

    @router.get("/mapping-proposals")
    def mapping_history(current_upload_id: UUID, baseline_upload_id: UUID, context=Depends(service)):
        return json(mapping_suggestions.history(context, current_upload_id, baseline_upload_id))

    @router.post("/mapping-proposals")
    def propose_mapping(body: ProposalInput, context=Depends(service)):
        return json(mapping_suggestions.submit(context, body, context.access.actor), 202)

    @router.get("/mapping-proposals/{identifier}")
    def mapping_proposal(identifier: UUID, context=Depends(service)):
        with context.db.connect() as conn:
            row = context.db.record(conn, identifier, kind='mapping_proposal')
        detail = row.get('error_detail') or {}
        return json({'state': row['state'], 'error': detail.get('code'),
                     'error_class': detail.get('error_class'),
                     'max_depth': row['payload'].get('max_depth'),
                     'result': row['payload'].get('result')})

    @router.post("/mapping-proposals/{identifier}/approve")
    def approve_mapping(identifier: UUID, body: Approval, context=Depends(service)):
        return json(mapping_suggestions.approve(context, identifier, body, context.access.actor.user_id))

    @router.post("/comparisons")
    def compare(body: ComparisonRequest, request: Request, actor=Depends(authenticated_dependency)):
        from common.area_power.analysis import comparison_coverage
        raw = Database(Settings.from_env())
        with authorized_service(request, actor, raw) as (context, identity):
            result, designation = context.prepare_comparison(body, identity.user_id)
        selected = result['comparison']
        coverage = None
        if selected['state'] != 'completed':
            try:
                coverage = comparison_coverage(raw, raw.settings, selected)
            except Exception as exc:
                error = {'code': exc.code if isinstance(exc, DomainError) else 'comparison_preparation_failed'}
                with authorized_service(request, actor, raw, reauth=True) as (context, identity):
                    context.finish_comparison(selected, None, identity.user_id, error=error, baseline_designation=designation)
                raise
        with authorized_service(request, actor, raw, reauth=True) as (context, identity):
            result['comparison'] = context.finish_comparison(selected, coverage, identity.user_id, baseline_designation=designation)
            return json(result)

    @router.get("/comparisons/{identifier}")
    def comparison(identifier: UUID, request: Request, actor=Depends(authenticated_dependency), view: Literal["full", "summary", "hierarchy"] = "full",
                   offset: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=500),
                   search: str = Query(default="", max_length=1000),
                   parent: str | None = Query(default=None, max_length=64, pattern="^[0-9a-f]*$"),
                   metrics: str = Query(default="", max_length=2000, pattern="^[A-Za-z0-9_,]*$"),
                   min_area: Decimal | None = Query(default=None, ge=0)):
        observed = [name for name in metrics.split(",") if name] or None
        from common.area_power.models import COMPARISON_FORMAT
        raw = Database(Settings.from_env())
        with authorized_service(request, actor, raw) as (context, _):
            with context.db.connect() as conn:
                selected = context.db.record(conn, identifier, kind='comparison')
            if view == 'summary' or selected['payload'].get('result_format') != COMPARISON_FORMAT:
                return json(context.comparison_detail(identifier, view=view, offset=offset, limit=limit, search=search, parent=parent, metrics=observed, min_area=min_area))
        value = Service(raw).comparison_detail(identifier, view=view, offset=offset, limit=limit, search=search, parent=parent, metrics=observed, min_area=min_area)
        response = json(value)
        with authorized_service(request, actor, raw, reauth=True) as (context, _):
            with context.db.connect() as conn:
                context.validate_comparison(conn, value['comparison'])
                # Observations use the frozen uploads checked above. AI records
                # are separate persisted inputs and need their own scope check.
                context.db.references(conn, {'ai_runs': value['ai_runs'], 'judgements': value['judgements']})
            return response

    @router.get("/multi-compare")
    def multi_compare(
        request: Request,
        actor=Depends(authenticated_dependency),
        upload_ids: str = Query(..., min_length=36, max_length=600, pattern="^[0-9a-fA-F,-]+$"),
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=200, ge=1, le=500),
        search: str = Query(default="", max_length=1000),
        parent: str | None = Query(default=None, max_length=64, pattern="^[0-9a-f]*$"),
        metrics: str = Query(default="", max_length=2000, pattern="^[A-Za-z0-9_,]*$"),
        min_area: Decimal | None = Query(default=None, ge=0),
    ):
        from common.area_power.analysis import (
            MAX_MULTI_UPLOADS,
            MIN_MULTI_UPLOADS,
            frozen_upload_reference,
            multi_version_observations,
            validate_frozen_upload,
        )

        raw_parts = [part.strip() for part in upload_ids.split(",") if part.strip()]
        if len(raw_parts) < MIN_MULTI_UPLOADS or len(raw_parts) > MAX_MULTI_UPLOADS:
            raise DomainError(
                f"Multi-version comparison requires between {MIN_MULTI_UPLOADS} and {MAX_MULTI_UPLOADS} uploads.",
                code="invalid_upload_count",
                status_code=422,
            )
        try:
            ordered_ids = [UUID(part) for part in raw_parts]
        except ValueError:
            raise DomainError("Upload identifiers must be valid UUIDs.", code="invalid_request", status_code=400) from None
        if len(set(ordered_ids)) != len(ordered_ids):
            raise DomainError("Each upload may be selected at most once.", code="duplicate_upload_id", status_code=422)

        observed = [name for name in metrics.split(",") if name] or None
        raw = Database(Settings.from_env())

        # Phase 1: authorize every requested upload (and any power-layer Area base)
        # under the host permission lock, verify same project + block, and freeze refs.
        upload_refs: list[tuple[dict[str, Any], dict[str, Any] | None]] = []
        with authorized_service(request, actor, raw) as (context, _):
            with context.db.connect() as conn:
                project_id: UUID | None = None
                block_id: UUID | None = None
                for uid in ordered_ids:
                    selected = context.ready_upload(conn, uid)
                    if project_id is None:
                        project_id = selected["project_id"]
                        block_id = selected["block_id"]
                    elif selected["project_id"] != project_id or selected["block_id"] != block_id:
                        raise DomainError(
                            "Multi-version comparison must stay within one project and block.",
                            code="scope_mismatch",
                            status_code=422,
                        )
                    base_id = base_upload_id_of(selected)
                    base_ref = None
                    if base_id:
                        base_selected = context.ready_upload(conn, UUID(base_id))
                        if base_selected["project_id"] != project_id or base_selected["block_id"] != block_id:
                            raise DomainError(
                                "Power-layer base upload differs from the selected block.",
                                code="scope_mismatch",
                                status_code=422,
                            )
                        base_ref = frozen_upload_reference(base_selected)
                    upload_refs.append((frozen_upload_reference(selected), base_ref))

        # Phase 2: release the host lock while parsing DAAP/CSV and computing observations.
        value = multi_version_observations(
            raw,
            raw.settings,
            ordered_ids,
            upload_refs,
            offset=offset,
            limit=limit,
            search=search,
            parent=parent,
            metrics=observed,
            min_area=min_area,
        )
        response = json(value)

        # Phase 3: re-authenticate and re-validate every upload before returning the response.
        with authorized_service(request, actor, raw, reauth=True) as (context, _):
            with context.db.connect() as conn:
                for uid, (ref, base_ref) in zip(ordered_ids, upload_refs):
                    current = context.ready_upload(conn, uid)
                    validate_frozen_upload(ref, current)
                    if base_ref is not None:
                        base_current = context.ready_upload(conn, UUID(str(base_ref["id"])))
                        validate_frozen_upload(base_ref, base_current)
            return response

    def triage_selection(identifier, body, request, actor):
        # Same shape as the comparison routes: no authorization transaction is
        # held while the stored originals are parsed and candidates selected.
        raw = Database(Settings.from_env())
        with authorized_service(request, actor, raw) as (context, _):
            prepared = triage.prepare(context, identifier)
        context_meta, selection = triage.select(raw, prepared, body.thresholds)
        return raw, prepared, context_meta, selection

    @router.post("/comparisons/{identifier}/triage/preview")
    def triage_preview(identifier: UUID, body: TriageInput, request: Request, actor=Depends(authenticated_dependency)):
        raw, prepared, context_meta, selection = triage_selection(identifier, body, request, actor)
        with authorized_service(request, actor, raw, reauth=True) as (current, _):
            with current.db.connect() as conn:
                current.validate_comparison(conn, prepared['comparison'])
            return json(triage.preview_result(prepared, context_meta, selection, body.thresholds))

    @router.post("/comparisons/{identifier}/triage")
    def triage_run(identifier: UUID, body: TriageInput, request: Request, actor=Depends(authenticated_dependency)):
        raw, prepared, context_meta, selection = triage_selection(identifier, body, request, actor)
        with authorized_service(request, actor, raw, reauth=True) as (current, identity):
            return json(triage.request_run(current, prepared, selection, body, identity.user_id), 201)

    @router.get("/comparisons/{identifier}/triage")
    def triage_runs(identifier: UUID, context=Depends(service)):
        return json(triage.runs(context, identifier))

    @router.get("/triage/{identifier}")
    def triage_results(identifier: UUID, context=Depends(service)):
        return json(triage.results(context, identifier))

    @router.post("/triage/{identifier}/mail")
    def triage_mail(identifier: UUID, body: TriageMailInput, context=Depends(service)):
        return json(triage.request_mail(context, identifier, body, context.access.actor.user_id), 201)

    @router.post("/triage/{identifier}/judgements/{judgement_id}/feedback")
    def triage_feedback(identifier: UUID, judgement_id: UUID, body: TriageFeedbackInput, context=Depends(service)):
        return json(triage.save_feedback(context, identifier, judgement_id, body, context.access.actor.user_id))

    @router.post("/comparisons/{identifier}/rejudge")
    def rejudge(identifier: UUID, body: RejudgeInput, context=Depends(service)):
        return json(context.rejudge(identifier, body, context.access.actor.user_id))

    @router.post("/alerts/{identifier}/state")
    def alert_state(identifier: UUID, body: AlertStateInput, context=Depends(service)):
        return json(context.alert_state(identifier, body, context.access.actor.user_id))

    @router.post("/jobs/{identifier}/rerun")
    def rerun(identifier: UUID, body: RerunInput, context=Depends(service)):
        return json(context.rerun(identifier, body, context.access.actor.user_id), 201)

    @router.get("/tracking/projects/{project_id}/overview")
    def tracking_overview(project_id: UUID, context=Depends(service)):
        return json(tracking.overview(context, project_id))

    @router.post("/tracking/projects/{project_id}/config")
    def save_tracking_project_config(project_id: UUID, body: ProjectTrackingConfigInput, context=Depends(service)):
        return json(tracking.save_project_config(context, project_id, body, context.access.actor.user_id))

    @router.post("/tracking/projects/{project_id}/blocks/{block_id}/config")
    def save_tracking_block_config(project_id: UUID, block_id: UUID, body: BlockTrackingConfigInput, context=Depends(service)):
        return json(tracking.save_block_config(context, project_id, block_id, body, context.access.actor.user_id))

    @router.post("/tracking/projects/{project_id}/rounds")
    def save_tracking_round(project_id: UUID, body: RoundInput, context=Depends(service)):
        return json(tracking.save_round(context, project_id, body, context.access.actor.user_id))

    @router.post("/tracking/rounds/{round_id}/reconcile")
    def reconcile_tracking_round(round_id: UUID, context=Depends(service)):
        return json(tracking.reconcile_round(context, round_id, context.access.actor.user_id), 202)

    @router.post("/tracking/projects/{project_id}/preview")
    def preview_tracking_project(project_id: UUID, body: PreviewInput, context=Depends(service)):
        return json(tracking.preview_tracking(context, project_id, body))

    @router.post("/tracking/projects/{project_id}/blocks/{block_id}/expectations")
    def save_tracking_expectation(project_id: UUID, block_id: UUID, body: ExpectationInput, entity_id: UUID | None = None, context=Depends(service)):
        return json(tracking.save_expectation(context, project_id, block_id, body, context.access.actor.user_id, entity_id=entity_id), 201)

    @router.post("/tracking/projects/{project_id}/blocks/{block_id}/expectations/propose")
    def propose_tracking_expectations(project_id: UUID, block_id: UUID, body: ExpectationProposalInput, context=Depends(service)):
        return json(tracking.propose_expectations(context, project_id, block_id, body, context.access.actor), 202)

    @router.post("/tracking/expectations/proposals/{proposal_id}/approve")
    def approve_tracking_expectations(proposal_id: UUID, body: ExpectationApprovalInput, context=Depends(service)):
        return json(tracking.approve_expectations(context, proposal_id, body, context.access.actor.user_id), 201)

    @router.get("/tracking/projects/{project_id}/reports")
    def tracking_project_reports(project_id: UUID, sent_limit: int = 40, live_limit: int = 8, context=Depends(service)):
        return json(tracking.project_reports(context, project_id, sent_limit=sent_limit, live_limit=live_limit))

    @router.get("/tracking/mails/{mail_id}")
    def tracking_mail_snapshot(mail_id: UUID, context=Depends(service)):
        return json(tracking.mail_snapshot(context, mail_id))

    return router
