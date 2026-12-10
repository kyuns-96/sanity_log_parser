"""TEMPORARY ARTIFACT FALLBACK (`di_area_power_tracking_record` -> `record_type='fp_artifact_tmp'`).

PURPOSE:
- Allows VWP-bridge and OA Floorplan Review to operate immediately BEFORE the DBA provisions
  `<schema>.di_design_artifact` in PostgreSQL, using only the already-provisioned
  `<schema>.di_area_power_tracking_record` table.
- Raw DEF/LEF/GDS/OAS files remain strictly forbidden (`reject_raw_def_or_lef` runs before this).

HOW IT SWITCHES / HOW TO DELETE LATER:
1. Automatic switch-over (`FLOORPLAN_TEMP_FALLBACK=auto`, default):
   - As soon as `<schema>.di_design_artifact` exists in PostgreSQL, new uploads automatically go
     to `di_design_artifact`, while any older `fp_artifact_tmp` rows remain readable (or can be
     migrated in place with identical UUIDs via `migrate_temp_artifacts_to_table(conn, schema)`).
   - Set `FLOORPLAN_TEMP_FALLBACK=0` to disable this fallback immediately without code edits.
2. Clean permanent removal (after `di_design_artifact` is provisioned):
   - Optional data migration (preserves all existing Floorplan versions/reviews/proposals):
       `python -c "... migrate_temp_artifacts_to_table(conn, schema)"`
   - Run `grep -rn "TEMP_ARTIFACT_FALLBACK" common/ vwp_bridge/ oa/` to remove the 4 tagged hooks
     in `vwp_bridge/area_power/floorplan_ingest.py`, `oa/floorplan/service.py`, and UI badge.
   - Delete this file (`common/floorplan/temp_artifact_fallback.py`).
"""
from __future__ import annotations

import base64
from hashlib import sha256
import logging
import os
import threading
import time
from typing import Any, Sequence
from uuid import UUID
import zlib

import psycopg
from psycopg import sql

from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.design_steps import is_vector_master_view_name

LOG = logging.getLogger("common.floorplan.temp_artifact_fallback")

TEMP_RECORD_TYPE = "fp_artifact_tmp"
MAX_TEMP_ARTIFACT_BYTES = 4 * 1024 * 1024  # 4 MiB uncompressed cap while riding JSONB
_TEMP_EMPTY_CACHE: dict[str, float] = {}
_TEMP_EMPTY_CACHE_LOCK = threading.Lock()
_TEMP_EMPTY_CACHE_TTL_SEC = 60.0


def invalidate_temp_empty_cache(schema: str | None = None) -> None:
    with _TEMP_EMPTY_CACHE_LOCK:
        if schema is None:
            _TEMP_EMPTY_CACHE.clear()
        else:
            _TEMP_EMPTY_CACHE.pop(schema, None)


def is_temp_fallback_enabled() -> bool:
    """Return True unless explicitly disabled via FLOORPLAN_TEMP_FALLBACK=0/false/off."""
    raw = os.environ.get("FLOORPLAN_TEMP_FALLBACK", "auto").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


def should_write_temp_fallback(table_exists: bool) -> bool:
    """Write to `fp_artifact_tmp` when `di_design_artifact` is absent (or forced via =force/1)."""
    raw = os.environ.get("FLOORPLAN_TEMP_FALLBACK", "auto").strip().lower()
    if raw in ("0", "false", "off", "no", "disabled"):
        return False
    if raw in ("1", "true", "force", "only"):
        return True
    return not table_exists


def _compress_b64(data: bytes | None) -> str | None:
    if not data:
        return None
    return base64.b64encode(zlib.compress(data, level=6)).decode("ascii")


def _decompress_b64(encoded: str | None) -> bytes:
    if not encoded:
        return b""
    return zlib.decompress(base64.b64decode(encoded.encode("ascii")))


