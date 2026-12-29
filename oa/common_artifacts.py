"""Shared OA artifact binary readers (table + temp fallback + CAS delta + ETag) and host DB helper."""
from __future__ import annotations

import base64
from contextlib import contextmanager
from typing import Any, Callable, Iterator
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists
from common.area_power.errors import DomainError
from common.floorplan.cas_delta import (
    is_cas_delta_bytes,
    is_cas_delta_metadata,
    resolve_cas_artifact_bytes,
)
from common.floorplan.temp_artifact_fallback import is_temp_fallback_enabled, temp_get_artifact
from common.sanity_db import Database as HostDatabase


@contextmanager
def host_db_context(
    identity: object,
    *,
    transaction: bool = False,
    optional: bool = False,
) -> Iterator[Any]:
    """Yield the request-scoped `store.db` if active on `identity`, else open `HostDatabase('oa')`."""
    store = getattr(identity, "access", None)
    if store is not None and getattr(store, "db", None) is not None:
        yield store.db
        return
    try:
        with HostDatabase("oa") as host:
            if transaction:
                with host.transaction():
                    yield host
            else:
                yield host
    except Exception:
        if optional:
            yield None
        else:
            raise


def decode_artifact_bytes(val: Any) -> bytes:
    if isinstance(val, memoryview):
        return bytes(val)
    if isinstance(val, (bytes, bytearray)):
        return bytes(val)
    if isinstance(val, str):
        return base64.b64decode(val)
    return b""


def _is_timing_temp_row(row: dict[str, Any]) -> bool:
    if row.get("artifact_kind") == "timing_map":
        return True
    vname = str(row.get("view_name") or "")
    if vname.startswith("cas_chunk:timing_pack:"):
        return True
    meta = row.get("metadata")
    if isinstance(meta, dict) and (
        meta.get("pack_family") == "timing_pack" or meta.get("format") in ("DATIM1", "DATIM2")
    ):
        return True
    return False


def fetch_artifact_resolved_bytes(
    conn: Any,
    schema: str,
    artifact_id: UUID | str,
    *,
    table_exists: bool | None = None,
    use_circuit_temp_fallback: bool = False,
    preloaded_metadata: dict[str, Any] | None = None,
    project_id: str | None = None,
    block_id: str | None = None,
    pack_family: str | None = None,
    artifact_kind: str | None = "routing",
) -> tuple[bytes | None, dict[str, Any]]:
    """Fetch single artifact bytes from `di_design_artifact` (or temp fallback) and reconstruct `DAFPDLT1` deltas."""
    uid = artifact_id if isinstance(artifact_id, UUID) else UUID(str(artifact_id))
    if use_circuit_temp_fallback:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        trow = conn.execute(
            sql.SQL(
                "SELECT payload->>'artifact_bytes_b64' AS b64, payload->'metadata' AS metadata "
                "FROM {} WHERE id=%s"
            ).format(tr_tbl),
            (uid,),
        ).fetchone()
        if not trow:
            return None, {}
        raw_b = decode_artifact_bytes(trow.get("b64") or "")
        rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else preloaded_metadata
        if is_cas_delta_bytes(raw_b):
            raw_b = resolve_cas_artifact_bytes(
                conn,
                schema,
                raw_bytes=raw_b,
                metadata=rmeta,
                artifact_id=uid,
                project_id=project_id,
                block_id=block_id,
                pack_family=pack_family,
                artifact_kind=artifact_kind,
            )
        return raw_b, {"id": uid, "metadata": rmeta or {}}

    has_table = design_artifact_table_exists(conn, schema) if table_exists is None else table_exists
    row: dict[str, Any] | None = None
    from_table = False
    if has_table:
        tbl = sql.Identifier(schema, "di_design_artifact")
        row = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, area_project_id, title, view_name, mime_type, "
                "sha256, metadata, artifact_bytes "
                "FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (uid,),
        ).fetchone()
        from_table = row is not None
    if row is None:
        t_row = temp_get_artifact(conn, schema, uid, include_bytes=True)
        if t_row and t_row.get("state") == "active":
            row = t_row
    if not row or row.get("artifact_bytes") is None:
        return None, {}

    raw_bytes = decode_artifact_bytes(row["artifact_bytes"])
    rmeta = row.get("metadata") if isinstance(row.get("metadata"), dict) else (preloaded_metadata or {})
    if is_cas_delta_metadata(rmeta) or is_cas_delta_bytes(raw_bytes):
        raw_bytes = resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=raw_bytes,
            metadata=rmeta,
            artifact_id=uid,
            project_id=project_id or (str(row.get("project_id") or "") or None),
            block_id=block_id or (str(row.get("block_id") or "") or None),
            pack_family=pack_family,
            artifact_kind=artifact_kind if from_table else None,
        )
    return raw_bytes, row


