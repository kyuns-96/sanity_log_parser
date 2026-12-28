"""VWP upload HTTP boundary; OA and VWP exchange work only through the DB.

Run: python -m vwp_bridge.area_power
Area DB/upload settings use AREA_POWER_; AI uses the log parser's selected connection.
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartException

from common.area_power.catalog import register_version, resolve_catalog
from common.area_power.config import Settings
from common.area_power.db import Database
from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import loads, public
from common.area_power.models import UploadMetadata
from common.timing.ingest import (
    TimingCasBatchInput,
    TimingCasFetchInput,
    TimingCasMissingInput,
    TimingCasReverseDeltaInput,
    TimingPackIngestInput,
    TimingSummaryIngestInput,
    check_missing_timing_cas_chunks,
    fetch_timing_cas_l0_batch,
    ingest_timing_cas_chunks_batch,
    ingest_timing_pack,
    ingest_timing_reverse_deltas_batch,
    ingest_timing_summary,
)
from vwp_bridge.area_power.auto_placement_ingest import (
    FloorplanAutoPlaceInputMeta,
    FloorplanPnrFeedbackInput,
    ingest_floorplan_auto_place_input,
    ingest_floorplan_pnr_feedback,
)
from vwp_bridge.area_power.circuit_ingest import (
    CircuitCasBatchInput,
    CircuitCasFetchInput,
    CircuitCasMissingInput,
    CircuitCasPartInput,
    CircuitCasReverseDeltaInput,
    CircuitNetlistAnchorsInput,
    CircuitPackIndexInput,
    check_missing_circuit_cas_chunks,
    fetch_circuit_cas_digest_batch,
    ingest_circuit_cas_chunks_batch,
    ingest_circuit_cas_part,
    ingest_circuit_netlist_pack,
    ingest_circuit_reverse_deltas_batch,
    ingest_circuit_sdc_pack,
    list_circuit_netlist_anchors,
)
from vwp_bridge.area_power.floorplan_ingest import (
    FloorplanAttachmentInput,
    FloorplanCasBatchInput,
    FloorplanCasFetchInput,
    FloorplanCasMissingInput,
    FloorplanCasReverseDeltaInput,
    FloorplanCellNamePackInput,
    FloorplanCellPackInput,
    FloorplanCtsPackInput,
    FloorplanIngestInput,
    FloorplanNetRouteAnchorsInput,
    FloorplanNetRoutePackInput,
    FloorplanPinPackInput,
    FloorplanPmkPackInput,
    FloorplanRoutingPackInput,
    FloorplanScanPackInput,
    check_missing_floorplan_cas_chunks,
    fetch_floorplan_cas_digest_batch,
    ingest_floorplan,
    ingest_floorplan_attachment,
    ingest_floorplan_cas_chunks_batch,
    ingest_floorplan_cell_name_pack,
    ingest_floorplan_cell_pack,
    ingest_floorplan_cts_pack,
    ingest_floorplan_net_route_pack,
    ingest_floorplan_pin_pack,
    ingest_floorplan_pmk_pack,
    ingest_floorplan_reverse_deltas_batch,
    ingest_floorplan_routing_pack,
    ingest_floorplan_scan_pack,
    list_floorplan_net_route_anchors,
)
from vwp_bridge.area_power.ingest import ingest_upload
from vwp_bridge.area_power.worker import ProcessingWorker

logger = logging.getLogger(__name__)
_METADATA_LIMIT = 65536
_FLOORPLAN_METADATA_LIMIT = 4 * 1024 * 1024


class CatalogVersionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str
    block: str
    net_ver: str
    revision: str
    eco_num: str
    layout: str | None = None
    source_namespace: str | None = None
    previous_version: str | None = None
    previous_net_ver: str | None = None
    previous_revision: str | None = None
    previous_layout: str | None = None
    previous_eco_num: str | None = None
    previous_source_namespace: str | None = None


def _error(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse({"detail": {"code": code, "message": message}}, status_code=status)


class _SafeErrors:
    """Do not let ASGI server traceback logging reveal DB exception contents."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = False
        async def safe_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)
        try:
            await self.app(scope, receive, safe_send)
        except Exception as exc:
            logger.error("VWP request failed (%s)", type(exc).__name__)
            if not started:
                await _error("internal_error", "Request could not be completed.", 500)(scope, receive, send)


