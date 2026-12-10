"""Lightweight OA Timing / STA service (Zero-DDL, near-zero OA CPU/RAM).

- Reads compact Tier 1 `tm_summary` & `tm_spec` records from `di_area_power_tracking_record`.
- Streams raw `DATIM1` binary packs directly from `di_design_artifact(artifact_kind='timing_map')`
  without decompressing on OA server (user browser decodes natively via `DecompressionStream('gzip')`).
- Supports streaming Timing-to-SDC cross-reference snippet lookup via `oa.sanity_preserved_text`.
"""
from __future__ import annotations

from collections import OrderedDict
from hashlib import sha256
import threading
import time
from typing import Any, Literal
from uuid import UUID

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.sanity_common import ReviewError
from common.area_power.jsonutil import digest, dumps
from common.db_crypto import AAD_ARTIFACT_BYTES, decrypt_blob, encrypt_tracking_payload
from common.design_steps import design_step_order
from common.timing import (
    TimingDrvSummary,
    TimingEndpointRow,
    TimingPathGroupQor,
    TimingPathTrace,
    TimingSpecInput,
    build_qor_from_endpoints,
    diff_timing_packs,
    encode_timing_pack,
    evaluate_timing_spec,
    parse_endpoints_csv,
    parse_native_report_qor,
    parse_native_report_timing,
    parse_paths_jsonl,
    parse_qor_csv,
    query_timing_pack_endpoints,
    read_timing_pack_trace,
    unpack_timing_pack_header,
)
from common.timing.ingest import (
    TimingPackIngestInput,
    TimingSummaryIngestInput,
    ingest_timing_pack,
    ingest_timing_summary,
)


def _iso(val: Any) -> str | None:
    if val is None:
        return None
    return val.isoformat() if hasattr(val, "isoformat") else str(val)


def _tm_spec_dedupe_key(project_id: UUID, block_id: UUID) -> bytes:
    return digest(dumps(["tm_spec", str(project_id), str(block_id)]))


_artifact_table_exists_cache: dict[tuple[str, str], tuple[bool, float]] = {}
_artifact_table_exists_lock = threading.Lock()


def _artifact_table_exists(conn: Any, schema: str) -> bool:
    info = getattr(conn, "info", None)
    dsn_key = str(getattr(info, "dsn", "") or "")
    key = (dsn_key, schema)
    now = time.monotonic()
    with _artifact_table_exists_lock:
        hit = _artifact_table_exists_cache.get(key)
        if hit is not None and hit[1] > now:
            return hit[0]
    row = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS exists",
        (f"{schema}.di_design_artifact",),
    ).fetchone()
    ok = bool(row and row["exists"])
    ttl = 300.0 if ok else 5.0
    with _artifact_table_exists_lock:
        if len(_artifact_table_exists_cache) >= 64:
            _artifact_table_exists_cache.clear()
        _artifact_table_exists_cache[key] = (ok, now + ttl)
    return ok