def read_authorized_artifact_binary(
    service: Any,
    artifact_id: UUID,
    *,
    byte_offset: int | None = None,
    byte_length: int | None = None,
    accept_gzip: bool = False,
    if_none_match: str | None = None,
    timing_only: bool = False,
    pack_family: str | None = None,
    decompress_svg_fn: Callable[[bytes], bytes] | None = None,
    not_found_msg: str = "Artifact not found.",
) -> dict[str, Any]:
    """Read authorized artifact bytes (full or TOAST byte-range slice) with ETag short-circuit,
    `temp_get_artifact` fallback, and transparent `DAFPDLT1` CAS delta reconstruction."""
    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    tr_tbl = service.db.table("di_area_power_tracking_record")
    want_slice = byte_offset is not None or byte_length is not None
    clean_inm = (if_none_match or "").strip().strip('"')
    if want_slice and (byte_offset is None or byte_offset < 0 or byte_length is None or byte_length <= 0):
        raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)

    timing_sql = (
        sql.SQL(" AND (a.artifact_kind='timing_map' OR a.view_name LIKE 'cas_chunk:timing_pack:%%')")
        if timing_only
        else sql.SQL("")
    )

    def _auth_joined(conn: Any, area_pid: UUID | None, proj_row: dict[str, Any] | None) -> None:
        auth_fn = getattr(service, "authorize_joined_project", None)
        if auth_fn is not None:
            auth_fn(conn, area_pid, proj_row, not_found_msg=not_found_msg)
        elif area_pid:
            if proj_row is None:
                raise DomainError("Record not found", "not_found", 404)
            cache = getattr(service.db, "_record_cache", None)
            if isinstance(cache, dict):
                cache[(id(conn), str(area_pid))] = proj_row
            service.authorize(conn, proj_row, write=False)
        elif service.access is not None and not service.access.development:
            raise DomainError(not_found_msg, code="not_found", status_code=404)

    with service.db.connect() as conn:
        table_exists = design_artifact_table_exists(conn, schema)
        if not table_exists and not is_temp_fallback_enabled():
            raise DomainError(not_found_msg, code="not_found", status_code=404)

        row: dict[str, Any] | None = None
        from_table = False
        already_authorized = False

        if table_exists and clean_inm and not want_slice:
            meta_row = conn.execute(
                sql.SQL(
                    "SELECT a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                    "octet_length(a.artifact_bytes) AS total_length, "
                    "to_jsonb(p) AS _proj_row "
                    "FROM {} a "
                    "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                    "WHERE a.id=%s AND a.state='active'"
                ).format(tbl, tr_tbl)
                + timing_sql,
                (artifact_id,),
            ).fetchone()
            if meta_row is not None:
                _auth_joined(conn, meta_row["area_project_id"], meta_row.get("_proj_row"))
                already_authorized = True
                rmeta = meta_row.get("metadata") if isinstance(meta_row.get("metadata"), dict) else {}
                sha_hex = (
                    str(rmeta.get("sha256") or bytes(meta_row["sha256"]).hex()).lower()
                    if rmeta
                    else bytes(meta_row["sha256"]).hex()
                )
                eff_total = (
                    int(rmeta.get("logical_byte_length") or meta_row["total_length"] or 0)
                    if rmeta
                    else int(meta_row["total_length"] or 0)
                )
                if clean_inm == sha_hex or (accept_gzip and clean_inm == sha_hex + "-gz"):
                    return {
                        "not_modified": True,
                        "bytes": b"",
                        "mime_type": meta_row["mime_type"],
                        "etag": clean_inm,
                        "total_length": eff_total,
                        "byte_length": eff_total,
                    }

        if table_exists:
            if want_slice:
                assert byte_offset is not None and byte_length is not None
                row = conn.execute(
                    sql.SQL(
                        "SELECT a.project_id, a.block_id, a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                        "octet_length(a.artifact_bytes) AS total_length, "
                        "CASE WHEN a.metadata->>'delta_magic' = 'DAFPDLT1' THEN a.artifact_bytes "
                        "     ELSE substring(a.artifact_bytes FROM %s FOR %s) END AS artifact_bytes, "
                        "to_jsonb(p) AS _proj_row "
                        "FROM {} a "
                        "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                        "WHERE a.id=%s AND a.state='active'"
                    ).format(tbl, tr_tbl)
                    + timing_sql,
                    (byte_offset + 1, byte_length, artifact_id),
                ).fetchone()
            else:
                row = conn.execute(
                    sql.SQL(
                        "SELECT a.project_id, a.block_id, a.area_project_id, a.mime_type, a.sha256, a.metadata, "
                        "octet_length(a.artifact_bytes) AS total_length, "
                        "a.artifact_bytes, to_jsonb(p) AS _proj_row "
                        "FROM {} a "
                        "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                        "WHERE a.id=%s AND a.state='active'"
                    ).format(tbl, tr_tbl)
                    + timing_sql,
                    (artifact_id,),
                ).fetchone()
            from_table = row is not None

        if not row:
            t_row = temp_get_artifact(conn, schema, artifact_id, include_bytes=True)
            if t_row and t_row.get("state") == "active" and (not timing_only or _is_timing_temp_row(t_row)):
                row = t_row
        if not row:
            raise DomainError(not_found_msg, code="not_found", status_code=404)

        if not already_authorized:
            if from_table:
                _auth_joined(conn, row["area_project_id"], row.get("_proj_row"))
            elif row.get("area_project_id"):
                proj = service.db.record(conn, row["area_project_id"], kind="project")
                service.authorize(conn, proj, write=False)
            elif service.access is not None and not service.access.development:
                raise DomainError(not_found_msg, code="not_found", status_code=404)

        row_meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        raw_sha = row.get("sha256")
        phys_hex = bytes(raw_sha).hex() if raw_sha else ""
        sha_hex = str(row_meta.get("sha256") or phys_hex).lower() if row_meta else phys_hex

        if not from_table and clean_inm and not want_slice:
            if clean_inm == sha_hex or (accept_gzip and clean_inm == sha_hex + "-gz"):
                fb_len = int(row_meta.get("logical_byte_length") or len(row.get("artifact_bytes") or b""))
                return {
                    "not_modified": True,
                    "bytes": b"",
                    "mime_type": row["mime_type"],
                    "etag": clean_inm,
                    "total_length": fb_len,
                    "byte_length": fb_len,
                }

        is_delta_row = is_cas_delta_metadata(row_meta) or (
            row.get("artifact_bytes") is not None and is_cas_delta_bytes(bytes(row["artifact_bytes"]))
        )
        reconstructed_delta: bytes | None = None
        if is_delta_row:
            reconstructed_delta = resolve_cas_artifact_bytes(
                conn,
                schema,
                raw_bytes=bytes(row["artifact_bytes"]),
                metadata=row_meta,
                artifact_id=artifact_id,
                project_id=str(row.get("project_id") or "") or None,
                block_id=str(row.get("block_id") or "") or None,
                pack_family=pack_family,
                artifact_kind="routing" if from_table else None,
            )

        if want_slice:
            assert byte_offset is not None and byte_length is not None
            if reconstructed_delta is not None:
                total_len = len(reconstructed_delta)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = reconstructed_delta[byte_offset : byte_offset + byte_length]
            elif from_table:
                total_len = int(row["total_length"] or 0)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = bytes(row["artifact_bytes"])
            else:
                full_fb = bytes(row["artifact_bytes"])
                total_len = len(full_fb)
                if byte_offset >= total_len:
                    raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                slice_bytes = full_fb[byte_offset : byte_offset + byte_length]
            end_inclusive = byte_offset + len(slice_bytes) - 1
            return {
                "bytes": slice_bytes,
                "mime_type": row["mime_type"],
                "etag": f"{sha_hex}-r{byte_offset}-{end_inclusive}",
                "total_length": total_len,
                "byte_length": len(slice_bytes),
                "start": byte_offset,
                "end": end_inclusive,
            }

        full_bytes = reconstructed_delta if reconstructed_delta is not None else bytes(row["artifact_bytes"])
        if decompress_svg_fn is not None and row["mime_type"] == "image/svg+xml" and full_bytes.startswith(b"\x1f\x8b"):
            if accept_gzip:
                return {
                    "bytes": full_bytes,
                    "mime_type": row["mime_type"],
                    "etag": sha_hex + "-gz",
                    "total_length": len(full_bytes),
                    "byte_length": len(full_bytes),
                    "content_encoding": "gzip",
                }
            full_bytes = decompress_svg_fn(full_bytes)
        return {
            "bytes": full_bytes,
            "mime_type": row["mime_type"],
            "etag": sha_hex,
            "total_length": len(full_bytes),
            "byte_length": len(full_bytes),
        }
