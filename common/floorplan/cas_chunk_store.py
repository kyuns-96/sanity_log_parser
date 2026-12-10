"""Hybrid Cross-Version Content-Addressed Chunk Store (`CasChunkStore`).

Supports three storage tiers transparently with ZERO downtime and ZERO migration wall:
1. **Option B (`cas_table`) — `<schema>.di_design_cas_chunk`** (dedicated lightweight CAS table):
   Used automatically as soon as the table is provisioned via the internal DB portal.
2. **Option A (`design_artifact`) — `<schema>.di_design_artifact` (Zero-DDL)**:
   Used automatically when `di_design_cas_chunk` does not exist yet. Stores chunks scoped by
   `(project_id, block_id)` with `version_id='__cas__'`, `design_stage='__cas__'`,
   `artifact_kind='routing'`, `view_name='cas_chunk:<pack_family>:<sha256_hex>'` so lookups hit
   the existing `di_design_artifact_dedupe_uq` unique index with zero schema changes.
3. **Temp Fallback (`temp_fallback`) — `<schema>.di_area_power_tracking_record`**:
   Used only when neither `di_design_cas_chunk` nor `di_design_artifact` is provisioned yet.

Design invariants:
- **Project/Block Isolation**: Every CAS key is scoped to `(project_id, block_id, pack_family, sha256)`.
  No cross-project chunk sharing -> preserves strict `area_project_id` read authorization.
- **No Mutable `refcount`**: Writes are idempotent (`ON CONFLICT DO NOTHING` / dedupe check), eliminating
  retry double-counting, lock contention, and race conditions. Deletion of ANY version (including the
  initial upload) never breaks other versions; unreferenced chunks are reclaimed safely via exact
  manifest reachability Mark-and-Sweep GC (`prune_unreferenced_cas_chunks`).
- **Seamless Hybrid Reads**: If `di_design_cas_chunk` is provisioned later, reads and existence checks
  check `di_design_cas_chunk` first and transparently fall back to Option-A rows in `di_design_artifact`
  for previously uploaded chunks.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import os
from typing import Any, Literal, Sequence
from uuid import UUID, uuid4

from psycopg import sql

from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest as json_digest, dumps
from common.db_crypto import (
    AAD_ARTIFACT_BYTES,
    decrypt_blob,
    encrypt_artifact_metadata,
    encrypt_blob,
    encrypt_tracking_payload,
    is_db_encryption_enabled,
    lookup_hmac,
    lookup_hmac_candidates,
)
from common.floorplan.temp_artifact_fallback import is_temp_fallback_enabled, should_write_temp_fallback

CAS_VERSION_SENTINEL = "__cas__"
CAS_STAGE_SENTINEL = "__cas__"
CAS_VIEW_PREFIX = "cas_chunk:"
CAS_TEMP_RECORD_TYPE = "fp_cas_chunk_tmp"
ALLOWED_CAS_PACK_FAMILIES = frozenset({"net_route", "cell_pack", "cell_name_pack", "pin_pack", "cts_pack", "routing_pack"})
# Browser-Range-addressed packs need a stable di_design_artifact.id UUID + STORAGE EXTERNAL for HTTP slice reads.
BROWSER_RANGE_CAS_FAMILIES = frozenset({"cell_pack", "cell_name_pack", "pin_pack", "cts_pack", "routing_pack"})
MAX_CAS_CHUNK_BYTES = 16 * 1024 * 1024

CasBackendKind = Literal["cas_table", "design_artifact", "temp_fallback"]


@dataclass(frozen=True)
class CasChunkWriteItem:
    sha256_hex: str
    chunk_bytes: bytes
    codec: int = 2  # 0=raw, 1=zlib, 2=lzma
    raw_byte_length: int = 0


def cas_view_name(pack_family: str, sha256_hex: str) -> str:
    return f"{CAS_VIEW_PREFIX}{pack_family}:{sha256_hex}"


def _cas_hmac_view_name(pack_family: str, project_id: str, block_id: str, sha256_hex: str) -> str | None:
    tag = lookup_hmac(f"cas:{project_id}:{block_id}:{pack_family}", sha256_hex)
    return f"{CAS_VIEW_PREFIX}{pack_family}:h:{tag}" if tag else None


def _cas_lookup_view_names(pack_family: str, project_id: str, block_id: str, sha256_hexes: Sequence[str]) -> tuple[list[str], dict[str, str]]:
    """Return `(all_candidate_view_names, view_name -> plain_sha256)` supporting plaintext & rotated HMAC keys."""
    names: list[str] = []
    vname_to_plain: dict[str, str] = {}
    scope = f"cas:{project_id}:{block_id}:{pack_family}"
    for h in sha256_hexes:
        plain_vn = cas_view_name(pack_family, h)
        names.append(plain_vn)
        vname_to_plain[plain_vn] = h
        for tag in lookup_hmac_candidates(scope, h):
            h_vn = f"{CAS_VIEW_PREFIX}{pack_family}:h:{tag}"
            names.append(h_vn)
            vname_to_plain[h_vn] = h
    return names, vname_to_plain


def _cas_temp_dedupe_key(project_id: str, block_id: str, pack_family: str, sha256_hex: str) -> str:
    return f"cas:{project_id}:{block_id}:{pack_family}:{sha256_hex}"


def _table_exists(conn: Any, schema: str, table_name: str) -> bool:
    row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.{table_name}",)).fetchone()
    return bool(row and row["ok"])


def detect_cas_backends(conn: Any, schema: str) -> tuple[CasBackendKind, bool, bool, bool]:
    """Return `(write_backend, has_cas_table, has_design_artifact, has_tracking_table)`.

    Environment override `FLOORPLAN_CAS_BACKEND=auto|cas_table|design_artifact|temp_fallback`
    is supported for operational testing.
    """
    has_cas = _table_exists(conn, schema, "di_design_cas_chunk")
    has_art = _table_exists(conn, schema, "di_design_artifact")
    has_trk = _table_exists(conn, schema, "di_area_power_tracking_record")

    forced = os.environ.get("FLOORPLAN_CAS_BACKEND", "auto").strip().lower()
    if forced == "cas_table" and has_cas:
        return "cas_table", has_cas, has_art, has_trk
    if forced == "design_artifact" and has_art:
        return "design_artifact", has_cas, has_art, has_trk
    if forced == "temp_fallback" and has_trk:
        return "temp_fallback", has_cas, has_art, has_trk

    if has_cas:
        return "cas_table", has_cas, has_art, has_trk
    if has_art and not should_write_temp_fallback(True):
        return "design_artifact", has_cas, has_art, has_trk
    if has_trk and is_temp_fallback_enabled():
        return "temp_fallback", has_cas, has_art, has_trk
    if has_art:
        return "design_artifact", has_cas, has_art, has_trk
    raise DomainError("No floorplan CAS chunk storage table is available.", code="storage_unavailable", status_code=503)


def _validate_pack_family(pack_family: str) -> str:
    pf = (pack_family or "").strip().lower()
    if pf not in ALLOWED_CAS_PACK_FAMILIES:
        raise DomainError(f"Unsupported CAS pack_family '{pack_family}'.", code="invalid_pack_family", status_code=422)
    return pf


def find_existing_cas_chunks(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_hexes: Sequence[str],
) -> tuple[CasBackendKind, set[str]]:
    """Return `(active_write_backend, existing_sha256_hex_set)` across hybrid storage tiers in batched SQL."""
    pf = _validate_pack_family(pack_family)
    write_backend, has_cas, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return write_backend, set()

    found: set[str] = set()
    remaining = unique_shas

    # Tier 1: dedicated di_design_cas_chunk (Option B)
    if has_cas and remaining:
        tbl = sql.Identifier(schema, "di_design_cas_chunk")
        digests = [bytes.fromhex(h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT sha256 FROM {} "
                "WHERE project_id=%s AND block_id=%s AND pack_family=%s AND sha256 = ANY(%s)"
            ).format(tbl),
            (project_id, block_id, pf, digests),
        ).fetchall()
        for r in rows:
            found.add(bytes(r["sha256"]).hex())
        remaining = [h for h in remaining if h not in found]

    # Tier 2: di_design_artifact zero-DDL CAS rows (Option A)
    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames, vname_to_plain = _cas_lookup_view_names(pf, project_id, block_id, remaining)
        rows = conn.execute(
            sql.SQL(
                "SELECT view_name, sha256, metadata FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind='routing' AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, vnames),
        ).fetchall()
        for r in rows:
            plain_sh = vname_to_plain.get(str(r.get("view_name") or ""))
            if not plain_sh:
                meta = r.get("metadata") or {}
                plain_sh = str(meta.get("sha256") or "").lower() or bytes(r["sha256"]).hex()
            found.add(plain_sh)
        remaining = [h for h in remaining if h not in found]

    # Tier 3: temp_fallback tracking record
    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT payload->>'sha256' AS sha256 FROM {} "
                "WHERE record_type=%s AND state='active' AND dedupe_key = ANY(%s)"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        for r in rows:
            sh = str(r["sha256"] or "").lower()
            if sh:
                found.add(sh)

    return write_backend, found


def put_cas_chunks_batch(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    area_project_id: UUID | None,
    pack_family: str,
    items: Sequence[CasChunkWriteItem],
    actor: str,
) -> dict[str, Any]:
    """Idempotently persist missing CAS chunks into the active hybrid write tier."""
    pf = _validate_pack_family(pack_family)
    if not items:
        write_backend, _, _, _ = detect_cas_backends(conn, schema)
        return {"backend": write_backend, "stored": 0, "deduplicated": 0, "stored_bytes": 0, "deduplicated_bytes": 0}

    # Verify every item's SHA-256 and size before touching DB
    dedup_items: dict[str, CasChunkWriteItem] = {}
    for it in items:
        blen = len(it.chunk_bytes)
        if blen <= 0 or blen > MAX_CAS_CHUNK_BYTES:
            raise DomainError("CAS chunk size must be between 1 byte and 16 MiB.", code="chunk_too_large", status_code=413)
        actual_hex = sha256(it.chunk_bytes).hexdigest()
        if actual_hex != it.sha256_hex.lower():
            raise DomainError("CAS chunk SHA-256 mismatch.", code="sha256_mismatch", status_code=422)
        dedup_items[actual_hex] = CasChunkWriteItem(
            sha256_hex=actual_hex,
            chunk_bytes=it.chunk_bytes,
            codec=int(it.codec),
            raw_byte_length=max(1, int(it.raw_byte_length or blen)),
        )

    write_backend, existing = find_existing_cas_chunks(
        conn,
        schema,
        project_id=project_id,
        block_id=block_id,
        pack_family=pf,
        sha256_hexes=list(dedup_items.keys()),
    )
    # Browser-served packs (cell/cell_name/pin/cts/routing) require a UUID artifact_id for HTTP Range fetches,
    # and when DB encryption is enabled, Option A (`di_design_artifact`) provides zero-DDL encrypted CAS lookup
    # via keyed HMAC `view_name` while satisfying `sha256 = sha256(artifact_bytes)`.
    if (pf in BROWSER_RANGE_CAS_FAMILIES or is_db_encryption_enabled()) and write_backend == "cas_table":
        _, _, has_art, has_trk = detect_cas_backends(conn, schema)
        if has_art and not should_write_temp_fallback(True):
            write_backend = "design_artifact"
        elif has_trk and is_temp_fallback_enabled():
            write_backend = "temp_fallback"
        elif has_art:
            write_backend = "design_artifact"

    stored = 0
    deduplicated = 0
    stored_bytes = 0
    deduplicated_bytes = 0

    for sh, it in dedup_items.items():
        if sh in existing:
            deduplicated += 1
            deduplicated_bytes += len(it.chunk_bytes)
            continue

        digest_b = bytes.fromhex(sh)
        if write_backend == "cas_table":
            tbl = sql.Identifier(schema, "di_design_cas_chunk")
            res = conn.execute(
                sql.SQL(
                    "INSERT INTO {} ("
                    "project_id, block_id, pack_family, sha256, area_project_id, "
                    "codec, byte_length, raw_byte_length, chunk_bytes, uploaded_by"
                    ") VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
                    "ON CONFLICT (project_id, block_id, pack_family, sha256) DO NOTHING "
                    "RETURNING byte_length"
                ).format(tbl),
                (
                    project_id,
                    block_id,
                    pf,
                    digest_b,
                    area_project_id,
                    it.codec,
                    len(it.chunk_bytes),
                    it.raw_byte_length,
                    it.chunk_bytes,
                    actor,
                ),
            ).fetchone()
            if res is not None:
                stored += 1
                stored_bytes += len(it.chunk_bytes)
            else:
                deduplicated += 1
                deduplicated_bytes += len(it.chunk_bytes)

        elif write_backend == "design_artifact":
            tbl = sql.Identifier(schema, "di_design_artifact")
            enc_on = is_db_encryption_enabled()
            wire_bytes = (
                encrypt_blob(
                    it.chunk_bytes,
                    aad=AAD_ARTIFACT_BYTES,
                    deterministic_scope=f"cas|{project_id}|{block_id}|{pf}",
                )
                if enc_on
                else it.chunk_bytes
            )
            if len(wire_bytes) > MAX_CAS_CHUNK_BYTES:
                raise DomainError("Encrypted CAS chunk exceeds 16 MiB storage cap.", code="chunk_too_large", status_code=413)
            stored_digest = sha256(wire_bytes).digest()
            vname = _cas_hmac_view_name(pf, project_id, block_id, sh) if enc_on else cas_view_name(pf, sh)
            assert vname is not None
            meta = {
                "cas": True,
                "pack_family": pf,
                "codec": it.codec,
                "raw_byte_length": it.raw_byte_length,
                "sha256": sh,
                "plain_byte_length": len(it.chunk_bytes),
            }
            stored_meta = encrypt_artifact_metadata(meta) if enc_on else meta
            # Reactivate if an archived copy somehow exists, else insert idempotently
            res = conn.execute(
                sql.SQL(
                    "INSERT INTO {} ("
                    "id, project_id, block_id, version_id, net_ver, revision, eco_num, layout, "
                    "area_project_id, area_block_id, area_version_id, area_snapshot_id, area_upload_id, "
                    "artifact_kind, design_stage, tool_name, view_name, title, caption, tags, metadata, "
                    "original_filename, mime_type, width_px, height_px, sha256, byte_length, "
                    "artifact_bytes, thumbnail_bytes, state, uploaded_by"
                    ") VALUES ("
                    "%s, %s, %s, %s, NULL, NULL, NULL, NULL, "
                    "%s, NULL, NULL, NULL, NULL, "
                    "'routing', %s, NULL, %s, %s, NULL, '[]'::jsonb, %s::jsonb, "
                    "%s, 'application/octet-stream', NULL, NULL, %s, %s, "
                    "%s, NULL, 'active', %s"
                    ") ON CONFLICT DO NOTHING RETURNING id"
                ).format(tbl),
                (
                    uuid4(),
                    project_id,
                    block_id,
                    CAS_VERSION_SENTINEL,
                    area_project_id,
                    CAS_STAGE_SENTINEL,
                    vname,
                    f"CAS {pf} chunk",
                    dumps(stored_meta),
                    f"{pf}_chunk.bin",
                    stored_digest,
                    len(wire_bytes),
                    wire_bytes,
                    actor,
                ),
            ).fetchone()
            if res is not None:
                stored += 1
                stored_bytes += len(it.chunk_bytes)
            else:
                deduplicated += 1
                deduplicated_bytes += len(it.chunk_bytes)

        else:
            # Tier 3: temp_fallback in di_area_power_tracking_record
            tbl = sql.Identifier(schema, "di_area_power_tracking_record")
            dkey = _cas_temp_dedupe_key(project_id, block_id, pf, sh)
            payload = {
                "cas": True,
                "project_id": project_id,
                "block_id": block_id,
                "pack_family": pf,
                "sha256": sh,
                "codec": it.codec,
                "byte_length": len(it.chunk_bytes),
                "raw_byte_length": it.raw_byte_length,
                "chunk_b64": base64.b64encode(it.chunk_bytes).decode("ascii"),
                "uploaded_by": actor,
            }
            pjson = dumps(encrypt_tracking_payload(CAS_TEMP_RECORD_TYPE, payload))
            p_sha = json_digest(pjson)
            res = conn.execute(
                sql.SQL(
                    "INSERT INTO {} ("
                    "id, record_type, dedupe_key, project_id, block_id, version_id, state, "
                    "payload, payload_sha256, created_by, updated_by"
                    ") VALUES (%s, %s, %s, %s, NULL, NULL, 'active', %s::jsonb, %s, %s, %s) "
                    "ON CONFLICT (record_type, dedupe_key) WHERE state = 'active' DO NOTHING RETURNING id"
                ).format(tbl),
                (
                    uuid4(),
                    CAS_TEMP_RECORD_TYPE,
                    dkey,
                    area_project_id,
                    pjson,
                    p_sha,
                    actor,
                    actor,
                ),
            ).fetchone()
            if res is not None:
                stored += 1
                stored_bytes += len(it.chunk_bytes)
            else:
                deduplicated += 1
                deduplicated_bytes += len(it.chunk_bytes)

    return {
        "backend": write_backend,
        "stored": stored,
        "deduplicated": deduplicated,
        "stored_bytes": stored_bytes,
        "deduplicated_bytes": deduplicated_bytes,
    }


def read_cas_chunk_bytes(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_hexes: Sequence[str],
) -> dict[str, bytes]:
    """Read raw framed bytes for requested chunk SHA-256s across all hybrid tiers in batched SQL."""
    pf = _validate_pack_family(pack_family)
    _, has_cas, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return {}

    out: dict[str, bytes] = {}
    remaining = unique_shas

    # Tier 1: di_design_cas_chunk (Option B)
    if has_cas and remaining:
        tbl = sql.Identifier(schema, "di_design_cas_chunk")
        digests = [bytes.fromhex(h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT sha256, chunk_bytes FROM {} "
                "WHERE project_id=%s AND block_id=%s AND pack_family=%s AND sha256 = ANY(%s)"
            ).format(tbl),
            (project_id, block_id, pf, digests),
        ).fetchall()
        for r in rows:
            out[bytes(r["sha256"]).hex()] = bytes(r["chunk_bytes"])
        remaining = [h for h in remaining if h not in out]

    # Tier 2: di_design_artifact (Option A)
    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames, vname_to_plain = _cas_lookup_view_names(pf, project_id, block_id, remaining)
        rows = conn.execute(
            sql.SQL(
                "SELECT view_name, sha256, metadata, artifact_bytes FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind='routing' AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, vnames),
        ).fetchall()
        for r in rows:
            plain_sh = vname_to_plain.get(str(r.get("view_name") or ""))
            if not plain_sh:
                meta = r.get("metadata") or {}
                plain_sh = str(meta.get("sha256") or "").lower() or bytes(r["sha256"]).hex()
            out[plain_sh] = decrypt_blob(r["artifact_bytes"], aad=AAD_ARTIFACT_BYTES)
        remaining = [h for h in remaining if h not in out]

    # Tier 3: temp_fallback
    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT payload FROM {} "
                "WHERE record_type=%s AND state='active' AND dedupe_key = ANY(%s)"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        for r in rows:
            p = r["payload"] or {}
            sh = str(p.get("sha256") or "").lower()
            b64 = p.get("chunk_b64")
            if sh and isinstance(b64, str):
                out[sh] = base64.b64decode(b64.encode("ascii"))

    return out


def find_cas_artifact_parts(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_hexes: Sequence[str],
) -> dict[str, dict[str, Any]]:
    """Return `{sha256_hex: {id, sha256_hex, byte_length}}` for cross-version CAS parts with addressable UUIDs."""
    pf = _validate_pack_family(pack_family)
    _, _, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return {}
    out: dict[str, dict[str, Any]] = {}
    remaining = unique_shas

    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames, vname_to_plain = _cas_lookup_view_names(pf, project_id, block_id, remaining)
        rows = conn.execute(
            sql.SQL(
                "SELECT id, view_name, sha256, byte_length, metadata FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind='routing' AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, vnames),
        ).fetchall()
        for r in rows:
            meta = r.get("metadata") or {}
            sh = vname_to_plain.get(str(r.get("view_name") or "")) or str(meta.get("sha256") or "").lower() or bytes(r["sha256"]).hex()
            blen = int(meta.get("plain_byte_length") or r["byte_length"])
            out[sh] = {"id": r["id"], "sha256_hex": sh, "byte_length": blen}
        remaining = [h for h in remaining if h not in out]

    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload->>'sha256' AS sha256, (payload->>'byte_length')::bigint AS byte_length FROM {} "
                "WHERE record_type=%s AND state='active' AND dedupe_key = ANY(%s)"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        for r in rows:
            sh = str(r["sha256"] or "").lower()
            if sh:
                out[sh] = {"id": r["id"], "sha256_hex": sh, "byte_length": int(r["byte_length"] or 0)}

    return out


def prune_unreferenced_cas_chunks(
    conn: Any,
    schema: str,
    *,
    referenced_keys: set[tuple[str, str, str, str]],  # (project_id, block_id, pack_family, sha256_hex)
    grace_seconds: int = 3600,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Exact Mark-and-Sweep GC for unreferenced CAS chunks older than `grace_seconds`.

    Safe even if the initial upload or any intermediate version was deleted/archived:
    a chunk is deleted ONLY if ZERO active manifests reference `(project_id, block_id, pack_family, sha256)`
    AND it is older than `grace_seconds` (protecting concurrent/in-flight uploads).
    """
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=max(0, int(grace_seconds)))
    has_cas = _table_exists(conn, schema, "di_design_cas_chunk")
    has_art = _table_exists(conn, schema, "di_design_artifact")
    has_trk = _table_exists(conn, schema, "di_area_power_tracking_record")

    summary: dict[str, Any] = {
        "dry_run": bool(dry_run),
        "grace_seconds": int(grace_seconds),
        "referenced_protected": len(referenced_keys),
        "cas_table": {"rows": 0, "bytes": 0},
        "design_artifact": {"rows": 0, "bytes": 0},
        "temp_fallback": {"rows": 0, "bytes": 0},
        "total_rows": 0,
        "total_bytes": 0,
    }

    # 1. Option B: di_design_cas_chunk
    if has_cas:
        tbl = sql.Identifier(schema, "di_design_cas_chunk")
        rows = conn.execute(
            sql.SQL(
                "SELECT project_id, block_id, pack_family, sha256, byte_length FROM {} "
                "WHERE created_at < %s"
            ).format(tbl),
            (cutoff,),
        ).fetchall()
        doomed: list[tuple[str, str, str, bytes, int]] = []
        for r in rows:
            sh = bytes(r["sha256"]).hex()
            if (r["project_id"], r["block_id"], r["pack_family"], sh) not in referenced_keys:
                doomed.append((r["project_id"], r["block_id"], r["pack_family"], bytes(r["sha256"]), int(r["byte_length"])))
        summary["cas_table"] = {"rows": len(doomed), "bytes": sum(d[4] for d in doomed)}
        if not dry_run and doomed:
            for pid, bid, pf, dig, _ in doomed:
                conn.execute(
                    sql.SQL("DELETE FROM {} WHERE project_id=%s AND block_id=%s AND pack_family=%s AND sha256=%s").format(tbl),
                    (pid, bid, pf, dig),
                )

    # 2. Option A: di_design_artifact (__cas__ rows)
    if has_art:
        tbl = sql.Identifier(schema, "di_design_artifact")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, sha256, byte_length, metadata, metadata->>'pack_family' AS pack_family "
                "FROM {} "
                "WHERE COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND view_name LIKE %s AND created_at < %s"
            ).format(tbl),
            (CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, f"{CAS_VIEW_PREFIX}%", cutoff),
        ).fetchall()
        doomed_ids: list[UUID] = []
        doomed_bytes = 0
        for r in rows:
            meta = r.get("metadata") or {}
            sh = str(meta.get("sha256") or "").lower() or bytes(r["sha256"]).hex()
            pf = str(r["pack_family"] or meta.get("pack_family") or "net_route")
            if (r["project_id"], r["block_id"], pf, sh) not in referenced_keys:
                doomed_ids.append(r["id"])
                doomed_bytes += int(r["byte_length"] or 0)
        summary["design_artifact"] = {"rows": len(doomed_ids), "bytes": doomed_bytes}
        if not dry_run and doomed_ids:
            conn.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(tbl), (doomed_ids,))

    # 3. Tier 3: temp_fallback
    if has_trk and is_temp_fallback_enabled():
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload->>'project_id' AS project_id, payload->>'block_id' AS block_id, "
                "payload->>'pack_family' AS pack_family, payload->>'sha256' AS sha256, "
                "(payload->>'byte_length')::bigint AS byte_length "
                "FROM {} WHERE record_type=%s AND created_at < %s"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, cutoff),
        ).fetchall()
        doomed_tids: list[UUID] = []
        doomed_tbytes = 0
        for r in rows:
            key = (
                str(r["project_id"] or ""),
                str(r["block_id"] or ""),
                str(r["pack_family"] or "net_route"),
                str(r["sha256"] or "").lower(),
            )
            if key not in referenced_keys:
                doomed_tids.append(r["id"])
                doomed_tbytes += int(r["byte_length"] or 0)
        summary["temp_fallback"] = {"rows": len(doomed_tids), "bytes": doomed_tbytes}
        if not dry_run and doomed_tids:
            conn.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(tbl), (doomed_tids,))

    summary["total_rows"] = (
        summary["cas_table"]["rows"] + summary["design_artifact"]["rows"] + summary["temp_fallback"]["rows"]
    )
    summary["total_bytes"] = (
        summary["cas_table"]["bytes"] + summary["design_artifact"]["bytes"] + summary["temp_fallback"]["bytes"]
    )
    return summary