def temp_insert_artifact(
    conn: Any,
    schema: str,
    *,
    artifact_id: UUID,
    project_id: str,
    block_id: str,
    fp_ver: str | None = None,
    version_id: str | None = None,
    design_stage: str | None = None,
    tool_name: str | None = None,
    net_ver: str | None,
    revision: str | None,
    eco_num: str | None,
    layout: str | None,
    area_project_id: UUID | None,
    area_block_id: UUID | None,
    area_version_id: UUID | None,
    area_upload_id: UUID | None,
    artifact_kind: str,
    view_name: str,
    title: str,
    caption: str,
    metadata: dict[str, Any],
    original_filename: str,
    mime_type: str,
    width_px: int | None,
    height_px: int | None,
    artifact_bytes: bytes,
    thumbnail_bytes: bytes | None,
    uploaded_by: str,
) -> dict[str, Any]:
    if len(artifact_bytes) > MAX_TEMP_ARTIFACT_BYTES:
        raise DomainError(
            "Temporary DB fallback mode caps Floorplan SVG/attachments at 4 MiB until di_design_artifact is created.",
            code="file_too_large",
            status_code=413,
        )
    actor = (uploaded_by or "").strip() or "system"
    digest_hex = sha256(artifact_bytes).hexdigest()
    version_tag = (version_id or "").strip() or (f"fp:{fp_ver}" if fp_ver else "")
    stage_key = (design_stage or "").strip()
    dedupe_key = digest(
        [TEMP_RECORD_TYPE, project_id, block_id, version_tag, stage_key, artifact_kind, view_name, digest_hex]
    )
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")

    existing = conn.execute(
        sql.SQL("SELECT id, state, payload FROM {} WHERE record_type=%s AND dedupe_key=%s FOR UPDATE").format(tr_tbl),
        (TEMP_RECORD_TYPE, dedupe_key),
    ).fetchone()

    if existing and existing["state"] == "active":
        return {
            "id": existing["id"],
            "deduplicated": True,
            "byte_length": int((existing["payload"] or {}).get("byte_length") or len(artifact_bytes)),
            "storage_mode": "temp_tracking_fallback",
        }

    if is_vector_master_view_name(view_name, design_stage) and artifact_kind == "floorplan":
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', row_version=row_version+1, updated_at=CURRENT_TIMESTAMP, updated_by=%s "
                "WHERE record_type=%s AND state='active' "
                "AND payload->>'native_project_id'=%s AND payload->>'native_block_id'=%s "
                "AND payload->>'version_id'=%s AND COALESCE(payload->>'design_stage', '')=%s "
                "AND payload->>'artifact_kind'='floorplan' "
                "AND payload->>'view_name'=%s"
            ).format(tr_tbl),
            (actor, TEMP_RECORD_TYPE, project_id, block_id, version_tag, stage_key, view_name),
        )

    if existing:
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='active', row_version=row_version+1, updated_at=CURRENT_TIMESTAMP, updated_by=%s WHERE id=%s"
            ).format(tr_tbl),
            (actor, existing["id"]),
        )
        invalidate_temp_empty_cache(schema)
        return {
            "id": existing["id"],
            "deduplicated": True,
            "byte_length": int((existing["payload"] or {}).get("byte_length") or len(artifact_bytes)),
            "storage_mode": "temp_tracking_fallback",
        }

    payload = {
        "native_project_id": project_id,
        "native_block_id": block_id,
        "version_id": version_tag,
        "fp_ver": fp_ver or "",
        "design_stage": design_stage,
        "tool_name": tool_name,
        "net_ver": net_ver,
        "revision": revision,
        "eco_num": eco_num,
        "layout": layout,
        "artifact_kind": artifact_kind,
        "view_name": view_name,
        "title": title,
        "caption": caption,
        "metadata": metadata,
        "original_filename": original_filename,
        "mime_type": mime_type,
        "width_px": width_px,
        "height_px": height_px,
        "sha256_hex": digest_hex,
        "byte_length": len(artifact_bytes),
        "artifact_zlib_b64": _compress_b64(artifact_bytes),
        "thumbnail_zlib_b64": _compress_b64(thumbnail_bytes),
    }

    conn.execute(
        sql.SQL(
            "INSERT INTO {} ("
            "id, record_type, entity_id, revision, payload_schema_version, row_version, "
            "project_id, version_id, block_id, upload_id, dedupe_key, state, payload, created_by, updated_by"
            ") VALUES (%s, %s, %s, 1, 1, 1, %s, %s, %s, %s, %s, 'active', %s::jsonb, %s, %s)"
        ).format(tr_tbl),
        (
            artifact_id,
            TEMP_RECORD_TYPE,
            artifact_id,
            area_project_id,
            area_version_id,
            area_block_id,
            area_upload_id,
            dedupe_key,
            dumps(payload),
            actor,
            actor,
        ),
    )
    invalidate_temp_empty_cache(schema)
    return {
        "id": artifact_id,
        "deduplicated": False,
        "byte_length": len(artifact_bytes),
        "storage_mode": "temp_tracking_fallback",
    }