class _BoundedBody:
    """Enforce the wire-size limit as the ASGI stream is read, before spooling."""
    def __init__(self, app, maximum: int):
        self.app = app
        self.maximum = maximum

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return
        for name, value in scope.get("headers", []):
            if name.lower() == b"content-length":
                try:
                    length = int(value)
                except ValueError:
                    await _error("invalid_request", "Invalid Content-Length.", 400)(scope, receive, send)
                    return
                if length < 0 or length > self.maximum:
                    await _error("file_too_large", "Upload exceeds the configured size limit.", 413)(scope, receive, send)
                    return
        total = 0
        async def bounded_receive():
            nonlocal total
            message = await receive()
            if message["type"] == "http.request":
                total += len(message.get("body", b""))
                if total > self.maximum:
                    scope["upload_too_large"] = True
                    # MultipartParser closes partial spooled files on this exception.
                    raise MultiPartException("Upload exceeds the configured size limit.")
            return message
        await self.app(scope, bounded_receive, send)


def create_app(settings=None, db=None) -> FastAPI:
    settings = settings or Settings.from_env()
    db = db or Database(settings)

    @asynccontextmanager
    async def lifespan(app):
        try:
            await run_in_threadpool(db.check_schema)
        except Exception as exc:
            logger.error("VWP readiness unavailable (%s)", type(exc).__name__)
            raise ConfigurationError("Service is not ready.") from None
        worker = ProcessingWorker(db, settings)
        app.state.worker = worker
        try:
            await run_in_threadpool(worker.start)
            yield
        finally:
            # Joining off-loop lets an already claimed CSV/HTTP job finish safely.
            await run_in_threadpool(worker.stop)

    app = FastAPI(title="Design Atlas CSV ingestion", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.settings = settings
    app.state.db = db
    app.state.worker = None
    app.add_middleware(_BoundedBody, maximum=settings.max_upload_bytes + _FLOORPLAN_METADATA_LIMIT + 65536)
    app.add_middleware(_SafeErrors)

    @app.exception_handler(DomainError)
    async def domain_error(request, exc):
        return _error(exc.code, str(exc), exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def request_validation_error(request, exc):
        return _error("invalid_request", "Request fields are invalid.", 422)

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        if request.scope.get("upload_too_large"):
            return _error("file_too_large", "Upload exceeds the configured size limit.", 413)
        messages = {400: "Malformed request.", 404: "Not found.", 405: "Method not allowed.", 413: "Upload exceeds the configured size limit."}
        return _error("http_error", messages.get(exc.status_code, "Request could not be processed."), exc.status_code)

    @app.exception_handler(ConfigurationError)
    async def configuration_error(request, exc):
        return _error("service_unavailable", "Service is not configured or ready.", 503)


    @app.get("/health")
    async def health():
        if app.state.worker is None or not app.state.worker.ready:
            return JSONResponse({"status": "unavailable"}, status_code=503)
        try:
            await run_in_threadpool(db.check_schema)
        except Exception as exc:
            logger.warning("VWP readiness unavailable (%s)", type(exc).__name__)
            return JSONResponse({"status": "unavailable"}, status_code=503)
        if not app.state.worker.ready:
            return JSONResponse({"status": "unavailable"}, status_code=503)
        return {"status": "ready"}

    @app.post("/api/area-power/uploads", status_code=201)
    async def upload(request: Request):
        if app.state.worker is None or not app.state.worker.ready:
            raise ConfigurationError("Service processing is not available.")
        async with request.form(max_files=1, max_fields=1, max_part_size=_METADATA_LIMIT) as form:
            if len(form.multi_items()) != 2 or set(form.keys()) != {"metadata", "file"}:
                raise DomainError("Provide exactly one metadata field and one file.", code="invalid_request")
            metadata_json = form["metadata"]
            file = form["file"]
            if not isinstance(metadata_json, str) or not isinstance(file, UploadFile):
                raise DomainError("metadata must be JSON text and file must be an uploaded file.", code="invalid_request")
            if len(metadata_json.encode("utf-8")) > _METADATA_LIMIT:
                raise DomainError("Metadata exceeds the configured size limit.", code="file_too_large", status_code=413)
            try:
                metadata = UploadMetadata.model_validate(loads(metadata_json))
            except (ValueError, TypeError, ValidationError) as exc:
                raise DomainError("Upload metadata is invalid.", code="invalid_metadata") from exc
            if not metadata.eco_num:
                raise DomainError("eco_num is required for all Area/Power uploads.", code="eco_num_required", status_code=422)
            filename = file.filename
            if not filename or not filename.strip() or len(filename) > 1024 or any(ord(char) < 32 for char in filename):
                raise DomainError("A valid original filename is required.", code="invalid_request")
            chunks = []
            length = 0
            while True:
                chunk = await file.read(min(65536, settings.max_upload_bytes - length + 1))
                if not chunk:
                    break
                length += len(chunk)
                if length > settings.max_upload_bytes:
                    raise DomainError("Upload exceeds the configured size limit.", code="file_too_large", status_code=413)
                chunks.append(chunk)
            result = await run_in_threadpool(ingest_upload, db, settings, b"".join(chunks), filename, metadata, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.get("/api/area-power/catalog/resolve")
    async def catalog_resolve(
        project: str,
        block: str,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
        source_namespace: str | None = None,
        version: str | None = None,
    ):
        result = await run_in_threadpool(
            resolve_catalog,
            db,
            project=project,
            block=block,
            version=version,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            source_namespace=source_namespace,
        )
        return JSONResponse(public(result))

    @app.post("/api/area-power/catalog/versions")
    async def catalog_register_version(body: CatalogVersionInput):
        result = await run_in_threadpool(
            register_version,
            db,
            project=body.project,
            block=body.block,
            net_ver=body.net_ver,
            revision=body.revision,
            eco_num=body.eco_num,
            layout=body.layout,
            source_namespace=body.source_namespace,
            previous_version=body.previous_version,
            previous_net_ver=body.previous_net_ver,
            previous_revision=body.previous_revision,
            previous_layout=body.previous_layout,
            previous_eco_num=body.previous_eco_num,
            previous_source_namespace=body.previous_source_namespace,
        )
        status = 201 if result.get("created") or result.get("bound") else 200
        return JSONResponse(public(result), status_code=status)

    @app.get("/api/area-power/uploads/{upload_id}")
    async def upload_metadata(upload_id: UUID):
        def read_upload():
            with db.connect() as conn:
                return db.upload(conn, upload_id)
        return JSONResponse(public(await run_in_threadpool(read_upload)))

    async def _read_multipart_upload(request: Request, meta_limit: int) -> tuple[str, str, bytes]:
        async with request.form(max_files=1, max_fields=1, max_part_size=meta_limit) as form:
            if len(form.multi_items()) != 2 or set(form.keys()) != {"metadata", "file"}:
                raise DomainError("Provide exactly one metadata field and one file.", code="invalid_request")
            metadata_json = form["metadata"]
            file = form["file"]
            if not isinstance(metadata_json, str) or not isinstance(file, UploadFile):
                raise DomainError("metadata must be JSON text and file must be an uploaded file.", code="invalid_request")
            if len(metadata_json.encode("utf-8")) > meta_limit:
                raise DomainError("Metadata exceeds the configured size limit.", code="file_too_large", status_code=413)
            filename = file.filename
            if not filename or not filename.strip() or len(filename) > 1024 or any(ord(char) < 32 for char in filename):
                raise DomainError("A valid original filename is required.", code="invalid_request")
            max_file = 16 * 1024 * 1024
            chunks, length = [], 0
            while True:
                chunk = await file.read(min(65536, max_file - length + 1))
                if not chunk:
                    break
                length += len(chunk)
                if length > max_file:
                    raise DomainError("Upload exceeds the 16 MiB artifact limit.", code="file_too_large", status_code=413)
                chunks.append(chunk)
            return metadata_json, filename, b"".join(chunks)

    def _register_multipart_route(
        path: str,
        name: str,
        model_cls: type[BaseModel],
        handler,
        invalid_msg: str,
        *,
        meta_limit: int = _METADATA_LIMIT,
        status_code: int = 201,
    ) -> None:
        async def _endpoint(request: Request):
            metadata_json, filename, raw_bytes = await _read_multipart_upload(request, meta_limit)
            try:
                body = model_cls.model_validate(loads(metadata_json))
            except (ValueError, TypeError, ValidationError) as exc:
                raise DomainError(invalid_msg, code="invalid_metadata") from exc
            result = await run_in_threadpool(handler, db, settings, raw_bytes, filename, body, "vwp_server")
            return JSONResponse(public(result), status_code=status_code)

        _endpoint.__name__ = name
        app.post(path, status_code=status_code)(_endpoint)

    def _register_json_route(
        path: str,
        name: str,
        model_cls: type[BaseModel],
        handler,
        invalid_msg: str,
        *,
        body_limit: int = _FLOORPLAN_METADATA_LIMIT,
        too_large_msg: str,
        too_large_code: str,
        status_code: int,
        include_actor: bool = False,
    ) -> None:
        async def _endpoint(request: Request):
            raw = await request.body()
            if len(raw) > body_limit:
                raise DomainError(too_large_msg, code=too_large_code, status_code=413)
            try:
                body = model_cls.model_validate(loads(raw.decode("utf-8")))
            except (ValueError, TypeError, ValidationError) as exc:
                raise DomainError(invalid_msg, code="invalid_metadata") from exc
            args = (db, settings, body, "vwp_server") if include_actor else (db, settings, body)
            result = await run_in_threadpool(handler, *args)
            return JSONResponse(public(result), status_code=status_code)

        _endpoint.__name__ = name
        app.post(path, status_code=status_code)(_endpoint)

    for path, name, model_cls, handler, invalid_msg, meta_lim in (
        ("/api/area-power/floorplans", "upload_floorplan", FloorplanIngestInput, ingest_floorplan, "Floorplan metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/floorplans/attachments", "upload_floorplan_attachment", FloorplanAttachmentInput, ingest_floorplan_attachment, "Attachment metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/cell-pack", "upload_floorplan_cell_pack", FloorplanCellPackInput, ingest_floorplan_cell_pack, "Cell pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/cell-name-pack", "upload_floorplan_cell_name_pack", FloorplanCellNamePackInput, ingest_floorplan_cell_name_pack, "Cell name pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/pin-pack", "upload_floorplan_pin_pack", FloorplanPinPackInput, ingest_floorplan_pin_pack, "Pin pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/pmk-pack", "upload_floorplan_pmk_pack", FloorplanPmkPackInput, ingest_floorplan_pmk_pack, "PMK pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/cts-pack", "upload_floorplan_cts_pack", FloorplanCtsPackInput, ingest_floorplan_cts_pack, "CTS pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/routing-pack", "upload_floorplan_routing_pack", FloorplanRoutingPackInput, ingest_floorplan_routing_pack, "Routing pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/scan-pack", "upload_floorplan_scan_pack", FloorplanScanPackInput, ingest_floorplan_scan_pack, "Scan pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/chunks/batch", "upload_floorplan_cas_chunks_batch", FloorplanCasBatchInput, ingest_floorplan_cas_chunks_batch, "CAS chunk batch metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/floorplans/chunks/reverse-deltas", "upload_floorplan_reverse_deltas_batch", FloorplanCasReverseDeltaInput, ingest_floorplan_reverse_deltas_batch, "CAS reverse-delta metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/floorplans/net-route-pack", "upload_floorplan_net_route_pack", FloorplanNetRoutePackInput, ingest_floorplan_net_route_pack, "Net-route pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/floorplans/auto-place-input", "upload_floorplan_auto_place_input", FloorplanAutoPlaceInputMeta, ingest_floorplan_auto_place_input, "Auto-placement input pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/circuit/chunks", "upload_circuit_cas_chunk", CircuitCasPartInput, ingest_circuit_cas_part, "Circuit CAS part metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/circuit/chunks/batch", "upload_circuit_cas_chunks_batch", CircuitCasBatchInput, ingest_circuit_cas_chunks_batch, "Circuit CAS chunk batch metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/circuit/chunks/reverse-deltas", "upload_circuit_reverse_deltas_batch", CircuitCasReverseDeltaInput, ingest_circuit_reverse_deltas_batch, "Circuit CAS reverse-delta metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/circuit/netlist-pack", "upload_circuit_netlist_pack", CircuitPackIndexInput, ingest_circuit_netlist_pack, "Circuit netlist pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/circuit/sdc-pack", "upload_circuit_sdc_pack", CircuitPackIndexInput, ingest_circuit_sdc_pack, "Circuit SDC pack metadata is invalid.", _METADATA_LIMIT),
        ("/api/area-power/timing/chunks/batch", "upload_timing_cas_chunks_batch", TimingCasBatchInput, ingest_timing_cas_chunks_batch, "Timing CAS chunk batch metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/timing/chunks/reverse-deltas", "upload_timing_reverse_deltas_batch", TimingCasReverseDeltaInput, ingest_timing_reverse_deltas_batch, "Timing CAS reverse-delta metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
        ("/api/area-power/timing/pack", "upload_timing_pack", TimingPackIngestInput, ingest_timing_pack, "Timing pack metadata is invalid.", _FLOORPLAN_METADATA_LIMIT),
    ):
        _register_multipart_route(path, name, model_cls, handler, invalid_msg, meta_limit=meta_lim)

    for path, name, model_cls, handler, invalid_msg, too_large_msg, too_large_code, status_code, inc_actor in (
        ("/api/area-power/floorplans/chunks/missing", "check_floorplan_cas_chunks_missing", FloorplanCasMissingInput, check_missing_floorplan_cas_chunks, "CAS missing-chunks metadata is invalid.", "CAS missing-chunks request exceeds 4 MiB limit.", "payload_too_large", 200, False),
        ("/api/area-power/floorplans/net-route-anchors", "list_floorplan_net_route_anchors", FloorplanNetRouteAnchorsInput, list_floorplan_net_route_anchors, "Net-route overlay anchor metadata is invalid.", "Anchor request exceeds 1 MiB limit.", "payload_too_large", 200, False),
        ("/api/area-power/circuit/chunks/missing", "check_circuit_cas_chunks_missing", CircuitCasMissingInput, check_missing_circuit_cas_chunks, "Circuit CAS missing-chunks metadata is invalid.", "Circuit CAS missing-chunks request exceeds 4 MiB limit.", "payload_too_large", 200, False),
        ("/api/area-power/circuit/netlist-anchors", "list_circuit_netlist_anchors", CircuitNetlistAnchorsInput, list_circuit_netlist_anchors, "Netlist overlay anchor metadata is invalid.", "Anchor request exceeds 1 MiB limit.", "payload_too_large", 200, False),
        ("/api/area-power/timing/chunks/missing", "check_timing_cas_chunks_missing", TimingCasMissingInput, check_missing_timing_cas_chunks, "Timing CAS missing-chunks metadata is invalid.", "Timing CAS missing-chunks request exceeds 4 MiB limit.", "payload_too_large", 200, False),
        ("/api/area-power/timing/summary", "upload_timing_summary", TimingSummaryIngestInput, ingest_timing_summary, "Timing summary payload is invalid.", "Timing summary exceeds the size limit.", "file_too_large", 201, True),
        ("/api/area-power/floorplans/pnr-feedback", "upload_floorplan_pnr_feedback", FloorplanPnrFeedbackInput, ingest_floorplan_pnr_feedback, "P&R feedback payload is invalid.", "P&R feedback exceeds the size limit.", "file_too_large", 201, True),
    ):
        _register_json_route(
            path,
            name,
            model_cls,
            handler,
            invalid_msg,
            too_large_msg=too_large_msg,
            too_large_code=too_large_code,
            status_code=status_code,
            include_actor=inc_actor,
        )

    @app.post("/api/area-power/floorplans/chunks/fetch")
    async def fetch_floorplan_cas_chunks(request: Request) -> Response:
        raw = await request.body()
        if len(raw) > _METADATA_LIMIT:
            raise DomainError("CAS fetch request exceeds limit.", code="payload_too_large", status_code=413)
        try:
            parsed = FloorplanCasFetchInput.model_validate(loads(raw.decode("utf-8")))
        except (UnicodeDecodeError, ValueError, TypeError, ValidationError) as exc:
            raise DomainError("CAS fetch metadata is invalid.", code="invalid_metadata", status_code=422) from exc
        batch_bytes = await run_in_threadpool(fetch_floorplan_cas_digest_batch, db, settings, parsed)
        return Response(content=batch_bytes, media_type="application/octet-stream")

    @app.post("/api/area-power/circuit/chunks/fetch")
    async def fetch_circuit_cas_chunks(request: Request) -> Response:
        raw = await request.body()
        if len(raw) > _METADATA_LIMIT:
            raise DomainError("Circuit CAS fetch request exceeds limit.", code="payload_too_large", status_code=413)
        try:
            parsed = CircuitCasFetchInput.model_validate(loads(raw.decode("utf-8")))
        except (UnicodeDecodeError, ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Circuit CAS fetch metadata is invalid.", code="invalid_metadata", status_code=422) from exc
        batch_bytes = await run_in_threadpool(fetch_circuit_cas_digest_batch, db, settings, parsed)
        return Response(content=batch_bytes, media_type="application/octet-stream")

    @app.post("/api/area-power/timing/chunks/fetch")
    async def fetch_timing_cas_chunks(request: Request) -> Response:
        raw = await request.body()
        if len(raw) > _METADATA_LIMIT:
            raise DomainError("Timing CAS fetch request exceeds limit.", code="payload_too_large", status_code=413)
        try:
            parsed = TimingCasFetchInput.model_validate(loads(raw.decode("utf-8")))
        except (UnicodeDecodeError, ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Timing CAS fetch metadata is invalid.", code="invalid_metadata", status_code=422) from exc
        batch_bytes = await run_in_threadpool(fetch_timing_cas_l0_batch, db, settings, parsed)
        return Response(content=batch_bytes, media_type="application/octet-stream")

    return app