def get_timing_workspace(
    service: Any,
    project_id: UUID,
    *,
    block_id: UUID | None = None,
) -> dict[str, Any]:
    """Return Timing QoR versions, block specs, and linked Area/Power KPIs for a project/block."""
    schema = service.db.raw.settings.db_schema
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    csv_tbl = sql.Identifier(schema, "di_area_power_csv")

    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=False)
        can_write = True
        try:
            service.authorize(conn, proj, write=True)
        except (DomainError, ReviewError):
            can_write = False

        blocks_rows = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} WHERE record_type='block' AND project_id=%s AND state <> 'archived' ORDER BY created_at"
            ).format(tr_tbl),
            (project_id,),
        ).fetchall()
        blocks = [
            {"id": str(r["id"]), "name": str((r["payload"] or {}).get("name") or r["id"])}
            for r in blocks_rows
        ]
        block_name_by_id = {b["id"]: b["name"] for b in blocks}

        params: list[Any] = [project_id]
        block_clause = ""
        if block_id is not None:
            block_clause = " AND block_id=%s"
            params.append(block_id)

        spec_rows = conn.execute(
            sql.SQL(
                "SELECT id, block_id, revision, payload, updated_at FROM {} "
                "WHERE record_type='tm_spec' AND project_id=%s AND state <> 'archived'" + block_clause
            ).format(tr_tbl),
            tuple(params),
        ).fetchall()
        spec_by_block: dict[str, dict[str, Any]] = {}
        for sr in spec_rows:
            bid = str(sr["block_id"])
            spec_by_block[bid] = {
                "id": str(sr["id"]),
                "block_id": bid,
                "revision": int(sr["revision"]),
                "spec": sr["payload"] or {},
                "updated_at": _iso(sr["updated_at"]),
            }

        tm_rows = conn.execute(
            sql.SQL(
                "SELECT id, block_id, version_id, revision, payload, created_at, updated_at FROM {} "
                "WHERE record_type='tm_summary' AND project_id=%s AND state <> 'archived'" + block_clause +
                " ORDER BY updated_at DESC, id DESC"
            ).format(tr_tbl),
            tuple(params),
        ).fetchall()

        # Fetch latest Area/Power root_summary per version for unified PPA correlation!
        ap_rows = conn.execute(
            sql.SQL(
                "SELECT DISTINCT ON (version_id) version_id, root_summary, created_at "
                "FROM {} WHERE project_id=%s AND state='ready' AND root_summary IS NOT NULL" + block_clause +
                " ORDER BY version_id, created_at DESC"
            ).format(csv_tbl),
            tuple(params),
        ).fetchall()
        ap_by_ver: dict[str, dict[str, Any]] = {}
        for ar in ap_rows:
            rs = ar.get("root_summary") or {}
            metrics = rs.get("metrics") if isinstance(rs, dict) else {}
            if isinstance(metrics, dict):
                ap_by_ver[str(ar["version_id"])] = {
                    "total_area": metrics.get("total_area"),
                    "logic_area": metrics.get("logic_area"),
                    "total_cells": metrics.get("total_cells"),
                    "pwr_all_total_mw": metrics.get("pwr_all_total_mw"),
                    "pwr_all_leakage_mw": metrics.get("pwr_all_leakage_mw"),
                }

    versions: list[dict[str, Any]] = []
    for tr in tm_rows:
        p = tr.get("payload") or {}
        bid = str(tr["block_id"]) if tr.get("block_id") else ""
        vid = str(tr["version_id"]) if tr.get("version_id") else ""
        kpi = p.get("kpi") or {}
        spec_entry = spec_by_block.get(bid)
        spec_eval = evaluate_timing_spec(kpi, spec_entry["spec"] if spec_entry else None)
        versions.append({
            "id": str(tr["id"]),
            "project_id": str(project_id),
            "block_id": bid,
            "block_name": block_name_by_id.get(bid, p.get("native_block_id") or bid),
            "version_id": vid,
            "native_version_id": p.get("native_version_id"),
            "net_ver": p.get("net_ver"),
            "revision": p.get("revision"),
            "layout": p.get("layout"),
            "eco_num": p.get("eco_num"),
            "design_stage": p.get("design_stage") or p.get("eco_num") or "",
            "version_label": p.get("version_label") or p.get("fp_ver") or vid,
            "tool_name": p.get("tool_name") or "primetime",
            "tool_version": p.get("tool_version"),
            "record_revision": int(tr["revision"]),
            "kpi": kpi,
            "spec_eval": spec_eval,
            "timing_pack": p.get("timing_pack"),
            "ppa": ap_by_ver.get(vid),
            "created_at": _iso(tr.get("created_at")),
            "updated_at": _iso(tr.get("updated_at")),
        })

    versions.sort(
        key=lambda v: (
            v["block_name"],
            v.get("net_ver") or "",
            v.get("revision") or "",
            design_step_order(v.get("design_stage") or v.get("eco_num")),
            v.get("updated_at") or "",
        )
    )

    return {
        "project_id": str(project_id),
        "project_name": str((proj.get("payload") or {}).get("name") or project_id),
        "can_write": can_write,
        "blocks": blocks,
        "specs": spec_by_block,
        "versions": versions,
    }