_INTERNAL_PACK_VIEW_REGEX = (
    r"^(?:[^:]+:)?(cell_pack|cell_name_pack|pin_pack|cts_pack|routing_pack|net_route_pack|cas_chunk):"
)


def has_temp_artifacts_for_scope(
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID | None,
    area_block_id: UUID | None,
) -> bool:
    """Fast index-only probe checking whether any active `fp_artifact_tmp` rows exist in scope."""
    if not is_temp_fallback_enabled() or not area_project_id or not area_block_id:
        return False
    now = time.monotonic()
    with _TEMP_EMPTY_CACHE_LOCK:
        empty_ts = _TEMP_EMPTY_CACHE.get(schema)
        if empty_ts is not None and (now - empty_ts) < _TEMP_EMPTY_CACHE_TTL_SEC:
            return False
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    row = conn.execute(
        sql.SQL(
            "SELECT "
            "EXISTS(SELECT 1 FROM {} WHERE record_type=%s AND state='active' LIMIT 1) AS any_active, "
            "EXISTS(SELECT 1 FROM {} WHERE record_type=%s AND project_id=%s AND block_id=%s AND state='active' LIMIT 1) AS scope_active"
        ).format(tr_tbl, tr_tbl),
        (TEMP_RECORD_TYPE, TEMP_RECORD_TYPE, area_project_id, area_block_id),
    ).fetchone()
    if not row or not row.get("any_active"):
        with _TEMP_EMPTY_CACHE_LOCK:
            _TEMP_EMPTY_CACHE[schema] = now
        return False
    invalidate_temp_empty_cache(schema)
    return bool(row.get("scope_active"))


def temp_list_version_artifacts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    design_stage: str | None = None,
    area_project_id: UUID | None = None,
    area_block_id: UUID | None = None,
    exclude_internal_packs: bool = False,
) -> list[dict[str, Any]]:
    if not is_temp_fallback_enabled():
        return []
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    stage_clause = " AND COALESCE(payload->>'design_stage', '')=%s" if design_stage is not None else ""
    pack_clause = (
        " AND btrim(COALESCE(payload->>'view_name', '')) !~ %s"
        if exclude_internal_packs
        else ""
    )
    # Never transfer multi-MB `artifact_zlib_b64` / `thumbnail_zlib_b64` blobs for metadata listing.
    select_cols = (
        "id, "
        "payload->>'artifact_kind' AS artifact_kind, "
        "payload->>'design_stage' AS design_stage, "
        "payload->>'view_name' AS view_name, "
        "payload->>'title' AS title, "
        "payload->>'caption' AS caption, "
        "payload->>'mime_type' AS mime_type, "
        "payload->>'width_px' AS width_px, "
        "payload->>'height_px' AS height_px, "
        "payload->>'byte_length' AS byte_length, "
        "payload->'metadata' AS metadata, "
        "created_at"
    )
    if area_project_id and area_block_id:
        params: list[Any] = [TEMP_RECORD_TYPE, area_project_id, area_block_id, version_tag]
        if design_stage is not None:
            params.append(design_stage)
        if exclude_internal_packs:
            params.append(_INTERNAL_PACK_VIEW_REGEX)
        rows = conn.execute(
            sql.SQL(
                "SELECT " + select_cols + " FROM {} "
                "WHERE record_type=%s AND project_id=%s AND block_id=%s AND state='active' "
                "AND payload->>'version_id'=%s" + stage_clause + pack_clause + " ORDER BY created_at DESC"
            ).format(tr_tbl),
            tuple(params),
        ).fetchall()
    else:
        params = [TEMP_RECORD_TYPE, native_project_id, native_block_id, version_tag]
        if design_stage is not None:
            params.append(design_stage)
        if exclude_internal_packs:
            params.append(_INTERNAL_PACK_VIEW_REGEX)
        rows = conn.execute(
            sql.SQL(
                "SELECT " + select_cols + " FROM {} "
                "WHERE record_type=%s AND state='active' "
                "AND payload->>'native_project_id'=%s AND payload->>'native_block_id'=%s "
                "AND payload->>'version_id'=%s" + stage_clause + pack_clause + " ORDER BY created_at DESC"
            ).format(tr_tbl),
            tuple(params),
        ).fetchall()

    out: list[dict[str, Any]] = []
    for r in rows:
        w_raw = r.get("width_px")
        h_raw = r.get("height_px")
        out.append({
            "id": r["id"],
            "artifact_kind": r.get("artifact_kind") or "floorplan",
            "design_stage": r.get("design_stage"),
            "view_name": r.get("view_name") or "",
            "title": r.get("title") or "",
            "caption": r.get("caption") or "",
            "mime_type": r.get("mime_type") or "image/svg+xml",
            "width_px": int(w_raw) if w_raw is not None and str(w_raw).isdigit() else None,
            "height_px": int(h_raw) if h_raw is not None and str(h_raw).isdigit() else None,
            "byte_length": int(r.get("byte_length") or 0),
            "metadata": r.get("metadata") or {},
            "created_at": r["created_at"],
        })
    return out


