"""VWP upload HTTP boundary; OA and VWP exchange work only through the DB.

Run: python -m vwp_bridge.area_power
Area DB/upload settings use AREA_POWER_; AI uses the log parser's selected connection.
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartException

from common.area_power.config import Settings
from common.area_power.db import Database
from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import loads, public
from common.area_power.models import UploadMetadata
from vwp_bridge.area_power.catalog import register_version, resolve_catalog
from vwp_bridge.area_power.circuit_ingest import (
    CircuitCasMissingInput,
    CircuitCasPartInput,
    CircuitPackIndexInput,
    check_missing_circuit_cas_chunks,
    ingest_circuit_cas_part,
    ingest_circuit_netlist_pack,
    ingest_circuit_sdc_pack,
)
from vwp_bridge.area_power.floorplan_ingest import (
    FloorplanAttachmentInput,
    FloorplanCasBatchInput,
    FloorplanCasMissingInput,
    FloorplanCellNamePackInput,
    FloorplanCellPackInput,
    FloorplanCtsPackInput,
    FloorplanIngestInput,
    FloorplanNetRoutePackInput,
    FloorplanPinPackInput,
    FloorplanRoutingPackInput,
    check_missing_floorplan_cas_chunks,
    ingest_floorplan,
    ingest_floorplan_attachment,
    ingest_floorplan_cas_chunks_batch,
    ingest_floorplan_cell_name_pack,
    ingest_floorplan_cell_pack,
    ingest_floorplan_cts_pack,
    ingest_floorplan_net_route_pack,
    ingest_floorplan_pin_pack,
    ingest_floorplan_routing_pack,
)
from vwp_bridge.area_power.ingest import ingest_upload
from vwp_bridge.area_power.timing_ingest import (
    TimingPackIngestInput,
    TimingSummaryIngestInput,
    ingest_timing_pack,
    ingest_timing_summary,
)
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

    @app.post("/api/area-power/floorplans", status_code=201)
    async def upload_floorplan(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _FLOORPLAN_METADATA_LIMIT)
        try:
            body = FloorplanIngestInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Floorplan metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/attachments", status_code=201)
    async def upload_floorplan_attachment(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanAttachmentInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Attachment metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_attachment, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/cell-pack", status_code=201)
    async def upload_floorplan_cell_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanCellPackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Cell pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_cell_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/cell-name-pack", status_code=201)
    async def upload_floorplan_cell_name_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanCellNamePackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Cell name pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_cell_name_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/pin-pack", status_code=201)
    async def upload_floorplan_pin_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanPinPackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Pin pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_pin_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/cts-pack", status_code=201)
    async def upload_floorplan_cts_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanCtsPackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("CTS pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_cts_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/routing-pack", status_code=201)
    async def upload_floorplan_routing_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanRoutingPackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Routing pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_routing_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/chunks/missing", status_code=200)
    async def check_floorplan_cas_chunks_missing(request: Request):
        raw = await request.body()
        if len(raw) > _FLOORPLAN_METADATA_LIMIT:
            raise DomainError("CAS missing-chunks request exceeds 4 MiB limit.", code="payload_too_large", status_code=413)
        try:
            body = FloorplanCasMissingInput.model_validate(loads(raw.decode("utf-8")))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("CAS missing-chunks metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(check_missing_floorplan_cas_chunks, db, settings, body)
        return JSONResponse(public(result), status_code=200)

    @app.post("/api/area-power/floorplans/chunks/batch", status_code=201)
    async def upload_floorplan_cas_chunks_batch(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanCasBatchInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("CAS chunk batch metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(
            ingest_floorplan_cas_chunks_batch, db, settings, raw_bytes, filename, body, "vwp_server"
        )
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/floorplans/net-route-pack", status_code=201)
    async def upload_floorplan_net_route_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = FloorplanNetRoutePackInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Net-route pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_floorplan_net_route_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/circuit/chunks/missing", status_code=200)
    async def check_circuit_cas_chunks_missing(request: Request):
        raw = await request.body()
        if len(raw) > _FLOORPLAN_METADATA_LIMIT:
            raise DomainError("Circuit CAS missing-chunks request exceeds 4 MiB limit.", code="payload_too_large", status_code=413)
        try:
            body = CircuitCasMissingInput.model_validate(loads(raw.decode("utf-8")))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Circuit CAS missing-chunks metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(check_missing_circuit_cas_chunks, db, settings, body)
        return JSONResponse(public(result), status_code=200)

    @app.post("/api/area-power/circuit/chunks", status_code=201)
    async def upload_circuit_cas_chunk(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = CircuitCasPartInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Circuit CAS part metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_circuit_cas_part, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/circuit/netlist-pack", status_code=201)
    async def upload_circuit_netlist_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = CircuitPackIndexInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Circuit netlist pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_circuit_netlist_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/circuit/sdc-pack", status_code=201)
    async def upload_circuit_sdc_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _METADATA_LIMIT)
        try:
            body = CircuitPackIndexInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Circuit SDC pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_circuit_sdc_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/timing/summary", status_code=201)
    async def upload_timing_summary(request: Request):
        raw = await request.body()
        if len(raw) > _FLOORPLAN_METADATA_LIMIT:
            raise DomainError("Timing summary exceeds the size limit.", code="file_too_large", status_code=413)
        try:
            body = TimingSummaryIngestInput.model_validate(loads(raw))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Timing summary payload is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_timing_summary, db, settings, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    @app.post("/api/area-power/timing/pack", status_code=201)
    async def upload_timing_pack(request: Request):
        metadata_json, filename, raw_bytes = await _read_multipart_upload(request, _FLOORPLAN_METADATA_LIMIT)
        try:
            body = TimingPackIngestInput.model_validate(loads(metadata_json))
        except (ValueError, TypeError, ValidationError) as exc:
            raise DomainError("Timing pack metadata is invalid.", code="invalid_metadata") from exc
        result = await run_in_threadpool(ingest_timing_pack, db, settings, raw_bytes, filename, body, "vwp_server")
        return JSONResponse(public(result), status_code=201)

    return app