def get_timing_version_detail(service: Any, tm_summary_id: UUID) -> dict[str, Any]:
    """Return full Tier 1 QoR/DRV tables + pack pointer for one `tm_summary` record."""
    schema = service.db.raw.settings.db_schema
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    with service.db.connect() as conn:
        row = service.db.record(conn, tm_summary_id, kind="tm_summary")
        proj = service.db.record(conn, row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        bid = row.get("block_id")
        spec_row = None
        if bid is not None:
            spec_row = conn.execute(
                sql.SQL(
                    "SELECT id, revision, payload, updated_at FROM {} "
                    "WHERE record_type='tm_spec' AND project_id=%s AND block_id=%s AND state <> 'archived' LIMIT 1"
                ).format(tr_tbl),
                (row["project_id"], bid),
            ).fetchone()
    p = row.get("payload") or {}
    kpi = p.get("kpi") or {}
    spec_payload = (spec_row.get("payload") or {}) if spec_row else None
    return {
        "id": str(row["id"]),
        "project_id": str(row["project_id"]),
        "block_id": str(bid) if bid else None,
        "version_id": str(row["version_id"]) if row.get("version_id") else None,
        "native_project_id": p.get("native_project_id"),
        "native_block_id": p.get("native_block_id"),
        "native_version_id": p.get("native_version_id"),
        "net_ver": p.get("net_ver"),
        "revision": p.get("revision"),
        "layout": p.get("layout"),
        "eco_num": p.get("eco_num"),
        "design_stage": p.get("design_stage"),
        "version_label": p.get("version_label") or p.get("fp_ver"),
        "tool_name": p.get("tool_name") or "primetime",
        "tool_version": p.get("tool_version"),
        "kpi": kpi,
        "spec": spec_payload,
        "spec_eval": evaluate_timing_spec(kpi, spec_payload),
        "qor_rows": p.get("qor_rows") or [],
        "drv_rows": p.get("drv_rows") or [],
        "timing_pack": p.get("timing_pack"),
        "metadata": p.get("metadata") or {},
        "updated_at": _iso(row.get("updated_at") or row.get("created_at")),
    }


_TIMING_DECODE_SEMAPHORE = threading.Semaphore(2)
_TIMING_PACK_CACHE_LOCK = threading.Lock()
_TIMING_PACK_CACHE: OrderedDict[tuple[str, str, str], dict[str, Any]] = OrderedDict()
_TIMING_PACK_CACHE_MAX_ITEMS = 3
_TIMING_PACK_CACHE_MAX_BYTES = 32 * 1024 * 1024


def _load_authorized_timing_pack_unpacked(service: Any, tm_summary_id: UUID) -> dict[str, Any]:
    """Authorize `tm_summary_id` and return unpacked `DATIM1` header+body using bounded 32 MiB LRU."""
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    with service.db.connect() as conn:
        row = service.db.record(conn, tm_summary_id, kind="tm_summary")
        proj = service.db.record(conn, row["project_id"], kind="project")
        service.authorize(conn, proj, write=False)
        tp = (row.get("payload") or {}).get("timing_pack")
        if not isinstance(tp, dict) or not tp.get("artifact_id"):
            raise DomainError("No DATIM1 timing pack is attached to this version.", code="not_found", status_code=404)
        art_id = UUID(str(tp["artifact_id"]))
        if not _artifact_table_exists(conn, schema):
            raise DomainError("Design artifact table is not provisioned.", code="not_found", status_code=404)
        meta_row = conn.execute(
            sql.SQL(
                "SELECT area_project_id, sha256 FROM {} "
                "WHERE id=%s AND artifact_kind='timing_map' AND state='active'"
            ).format(tbl),
            (art_id,),
        ).fetchone()
        if not meta_row:
            raise DomainError("Timing pack artifact not found.", code="not_found", status_code=404)
        if meta_row["area_project_id"]:
            art_proj = service.db.record(conn, meta_row["area_project_id"], kind="project")
            service.authorize(conn, art_proj, write=False)
        elif not service.access.development:
            raise DomainError("Timing pack artifact not found.", code="not_found", status_code=404)
        sha_hex = bytes(meta_row["sha256"]).hex()
        ck = (schema, str(art_id), sha_hex)
        with _TIMING_PACK_CACHE_LOCK:
            hit = _TIMING_PACK_CACHE.get(ck)
            if hit is not None:
                _TIMING_PACK_CACHE.move_to_end(ck)
                return hit
        blob_row = conn.execute(
            sql.SQL(
                "SELECT artifact_bytes FROM {} WHERE id=%s AND artifact_kind='timing_map' AND state='active'"
            ).format(tbl),
            (art_id,),
        ).fetchone()
        if not blob_row or blob_row.get("artifact_bytes") is None:
            raise DomainError("Timing pack artifact not found.", code="not_found", status_code=404)
        raw = decrypt_blob(blob_row["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
    unpacked = unpack_timing_pack_header(raw)
    body_len = len(unpacked.get("_raw_body") or b"")
    if body_len <= _TIMING_PACK_CACHE_MAX_BYTES:
        with _TIMING_PACK_CACHE_LOCK:
            _TIMING_PACK_CACHE[ck] = unpacked
            _TIMING_PACK_CACHE.move_to_end(ck)
            while len(_TIMING_PACK_CACHE) > _TIMING_PACK_CACHE_MAX_ITEMS or sum(
                len(v.get("_raw_body") or b"") for v in _TIMING_PACK_CACHE.values()
            ) > _TIMING_PACK_CACHE_MAX_BYTES:
                if len(_TIMING_PACK_CACHE) <= 1:
                    break
                _TIMING_PACK_CACHE.popitem(last=False)
    return unpacked


def query_timing_version_endpoints(
    service: Any,
    tm_summary_id: UUID,
    *,
    scenario: str | None = None,
    check_type: str | None = None,
    path_group: str | None = None,
    viol_only: bool = True,
    q: str = "",
    offset: int = 0,
    limit: int = 50,
) -> dict[str, Any]:
    with _TIMING_DECODE_SEMAPHORE:
        unpacked = _load_authorized_timing_pack_unpacked(service, tm_summary_id)
        return query_timing_pack_endpoints(
            unpacked,
            scenario=scenario,
            check_type=check_type,
            path_group=path_group,
            viol_only=viol_only,
            query=q,
            offset=offset,
            limit=limit,
        )


def get_timing_version_trace(
    service: Any,
    tm_summary_id: UUID,
    trace_index: int,
) -> dict[str, Any]:
    with _TIMING_DECODE_SEMAPHORE:
        unpacked = _load_authorized_timing_pack_unpacked(service, tm_summary_id)
        return read_timing_pack_trace(unpacked, trace_index)


def diff_timing_versions(
    service: Any,
    tm_summary_id: UUID,
    baseline_tm_summary_id: UUID,
    *,
    status: str = "ALL",
    offset: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    with _TIMING_DECODE_SEMAPHORE:
        base_unpacked = _load_authorized_timing_pack_unpacked(service, baseline_tm_summary_id)
        curr_unpacked = _load_authorized_timing_pack_unpacked(service, tm_summary_id)
        return diff_timing_packs(base_unpacked, curr_unpacked, status=status, offset=offset, limit=limit)


def read_timing_artifact_binary(service: Any, artifact_id: UUID) -> dict[str, Any]:
    """Read raw `DATIM1` bytes from `di_design_artifact(artifact_kind='timing_map')` with zero OA decompression."""
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    with service.db.connect() as conn:
        if not _artifact_table_exists(conn, schema):
            raise DomainError("Design artifact table is not provisioned.", code="not_found", status_code=404)
        row = conn.execute(
            sql.SQL(
                "SELECT area_project_id, mime_type, sha256, byte_length, artifact_bytes "
                "FROM {} WHERE id=%s AND artifact_kind='timing_map' AND state='active'"
            ).format(tbl),
            (artifact_id,),
        ).fetchone()
        if not row:
            raise DomainError("Timing pack artifact not found.", code="not_found", status_code=404)
        if row["area_project_id"]:
            proj = service.db.record(conn, row["area_project_id"], kind="project")
            service.authorize(conn, proj, write=False)
        elif not service.access.development:
            raise DomainError("Timing pack artifact not found.", code="not_found", status_code=404)
        raw = decrypt_blob(row["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
        return {
            "bytes": raw,
            "mime_type": row["mime_type"],
            "etag": bytes(row["sha256"]).hex(),
            "byte_length": len(raw),
        }


def save_timing_spec(
    service: Any,
    project_id: UUID,
    block_id: UUID,
    body: TimingSpecInput,
    actor: str,
) -> dict[str, Any]:
    """Create or update block target timing spec (`tm_spec`) with write authorization."""
    schema = service.db.raw.settings.db_schema
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    dkey = _tm_spec_dedupe_key(project_id, block_id)
    payload = body.model_dump(mode="python")

    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        advisory_lock(conn, dkey)
        existing = existing_dedupe(service.db.raw, conn, "tm_spec", dkey, lock=True)
        if existing is not None:
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET payload=%s::jsonb, revision=revision+1, updated_by=%s, updated_at=CURRENT_TIMESTAMP, state='active' WHERE id=%s"
                ).format(tr_tbl),
                (dumps(encrypt_tracking_payload("tm_spec", payload)), actor, existing["id"]),
            )
            spec_id = str(existing["id"])
            rev = int(existing["revision"]) + 1
        else:
            row = service.db.raw.insert_record(
                conn,
                "tm_spec",
                payload,
                actor,
                project_id=project_id,
                block_id=block_id,
                dedupe_key=dkey,
                state="active",
            )
            spec_id = str(row["id"])
            rev = int(row["revision"])
    return {"id": spec_id, "project_id": str(project_id), "block_id": str(block_id), "revision": rev, "spec": payload}


class TimingWebUploadInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, min_length=1, max_length=200)
    net_ver: str | None = Field(default=None, min_length=1, max_length=200)
    revision: str | None = Field(default=None, min_length=1, max_length=200)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, min_length=1, max_length=100)
    register_version: bool = False
    tool_name: str = Field(default="primetime", min_length=1, max_length=100)
    time_unit: Literal["ps", "ns"] = "ps"
    qor_csv: str | None = None
    qor_report_text: str | None = None
    endpoints_csv: str | None = None
    paths_jsonl: str | None = None
    timing_report_text: str | None = None
    scenario: str = Field(default="default", min_length=1, max_length=200)


def ingest_timing_web_upload(
    service: Any,
    project_id: UUID,
    body: TimingWebUploadInput,
    actor: str,
) -> dict[str, Any]:
    """Quick interactive web upload (CSV or native PrimeTime/Tempus text) -> encodes `DATIM1` and persists."""
    schema = service.db.raw.settings.db_schema
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    with service.db.connect() as conn:
        proj = service.db.record(conn, project_id, kind="project")
        service.authorize(conn, proj, write=True)
        proj_payload = proj.get("payload") or {}
        native_pid = proj_payload.get("sanity_project_id")
        allowed_project_keys = {
            val.strip()
            for val in (proj_payload.get("name"), native_pid, str(project_id))
            if isinstance(val, str) and val.strip()
        }
        host_projects = getattr(getattr(service, "access", None), "projects", None) or {}
        host_proj = host_projects.get(native_pid) if isinstance(native_pid, str) else None
        if isinstance(host_proj, dict) and isinstance(host_proj.get("name"), str) and host_proj["name"].strip():
            allowed_project_keys.add(host_proj["name"].strip())
        req_project = body.project.strip()
        if not req_project or req_project not in allowed_project_keys:
            raise DomainError(
                "Upload project does not match the authorized project scope.",
                code="scope_mismatch",
                status_code=403,
            )
        canonical_project = str(native_pid or proj_payload.get("name") or req_project).strip()

        block_rows = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type='block' AND project_id=%s AND state='active' AND entity_id = id"
            ).format(tr_tbl),
            (project_id,),
        ).fetchall()
        host_block_names: dict[str, str] = {}
        if isinstance(host_proj, dict):
            for hb in host_proj.get("blocks") or []:
                if isinstance(hb, dict) and isinstance(hb.get("id"), str) and isinstance(hb.get("name"), str):
                    host_block_names[hb["id"]] = hb["name"].strip()
        req_block = body.block.strip()
        matched_blocks = []
        for row in block_rows:
            bp = row.get("payload") or {}
            native_bid = bp.get("sanity_block_id")
            allowed_block_keys = {
                val.strip()
                for val in (
                    str(row["id"]),
                    bp.get("name"),
                    native_bid,
                    host_block_names.get(native_bid) if isinstance(native_bid, str) else None,
                )
                if isinstance(val, str) and val.strip()
            }
            if req_block and req_block in allowed_block_keys:
                matched_blocks.append(row)
        if not matched_blocks:
            raise DomainError(
                "Target block was not found under the authorized project.",
                code="block_not_found",
                status_code=404,
            )
        if len(matched_blocks) > 1:
            raise DomainError(
                "Multiple blocks match the requested block name.",
                code="catalog_ambiguous",
                status_code=409,
            )
        block_row = service.db.record(conn, matched_blocks[0]["id"], kind="block")
        service.authorize(conn, block_row, write=True)
        block_payload = block_row.get("payload") or {}
        canonical_block = str(
            block_payload.get("sanity_block_id") or block_payload.get("name") or req_block
        ).strip()

    qor_rows: list[TimingPathGroupQor] = []
    drv_rows: list[TimingDrvSummary] = []
    endpoints: list[TimingEndpointRow] = []
    traces: list[TimingPathTrace] = []

    if body.qor_csv:
        q, d = parse_qor_csv(body.qor_csv.encode("utf-8"), default_unit=body.time_unit)
        qor_rows.extend(q)
        drv_rows.extend(d)
    if body.qor_report_text:
        q, d = parse_native_report_qor(body.qor_report_text, scenario=body.scenario, time_unit=body.time_unit)
        qor_rows.extend(q)
        drv_rows.extend(d)
    if body.endpoints_csv:
        endpoints.extend(parse_endpoints_csv(body.endpoints_csv.encode("utf-8"), default_unit=body.time_unit))
    if body.paths_jsonl:
        traces.extend(parse_paths_jsonl(body.paths_jsonl.encode("utf-8")))
    if body.timing_report_text:
        base_off = len(endpoints)
        eps, trs = parse_native_report_timing(body.timing_report_text, scenario=body.scenario, time_unit=body.time_unit)
        endpoints.extend(eps)
        for t in trs:
            traces.append(TimingPathTrace(endpoint_index=base_off + t.endpoint_index, stages=t.stages))

    if not qor_rows and endpoints:
        qor_rows = build_qor_from_endpoints(endpoints)
    if not qor_rows and not drv_rows and not endpoints and not traces:
        raise DomainError("No valid timing data found in upload.", code="invalid_timing_input", status_code=422)

    scope_kwargs = {
        "project": canonical_project,
        "block": canonical_block,
        "version": body.version,
        "net_ver": body.net_ver,
        "revision": body.revision,
        "layout": body.layout,
        "eco_num": body.eco_num,
        "register_version": body.register_version,
        "tool_name": body.tool_name,
    }
    raw_db = service.db.raw
    settings = raw_db.settings
    if endpoints or traces:
        pack_bytes = encode_timing_pack(endpoints, traces)
        pack_sha = sha256(pack_bytes).hexdigest()
        req = TimingPackIngestInput(
            **scope_kwargs,
            sha256=pack_sha,
            qor_rows=qor_rows,
            drv_rows=drv_rows,
        )
        return ingest_timing_pack(raw_db, settings, pack_bytes, f"{body.block}_web.datim", req, actor)
    req_sum = TimingSummaryIngestInput(
        **scope_kwargs,
        time_unit="ps",
        qor_rows=qor_rows,
        drv_rows=drv_rows,
    )
    return ingest_timing_summary(raw_db, settings, req_sum, actor)


class TimingSdcLookupInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    startpoint: str = Field(default="", max_length=1024)
    endpoint: str = Field(default="", max_length=1024)
    launch_clock: str = Field(default="", max_length=160)
    capture_clock: str = Field(default="", max_length=160)
    path_group: str = Field(default="", max_length=160)
    max_snippets: int = Field(default=6, ge=1, le=20)


def lookup_timing_sdc_snippets(
    service: Any,
    host_db: Any,
    tm_summary_id: UUID,
    body: TimingSdcLookupInput,
) -> dict[str, Any]:
    """Cross-reference a timing path against preserved SDC files for this version (streaming, low OA RAM)."""
    detail = get_timing_version_detail(service, tm_summary_id)
    native_vid = detail.get("native_version_id")
    if not native_vid or host_db is None:
        return {"available": False, "snippets": [], "reason": "No linked Sanity/GCA version with preserved SDC."}

    from common.sanity_group_anatomy import extract_structured_snippets
    from oa.sanity_preserved_text import enrich as _enrich_unused, read as _read_unused

    rows = host_db.execute(
        "SELECT payload FROM {oa} WHERE record_type='WS_REPORT' AND payload->>'version_id'=%s "
        "ORDER BY created_at DESC LIMIT 8",
        (native_vid,),
    ).fetchall()

    synthetic_records = [{
        "id": "timing-query",
        "fields": {
            "object": body.endpoint,
            "ViolationSource": body.startpoint,
            "clock": body.capture_clock or body.launch_clock,
            "code": body.path_group,
        },
        "raw": f"{body.startpoint} {body.endpoint} {body.launch_clock} {body.capture_clock}",
    }]

    snippets: list[dict[str, Any]] = []
    source_count = 0
    for r in rows:
        report = r["payload"] or {}
        preserved = [f for f in report.get("preserved_sources") or [] if f.get("content_available_to_ai")]
        if not preserved:
            continue
        source_count += len(preserved)
        try:
            # Prefer streaming preserved evidence if present in this branch; fallback to read().
            import oa.sanity_preserved_text as opt
            if hasattr(opt, "stream_preserved_evidence"):
                pe = opt.stream_preserved_evidence(host_db, report)
            else:
                pe = [{"source_id": f["id"], "segments": opt.read(host_db, report, f["id"])[1]} for f in preserved]
            found = extract_structured_snippets(pe, synthetic_records, max_snippets=body.max_snippets)
            snippets.extend(found)
        except Exception:
            continue
        if len(snippets) >= body.max_snippets:
            break

    return {
        "available": source_count > 0,
        "preserved_source_count": source_count,
        "snippets": snippets[: body.max_snippets],
    }