def temp_get_artifact(
    conn: Any,
    schema: str,
    artifact_id: UUID,
    *,
    include_bytes: bool = False,
) -> dict[str, Any] | None:
    if not is_temp_fallback_enabled():
        return None
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    payload_expr = (
        "payload"
        if include_bytes
        else "payload - 'artifact_zlib_b64' - 'thumbnail_zlib_b64' - 'chunk_b64' AS payload"
    )
    row = conn.execute(
        sql.SQL(
            "SELECT id, project_id, record_type, state, " + payload_expr + ", created_at "
            "FROM {} WHERE id=%s AND record_type IN (%s, 'fp_cas_chunk_tmp')"
        ).format(tr_tbl),
        (artifact_id, TEMP_RECORD_TYPE),
    ).fetchone()
    if not row:
        return None
    p = row["payload"] or {}
    if row["record_type"] == "fp_cas_chunk_tmp":
        sha_hex = str(p.get("sha256") or "")
        res = {
            "id": row["id"],
            "state": row["state"],
            "area_project_id": row["project_id"],
            "title": f"CAS {p.get('pack_family') or ''} chunk",
            "view_name": f"cas_chunk:{p.get('pack_family') or ''}:{sha_hex}",
            "mime_type": "application/octet-stream",
            "sha256": bytes.fromhex(sha_hex) if len(sha_hex) == 64 else b"",
            "metadata": {"cas": True, "pack_family": p.get("pack_family")},
        }
        if include_bytes:
            b64 = p.get("chunk_b64")
            res["artifact_bytes"] = base64.b64decode(b64.encode("ascii")) if isinstance(b64, str) else b""
            res["thumbnail_bytes"] = None
        return res
    sha_hex = str(p.get("sha256_hex") or "")
    res: dict[str, Any] = {
        "id": row["id"],
        "state": row["state"],
        "area_project_id": row["project_id"],
        "title": p.get("title") or "",
        "view_name": p.get("view_name") or "",
        "mime_type": p.get("mime_type") or "image/svg+xml",
        "sha256": bytes.fromhex(sha_hex) if len(sha_hex) == 64 else b"",
        "metadata": p.get("metadata") or {},
    }
    if include_bytes:
        res["artifact_bytes"] = _decompress_b64(p.get("artifact_zlib_b64"))
        thumb_b64 = p.get("thumbnail_zlib_b64")
        res["thumbnail_bytes"] = _decompress_b64(thumb_b64) if thumb_b64 else None
    return res


def temp_find_reusable_pack_part(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    artifact_kind: str,
    pack_prefix: str,
    sha256_hex: str,
    byte_length: int,
    preferred_pack_id: str = "",
    actor: str = "system",
    design_stage: str | None = None,
) -> dict[str, Any] | None:
    """Reuse an active (or reactivate an archived) `fp_artifact_tmp` pack part with matching SHA-256."""
    if not is_temp_fallback_enabled():
        return None
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    like1 = f"{pack_prefix}:%"
    like2 = f"%:{pack_prefix}:%"
    stage_clause = " AND COALESCE(payload->>'design_stage', '')=%s" if design_stage is not None else ""

    active_params: list[Any] = [
        TEMP_RECORD_TYPE,
        native_project_id,
        native_block_id,
        version_tag,
        artifact_kind,
        sha256_hex,
        int(byte_length),
        like1,
        like2,
    ]
    if design_stage is not None:
        active_params.append(design_stage)
    active_params.append(preferred_pack_id)

    row = conn.execute(
        sql.SQL(
            "SELECT id, COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length FROM {} "
            "WHERE record_type=%s AND state='active' "
            "AND payload->>'native_project_id'=%s AND payload->>'native_block_id'=%s "
            "AND payload->>'version_id'=%s AND payload->>'artifact_kind'=%s "
            "AND payload->>'sha256_hex'=%s AND (payload->>'byte_length')::bigint=%s "
            "AND payload->'metadata'->>'artifact_type'='part' "
            "AND (payload->>'view_name' LIKE %s OR payload->>'view_name' LIKE %s)"
            + stage_clause
            + " ORDER BY CASE WHEN COALESCE(payload->'metadata'->>'pack_id', '')=%s THEN 0 ELSE 1 END, created_at ASC "
            "LIMIT 1"
        ).format(tr_tbl),
        tuple(active_params),
    ).fetchone()
    if row:
        return {
            "id": row["id"],
            "deduplicated": True,
            "byte_length": int(row["byte_length"] or byte_length),
            "storage_mode": "temp_tracking_fallback",
        }

    arch_params: list[Any] = [
        TEMP_RECORD_TYPE,
        native_project_id,
        native_block_id,
        version_tag,
        artifact_kind,
        sha256_hex,
        int(byte_length),
        like1,
        like2,
    ]
    if design_stage is not None:
        arch_params.append(design_stage)

    archived = conn.execute(
        sql.SQL(
            "SELECT id, payload FROM {} "
            "WHERE record_type=%s AND state='archived' "
            "AND payload->>'native_project_id'=%s AND payload->>'native_block_id'=%s "
            "AND payload->>'version_id'=%s AND payload->>'artifact_kind'=%s "
            "AND payload->>'sha256_hex'=%s AND (payload->>'byte_length')::bigint=%s "
            "AND payload->'metadata'->>'artifact_type'='part' "
            "AND (payload->>'view_name' LIKE %s OR payload->>'view_name' LIKE %s)"
            + stage_clause
            + " ORDER BY updated_at DESC, created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tr_tbl),
        tuple(arch_params),
    ).fetchone()
    if not archived:
        return None
    clean_actor = (actor or "").strip() or "system"
    conn.execute(
        sql.SQL(
            "UPDATE {} SET state='active', row_version=row_version+1, "
            "updated_at=GREATEST(CURRENT_TIMESTAMP, created_at), updated_by=%s WHERE id=%s"
        ).format(tr_tbl),
        (clean_actor, archived["id"]),
    )
    return {
        "id": archived["id"],
        "deduplicated": True,
        "byte_length": int((archived["payload"] or {}).get("byte_length") or byte_length),
        "storage_mode": "temp_tracking_fallback",
    }


def _temp_list_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    artifact_kind: str,
    pack_prefix: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    if not is_temp_fallback_enabled():
        return []
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    like1 = f"{pack_prefix}:%"
    like2 = f"%:{pack_prefix}:%"
    clauses = [
        "record_type=%s",
        "state='active'",
        "payload->>'native_project_id'=%s",
        "payload->>'native_block_id'=%s",
        "payload->>'version_id'=%s",
        "payload->>'artifact_kind'=%s",
        "payload->'metadata'->>'artifact_type'='part'",
        "(payload->>'view_name' LIKE %s OR payload->>'view_name' LIKE %s)",
    ]
    params: list[Any] = [
        TEMP_RECORD_TYPE,
        native_project_id,
        native_block_id,
        version_tag,
        artifact_kind,
        like1,
        like2,
    ]
    if pack_id is not None:
        clauses.append("payload->'metadata'->>'pack_id'=%s")
        params.append(pack_id)
    if design_stage is not None:
        clauses.append("COALESCE(payload->>'design_stage', '')=%s")
        params.append(design_stage)
    rows = conn.execute(
        sql.SQL("SELECT id, payload FROM {} WHERE " + " AND ".join(clauses) + " ORDER BY created_at ASC").format(tr_tbl),
        tuple(params),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        p = r["payload"] or {}
        meta = p.get("metadata") or {}
        out.append({
            "id": r["id"],
            "pack_id": str(meta.get("pack_id") or ""),
            "part_no": int(meta.get("part_no", -1)),
            "sha256_hex": str(p.get("sha256_hex") or ""),
            "byte_length": int(p.get("byte_length") or 0),
        })
    return out


def _temp_archive_previous_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    artifact_kind: str,
    pack_prefix: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive superseded pack rows in `fp_artifact_tmp` and optionally prune archived rows beyond `keep_archived`."""
    if not is_temp_fallback_enabled():
        return {"pruned_count": 0, "pruned_bytes": 0}
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    like1 = f"{pack_prefix}:%"
    like2 = f"%:{pack_prefix}:%"
    keep_ids = list(dict.fromkeys(keep_artifact_ids or ()))
    stage_clause = " AND COALESCE(payload->>'design_stage', '')=%s" if design_stage is not None else ""
    clean_actor = (actor or "").strip() or "system"

    if keep_ids:
        conn.execute(
            sql.SQL(
                "UPDATE {} SET payload = jsonb_set(payload, '{{metadata,pack_id}}', to_jsonb(%s::text), true), "
                "row_version = row_version + 1, updated_at = GREATEST(CURRENT_TIMESTAMP, created_at), updated_by = %s "
                "WHERE record_type=%s AND id = ANY(%s) AND state='active' "
                "AND payload->'metadata'->>'artifact_type'='part' "
                "AND COALESCE(payload->'metadata'->>'pack_id', '') <> %s"
            ).format(tr_tbl),
            (keep_pack_id, clean_actor, TEMP_RECORD_TYPE, keep_ids, keep_pack_id),
        )

    upd_params: list[Any] = [
        clean_actor,
        TEMP_RECORD_TYPE,
        native_project_id,
        native_block_id,
        version_tag,
        artifact_kind,
        like1,
        like2,
    ]
    if keep_ids:
        keep_clause = " AND NOT (id = ANY(%s))"
        upd_params.append(keep_ids)
    else:
        keep_clause = " AND COALESCE(payload->'metadata'->>'pack_id', '') <> %s"
        upd_params.append(keep_pack_id)
    if design_stage is not None:
        upd_params.append(design_stage)

    conn.execute(
        sql.SQL(
            "UPDATE {} SET state='archived', row_version=row_version+1, "
            "updated_at=GREATEST(CURRENT_TIMESTAMP, created_at), updated_by=%s "
            "WHERE record_type=%s AND state='active' "
            "AND payload->>'native_project_id'=%s AND payload->>'native_block_id'=%s "
            "AND payload->>'version_id'=%s AND payload->>'artifact_kind'=%s "
            "AND (payload->>'view_name' LIKE %s OR payload->>'view_name' LIKE %s)"
            + keep_clause
            + stage_clause
        ).format(tr_tbl),
        tuple(upd_params),
    )

    if keep_archived is None or keep_archived < 0:
        return {"pruned_count": 0, "pruned_bytes": 0}

    pruned_count = 0
    pruned_bytes = 0
    try:
        with conn.transaction():
            def _archived_where(prefix: str = "") -> str:
                return (
                    f"{prefix}record_type=%s AND {prefix}state='archived' "
                    f"AND {prefix}payload->>'native_project_id'=%s AND {prefix}payload->>'native_block_id'=%s "
                    f"AND {prefix}payload->>'version_id'=%s AND {prefix}payload->>'artifact_kind'=%s "
                    f"AND ({prefix}payload->>'view_name' LIKE %s OR {prefix}payload->>'view_name' LIKE %s)"
                    + (f" AND NOT ({prefix}id = ANY(%s))" if keep_ids else "")
                    + (f" AND COALESCE({prefix}payload->>'design_stage', '')=%s" if design_stage is not None else "")
                )

            base_params: list[Any] = [
                TEMP_RECORD_TYPE,
                native_project_id,
                native_block_id,
                version_tag,
                artifact_kind,
                like1,
                like2,
            ]
            if keep_ids:
                base_params.append(keep_ids)
            if design_stage is not None:
                base_params.append(design_stage)

            if keep_archived == 0:
                rows = conn.execute(
                    sql.SQL(
                        "DELETE FROM {} WHERE "
                        + _archived_where()
                        + " RETURNING COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length"
                    ).format(tr_tbl),
                    tuple(base_params),
                ).fetchall()
            else:
                rows = conn.execute(
                    sql.SQL(
                        "WITH archived_packs AS ("
                        "  SELECT COALESCE(NULLIF(payload->'metadata'->>'pack_id', ''), id::text) AS pack_key, "
                        "         MAX(CASE WHEN payload->'metadata'->>'artifact_type'='index' THEN updated_at END) AS idx_updated, "
                        "         MAX(updated_at) AS last_updated, "
                        "         MAX(created_at) AS last_created "
                        "  FROM {} WHERE " + _archived_where() + " "
                        "  GROUP BY 1 "
                        "  ORDER BY idx_updated DESC NULLS LAST, last_updated DESC, last_created DESC, pack_key DESC "
                        "  OFFSET %s"
                        ") "
                        "DELETE FROM {} a USING archived_packs p "
                        "WHERE " + _archived_where("a.") + " "
                        "AND COALESCE(NULLIF(a.payload->'metadata'->>'pack_id', ''), a.id::text) = p.pack_key "
                        "RETURNING COALESCE((a.payload->>'byte_length')::bigint, 0) AS byte_length"
                    ).format(tr_tbl, tr_tbl),
                    tuple(base_params) + (keep_archived,) + tuple(base_params),
                ).fetchall()
            pruned_count = len(rows)
            pruned_bytes = sum(int(r["byte_length"] or 0) for r in rows)
    except (psycopg.errors.InsufficientPrivilege, psycopg.errors.ForeignKeyViolation) as exc:
        LOG.warning("Skipped pruning archived fp_artifact_tmp rows: %s", type(exc).__name__)
        return {"pruned_count": 0, "pruned_bytes": 0}
    return {"pruned_count": pruned_count, "pruned_bytes": pruned_bytes}


def temp_list_cell_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    """Return active cell_pack part rows stored in `fp_artifact_tmp` for activation validation."""
    return _temp_list_pack_parts(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="cell_pack",
        pack_id=pack_id,
        design_stage=design_stage,
    )


def temp_archive_previous_cell_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `cell_pack:*` artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="cell_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def temp_list_cell_name_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    """Return active cell_name_pack part rows stored in `fp_artifact_tmp` for activation validation."""
    return _temp_list_pack_parts(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="cell_name_pack",
        pack_id=pack_id,
        design_stage=design_stage,
    )


def temp_archive_previous_cell_name_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `cell_name_pack:*` artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="cell_name_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def temp_list_pin_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    """Return active pin_pack part rows stored in `fp_artifact_tmp` for activation validation."""
    return _temp_list_pack_parts(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="pin_pack",
        pack_id=pack_id,
        design_stage=design_stage,
    )


def temp_archive_previous_pin_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `pin_pack:*` artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="placement",
        pack_prefix="pin_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def temp_list_cts_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    """Return active cts_pack part rows stored in `fp_artifact_tmp` for activation validation."""
    return _temp_list_pack_parts(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="clock_tree",
        pack_prefix="cts_pack",
        pack_id=pack_id,
        design_stage=design_stage,
    )


def temp_archive_previous_cts_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `cts_pack:*` artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="clock_tree",
        pack_prefix="cts_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def temp_list_routing_pack_parts(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    pack_id: str | None = None,
    design_stage: str | None = None,
) -> list[dict[str, Any]]:
    """Return active routing_pack part rows stored in `fp_artifact_tmp` for activation validation."""
    return _temp_list_pack_parts(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="routing",
        pack_prefix="routing_pack",
        pack_id=pack_id,
        design_stage=design_stage,
    )


def temp_archive_previous_routing_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `routing_pack:*` artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="routing",
        pack_prefix="routing_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def temp_archive_previous_net_route_packs(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    keep_pack_id: str,
    actor: str,
    design_stage: str | None = None,
    keep_artifact_ids: Sequence[UUID] | None = None,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive (and optionally prune) superseded `net_route_pack:*` index artifacts in `fp_artifact_tmp`."""
    return _temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind="routing",
        pack_prefix="net_route_pack",
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=design_stage,
        keep_artifact_ids=keep_artifact_ids,
        keep_archived=keep_archived,
    )


def migrate_temp_artifacts_to_table(conn: Any, schema: str, *, purge_after_migrate: bool = False) -> int:
    """One-shot helper to copy `fp_artifact_tmp` rows into `di_design_artifact` with identical UUIDs."""
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    art_tbl = sql.Identifier(schema, "di_design_artifact")
    rows = conn.execute(
        sql.SQL("SELECT * FROM {} WHERE record_type=%s ORDER BY created_at ASC").format(tr_tbl),
        (TEMP_RECORD_TYPE,),
    ).fetchall()
    migrated = 0
    for r in rows:
        p = r["payload"] or {}
        raw_bytes = _decompress_b64(p.get("artifact_zlib_b64"))
        if not raw_bytes:
            continue
        thumb_b64 = p.get("thumbnail_zlib_b64")
        thumb_bytes = _decompress_b64(thumb_b64) if thumb_b64 else None
        digest_bytes = sha256(raw_bytes).digest()
        exists = conn.execute(sql.SQL("SELECT 1 FROM {} WHERE id=%s").format(art_tbl), (r["id"],)).fetchone()
        if not exists:
            conn.execute(
                sql.SQL(
                    "INSERT INTO {} ("
                    "id, project_id, block_id, version_id, net_ver, revision, eco_num, layout, "
                    "area_project_id, area_block_id, area_version_id, area_snapshot_id, area_upload_id, "
                    "artifact_kind, design_stage, tool_name, view_name, title, caption, tags, metadata, "
                    "original_filename, mime_type, width_px, height_px, sha256, byte_length, "
                    "artifact_bytes, thumbnail_bytes, state, uploaded_by, created_at, updated_at"
                    ") VALUES ("
                    "%s, %s, %s, %s, %s, %s, %s, %s, "
                    "%s, %s, %s, NULL, %s, "
                    "%s, %s, %s, %s, %s, %s, '[]'::jsonb, %s::jsonb, "
                    "%s, %s, %s, %s, %s, %s, "
                    "%s, %s, %s, %s, %s, %s"
                    ")"
                ).format(art_tbl),
                (
                    r["id"],
                    p.get("native_project_id") or str(r["project_id"] or ""),
                    p.get("native_block_id") or str(r["block_id"] or ""),
                    p.get("version_id"),
                    p.get("net_ver"),
                    p.get("revision"),
                    p.get("eco_num"),
                    p.get("layout"),
                    r["project_id"],
                    r["block_id"],
                    r["version_id"],
                    r["upload_id"],
                    p.get("artifact_kind") or "floorplan",
                    (p.get("design_stage") or "").strip() or None,
                    (p.get("tool_name") or "").strip() or None,
                    (p.get("view_name") or "").strip() or None,
                    (p.get("title") or "").strip() or None,
                    (p.get("caption") or "").strip() or None,
                    dumps(p.get("metadata") or {}),
                    p.get("original_filename") or "floorplan.svg",
                    p.get("mime_type") or "image/svg+xml",
                    p.get("width_px"),
                    p.get("height_px"),
                    digest_bytes,
                    len(raw_bytes),
                    raw_bytes,
                    thumb_bytes,
                    r["state"] if r["state"] in ("active", "archived") else "active",
                    r["created_by"],
                    r["created_at"],
                    r["updated_at"],
                ),
            )
            migrated += 1
    if purge_after_migrate and rows:
        conn.execute(sql.SQL("DELETE FROM {} WHERE record_type=%s").format(tr_tbl), (TEMP_RECORD_TYPE,))
    return migrated
