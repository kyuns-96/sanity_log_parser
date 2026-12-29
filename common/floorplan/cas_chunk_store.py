"""Hybrid Cross-Version Content-Addressed Chunk Store (`CasChunkStore`).

Supports three storage tiers transparently with ZERO downtime and ZERO migration wall across
all 11 pack families (Floorplan, Timing, and Circuit `netlist_pack` / `sdc_pack`):
1. **Option B (`cas_table`) — `<schema>.di_design_cas_chunk`** (dedicated lightweight CAS table).
2. **Option A (`design_artifact`) — `<schema>.di_design_artifact` (Zero-DDL)**:
   Stores chunks scoped by `(project_id, block_id)` with `version_id='__cas__'`,
   `design_stage='__cas__'`, `artifact_kind=cas_artifact_kind(pack_family)` (`'other'` for circuit
   packs, `'routing'` for floorplan/timing packs), `view_name='cas_chunk:<pack_family>:<sha256_hex>'`.
3. **Temp Fallback (`temp_fallback`) — `<schema>.di_area_power_tracking_record`**:
   Supports unified `record_type='fp_cas_chunk_tmp'` plus backward-compatible reads/GC of legacy
   `record_type='fp_temp_artifact'` circuit CAS chunks.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import os
from typing import Any, Literal, Mapping, Sequence
from uuid import UUID, uuid4

from psycopg import sql

from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest as json_digest, dumps
from common.floorplan.cas_delta import (
    CAS_DELTA_MAX_DEPTH,
    CAS_DELTA_PACK_FAMILIES,
    is_bridge_server_delta_enabled,
    is_cas_delta_bytes,
    is_cas_delta_enabled,
    load_delta_candidates,
    resolve_cas_artifacts_batch,
    try_delta_compress_for_storage,
)
from common.floorplan.temp_artifact_fallback import is_temp_fallback_enabled, should_write_temp_fallback

CAS_VERSION_SENTINEL = "__cas__"
CAS_STAGE_SENTINEL = "__cas__"
CAS_VIEW_PREFIX = "cas_chunk:"
CAS_TEMP_RECORD_TYPE = "fp_cas_chunk_tmp"
LEGACY_TEMP_ARTIFACT_RECORD_TYPE = "fp_temp_artifact"
CIRCUIT_CAS_PACK_FAMILIES = frozenset({"netlist_pack", "sdc_pack"})
ALLOWED_CAS_PACK_FAMILIES = frozenset(
    {
        "net_route",
        "cell_pack",
        "cell_name_pack",
        "pin_pack",
        "pmk_pack",
        "cts_pack",
        "routing_pack",
        "scan_pack",
        "timing_pack",
        "netlist_pack",
        "sdc_pack",
    }
)
# Browser-Range-addressed packs and circuit packs not listed in `di_design_cas_chunk_text_ck` always use Option A / Tier 3.
BROWSER_RANGE_CAS_FAMILIES = frozenset(
    {
        "cell_pack",
        "cell_name_pack",
        "pin_pack",
        "pmk_pack",
        "cts_pack",
        "routing_pack",
        "scan_pack",
        "timing_pack",
    }
)
ZERO_DDL_ONLY_CAS_FAMILIES = BROWSER_RANGE_CAS_FAMILIES | CIRCUIT_CAS_PACK_FAMILIES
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


def cas_artifact_kind(pack_family: str) -> str:
    return "other" if pack_family in CIRCUIT_CAS_PACK_FAMILIES else "routing"


def _cas_temp_dedupe_key(project_id: str, block_id: str, pack_family: str, sha256_hex: str) -> str:
    return f"cas:{project_id}:{block_id}:{pack_family}:{sha256_hex}"


def _extract_legacy_temp_logical_sha(payload: Mapping[str, Any], pack_family: str) -> str:
    meta = payload.get("metadata")
    if isinstance(meta, Mapping) and isinstance(meta.get("sha256"), str) and len(meta["sha256"]) == 64:
        return meta["sha256"].lower()
    vn = str(payload.get("view_name") or "")
    pfx = f"{CAS_VIEW_PREFIX}{pack_family}:"
    if vn.startswith(pfx):
        return vn[len(pfx) :].lower()
    return ""


def _table_exists(conn: Any, schema: str, table_name: str) -> bool:
    row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.{table_name}",)).fetchone()
    return bool(row and row["ok"])


def detect_cas_backends(conn: Any, schema: str) -> tuple[CasBackendKind, bool, bool, bool]:
    """Return `(write_backend, has_cas_table, has_design_artifact, has_tracking_table)`."""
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
    ak = cas_artifact_kind(pf)
    write_backend, has_cas, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return write_backend, set()

    found: set[str] = set()
    remaining = unique_shas

    # Tier 1: dedicated di_design_cas_chunk (Option B)
    if has_cas and remaining and pf not in CIRCUIT_CAS_PACK_FAMILIES:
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

    # Tier 2: di_design_artifact zero-DDL CAS rows (Option A, supports full & DAFPDLT1 delta rows)
    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames = [cas_view_name(pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind=%s AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, ak, vnames),
        ).fetchall()
        for r in rows:
            lsh = str(r["logical_sha"] or "").lower()
            if lsh:
                found.add(lsh)
        remaining = [h for h in remaining if h not in found]

    # Tier 3: temp_fallback tracking record (`fp_cas_chunk_tmp` + legacy circuit `fp_temp_artifact`)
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
        remaining = [h for h in remaining if h not in found]

        if pf in CIRCUIT_CAS_PACK_FAMILIES and remaining:
            vnames = [cas_view_name(pf, h) for h in remaining]
            rows2 = conn.execute(
                sql.SQL(
                    "SELECT payload FROM {} "
                    "WHERE record_type=%s AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                    "AND payload->>'view_name' = ANY(%s)"
                ).format(tbl),
                (LEGACY_TEMP_ARTIFACT_RECORD_TYPE, project_id, block_id, CAS_VERSION_SENTINEL, vnames),
            ).fetchall()
            for r in rows2:
                sh = _extract_legacy_temp_logical_sha(r.get("payload") or {}, pf)
                if len(sh) == 64:
                    found.add(sh)

    return write_backend, found


def _should_skip_item_forward_delta(pack_family: str, item_extra: Mapping[str, Any] | None) -> bool:
    if not item_extra:
        return False
    if item_extra.get("artifact_type") in ("tombstone", "index"):
        return True
    if pack_family == "netlist_pack" and item_extra.get("netlist_frame_type") in ("part", "tombstone"):
        return True
    return False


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
    skip_server_delta: bool = False,
    part_sketches: Mapping[str, Sequence[str]] | None = None,
    part_chain_lens: Mapping[str, int] | None = None,
    extra_meta_by_sha: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Idempotently persist missing CAS chunks into the active hybrid write tier."""
    pf = _validate_pack_family(pack_family)
    ak = cas_artifact_kind(pf)
    if not items:
        write_backend, _, _, _ = detect_cas_backends(conn, schema)
        return {"backend": write_backend, "stored": 0, "deduplicated": 0, "stored_bytes": 0, "deduplicated_bytes": 0}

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
    if (
        (pf in ZERO_DDL_ONLY_CAS_FAMILIES or (pf in CAS_DELTA_PACK_FAMILIES and is_cas_delta_enabled()))
        and write_backend == "cas_table"
    ):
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
    delta_compressed = 0
    delta_saved_bytes = 0

    sk_map = part_sketches or {}
    clen_map = part_chain_lens or {}
    xmeta_map = extra_meta_by_sha or {}

    want_delta = (
        not skip_server_delta
        and is_bridge_server_delta_enabled()
        and pf in CAS_DELTA_PACK_FAMILIES
        and write_backend in ("design_artifact", "temp_fallback")
        and is_cas_delta_enabled()
        and any(sh not in existing and not _should_skip_item_forward_delta(pf, xmeta_map.get(sh)) for sh in dedup_items)
    )
    delta_candidates: list[dict[str, Any]] | None = None
    if want_delta:
        delta_candidates = load_delta_candidates(
            conn,
            schema,
            project_id=project_id,
            block_id=block_id,
            pack_family=pf,
            artifact_kind=ak,
            use_temp_fallback=(write_backend == "temp_fallback"),
        )

    for sh, it in dedup_items.items():
        if sh in existing:
            deduplicated += 1
            deduplicated_bytes += len(it.chunk_bytes)
            continue

        digest_b = bytes.fromhex(sh)
        item_xmeta = xmeta_map.get(sh)
        item_want_delta = want_delta and not _should_skip_item_forward_delta(pf, item_xmeta)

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
            vname = cas_view_name(pf, sh)
            payload_to_store = it.chunk_bytes
            extra_meta: dict[str, Any] = {}
            if item_want_delta:
                payload_to_store, extra_meta = try_delta_compress_for_storage(
                    conn,
                    schema,
                    project_id=project_id,
                    block_id=block_id,
                    pack_family=pf,
                    logical_sha256=sh,
                    part_bytes=it.chunk_bytes,
                    artifact_kind=ak,
                    use_temp_fallback=False,
                    candidates=delta_candidates,
                )
            else:
                extra_meta = {
                    "logical_byte_length": len(it.chunk_bytes),
                    "delta_depth": 0,
                    "rev_chain_len": max(0, int(clen_map.get(sh) or 0)),
                }
                vsk = sk_map.get(sh)
                if vsk:
                    extra_meta["sketch"] = [str(x) for x in vsk[:16]]
            if item_xmeta:
                extra_meta.update(dict(item_xmeta))
            phys_digest = sha256(payload_to_store).digest() if payload_to_store is not it.chunk_bytes else digest_b
            new_art_id = uuid4()
            meta: dict[str, Any] = {
                "cas": True,
                "pack_family": pf,
                "codec": it.codec,
                "raw_byte_length": it.raw_byte_length,
                "sha256": sh,
                "logical_byte_length": len(it.chunk_bytes),
                **extra_meta,
            }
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
                    "%s, %s, NULL, %s, %s, NULL, '[]'::jsonb, %s::jsonb, "
                    "%s, 'application/octet-stream', NULL, NULL, %s, %s, "
                    "%s, NULL, 'active', %s"
                    ") ON CONFLICT DO NOTHING RETURNING id"
                ).format(tbl),
                (
                    new_art_id,
                    project_id,
                    block_id,
                    CAS_VERSION_SENTINEL,
                    area_project_id,
                    ak,
                    CAS_STAGE_SENTINEL,
                    vname,
                    f"CAS {pf} chunk {sh[:12]}",
                    dumps(meta),
                    f"{pf}_{sh[:16]}.chunk",
                    phys_digest,
                    len(payload_to_store),
                    payload_to_store,
                    actor,
                ),
            ).fetchone()
            if res is not None:
                stored += 1
                stored_bytes += len(payload_to_store)
                if extra_meta.get("delta_magic") == "DAFPDLT1":
                    delta_compressed += 1
                    delta_saved_bytes += max(0, len(it.chunk_bytes) - len(payload_to_store))
                if item_want_delta and delta_candidates is not None and int(meta.get("delta_depth") or 0) < CAS_DELTA_MAX_DEPTH:
                    delta_candidates.insert(
                        0,
                        {
                            "id": res["id"],
                            "logical_sha256": sh,
                            "logical_byte_length": len(it.chunk_bytes),
                            "delta_depth": int(meta.get("delta_depth") or 0),
                            "sketch": list(meta.get("sketch") or []),
                        },
                    )
            else:
                deduplicated += 1
                deduplicated_bytes += len(it.chunk_bytes)

        else:
            tbl = sql.Identifier(schema, "di_area_power_tracking_record")
            dkey = _cas_temp_dedupe_key(project_id, block_id, pf, sh)
            payload_to_store = it.chunk_bytes
            extra_meta = {}
            if item_want_delta:
                payload_to_store, extra_meta = try_delta_compress_for_storage(
                    conn,
                    schema,
                    project_id=project_id,
                    block_id=block_id,
                    pack_family=pf,
                    logical_sha256=sh,
                    part_bytes=it.chunk_bytes,
                    artifact_kind=ak,
                    use_temp_fallback=True,
                    candidates=delta_candidates,
                )
            else:
                extra_meta = {
                    "logical_byte_length": len(it.chunk_bytes),
                    "delta_depth": 0,
                    "rev_chain_len": max(0, int(clen_map.get(sh) or 0)),
                }
                vsk = sk_map.get(sh)
                if vsk:
                    extra_meta["sketch"] = [str(x) for x in vsk[:16]]
            if item_xmeta:
                extra_meta.update(dict(item_xmeta))
            new_tmp_id = uuid4()
            payload = {
                "cas": True,
                "project_id": project_id,
                "block_id": block_id,
                "pack_family": pf,
                "sha256": sh,
                "codec": it.codec,
                "byte_length": len(payload_to_store),
                "logical_byte_length": len(it.chunk_bytes),
                "raw_byte_length": it.raw_byte_length,
                "chunk_b64": base64.b64encode(payload_to_store).decode("ascii"),
                "uploaded_by": actor,
                **extra_meta,
            }
            pjson = dumps(payload)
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
                    new_tmp_id,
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
                stored_bytes += len(payload_to_store)
                if extra_meta.get("delta_magic") == "DAFPDLT1":
                    delta_compressed += 1
                    delta_saved_bytes += max(0, len(it.chunk_bytes) - len(payload_to_store))
                if item_want_delta and delta_candidates is not None and int(payload.get("delta_depth") or 0) < CAS_DELTA_MAX_DEPTH:
                    delta_candidates.insert(
                        0,
                        {
                            "id": res["id"],
                            "logical_sha256": sh,
                            "logical_byte_length": len(it.chunk_bytes),
                            "delta_depth": int(payload.get("delta_depth") or 0),
                            "sketch": list(payload.get("sketch") or []),
                        },
                    )
            else:
                deduplicated += 1
                deduplicated_bytes += len(it.chunk_bytes)

    return {
        "backend": write_backend,
        "stored": stored,
        "deduplicated": deduplicated,
        "stored_bytes": stored_bytes,
        "deduplicated_bytes": deduplicated_bytes,
        "delta_compressed": delta_compressed,
        "delta_saved_bytes": delta_saved_bytes,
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
    ak = cas_artifact_kind(pf)
    _, has_cas, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return {}

    out: dict[str, bytes] = {}
    remaining = unique_shas

    # Tier 1: di_design_cas_chunk (Option B)
    if has_cas and remaining and pf not in CIRCUIT_CAS_PACK_FAMILIES:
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

    # Tier 2: di_design_artifact (Option A, transparently reconstructs DAFPDLT1 delta rows)
    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames = [cas_view_name(pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT id, COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha, "
                "artifact_bytes, metadata FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind=%s AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, ak, vnames),
        ).fetchall()
        delta_items: list[tuple[str, dict[str, Any]]] = []
        for r in rows:
            lsh = str(r["logical_sha"] or "").lower()
            raw_b = bytes(r["artifact_bytes"])
            if is_cas_delta_bytes(raw_b):
                delta_items.append(
                    (
                        lsh,
                        {
                            "raw_bytes": raw_b,
                            "metadata": r.get("metadata"),
                            "artifact_id": r["id"],
                            "project_id": project_id,
                            "block_id": block_id,
                            "pack_family": pf,
                            "artifact_kind": ak,
                        },
                    )
                )
            else:
                out[lsh] = raw_b
        if delta_items:
            resolved_list = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_items])
            for (lsh, _), rec_b in zip(delta_items, resolved_list):
                out[lsh] = rec_b
        remaining = [h for h in remaining if h not in out]

    # Tier 3: temp_fallback (`fp_cas_chunk_tmp` + legacy circuit `fp_temp_artifact`)
    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type=%s AND state='active' AND dedupe_key = ANY(%s)"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        delta_items_t3: list[tuple[str, dict[str, Any]]] = []
        for r in rows:
            p = r["payload"] or {}
            sh = str(p.get("sha256") or "").lower()
            b64 = p.get("chunk_b64")
            if sh and isinstance(b64, str):
                raw_b = base64.b64decode(b64.encode("ascii"))
                if is_cas_delta_bytes(raw_b):
                    delta_items_t3.append(
                        (
                            sh,
                            {
                                "raw_bytes": raw_b,
                                "metadata": p,
                                "artifact_id": r["id"],
                                "project_id": project_id,
                                "block_id": block_id,
                                "pack_family": pf,
                                "artifact_kind": ak,
                            },
                        )
                    )
                else:
                    out[sh] = raw_b

        remaining_legacy = [h for h in remaining if h not in out and not any(h == dh for dh, _ in delta_items_t3)]
        if pf in CIRCUIT_CAS_PACK_FAMILIES and remaining_legacy:
            vnames = [cas_view_name(pf, h) for h in remaining_legacy]
            rows2 = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} "
                    "WHERE record_type=%s AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                    "AND payload->>'view_name' = ANY(%s)"
                ).format(tbl),
                (LEGACY_TEMP_ARTIFACT_RECORD_TYPE, project_id, block_id, CAS_VERSION_SENTINEL, vnames),
            ).fetchall()
            for r in rows2:
                p = r.get("payload") or {}
                sh = _extract_legacy_temp_logical_sha(p, pf)
                b64 = p.get("artifact_bytes_b64")
                if len(sh) == 64 and isinstance(b64, str):
                    raw_b = base64.b64decode(b64.encode("ascii"))
                    if is_cas_delta_bytes(raw_b):
                        delta_items_t3.append(
                            (
                                sh,
                                {
                                    "raw_bytes": raw_b,
                                    "metadata": dict(p.get("metadata") or {}),
                                    "artifact_id": r["id"],
                                    "project_id": project_id,
                                    "block_id": block_id,
                                    "pack_family": pf,
                                    "artifact_kind": "other",
                                },
                            )
                        )
                    else:
                        out[sh] = raw_b

        if delta_items_t3:
            resolved_t3 = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_items_t3])
            for (sh, _), rec_b in zip(delta_items_t3, resolved_t3):
                out[sh] = rec_b

    return out


def read_raw_cas_l0_chunks(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    sha256_hexes: Sequence[str],
) -> dict[str, bytes]:
    """Read raw stored bytes ONLY for active L0 (non-delta) CAS chunks with ZERO bridge decompression/reconstruction."""
    pf = _validate_pack_family(pack_family)
    ak = cas_artifact_kind(pf)
    _, has_cas, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return {}
    out: dict[str, bytes] = {}
    remaining = unique_shas

    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames = [cas_view_name(pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha, artifact_bytes FROM {} "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
                "AND COALESCE(view_name,'') = ANY(%s) AND state='active' "
                "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, ak, vnames),
        ).fetchall()
        for r in rows:
            lsh = str(r["logical_sha"] or "").lower()
            raw_b = bytes(r["artifact_bytes"]) if r.get("artifact_bytes") is not None else b""
            if lsh and raw_b and not is_cas_delta_bytes(raw_b):
                out[lsh] = raw_b
        remaining = [h for h in remaining if h not in out]

    if has_cas and remaining and pf not in CIRCUIT_CAS_PACK_FAMILIES:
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

    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT payload FROM {} WHERE record_type=%s AND state='active' "
                "AND dedupe_key = ANY(%s) AND COALESCE(payload->>'delta_magic', '') <> 'DAFPDLT1'"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        for r in rows:
            p = r.get("payload") or {}
            sh = str(p.get("sha256") or "").lower()
            b64 = p.get("chunk_b64")
            if sh and isinstance(b64, str):
                raw_b = base64.b64decode(b64.encode("ascii"))
                if not is_cas_delta_bytes(raw_b):
                    out[sh] = raw_b
        remaining = [h for h in remaining if h not in out]

        if pf in CIRCUIT_CAS_PACK_FAMILIES and remaining:
            vnames = [cas_view_name(pf, h) for h in remaining]
            rows2 = conn.execute(
                sql.SQL(
                    "SELECT payload FROM {} WHERE record_type=%s AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                    "AND payload->>'view_name' = ANY(%s) "
                    "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1'"
                ).format(tbl),
                (LEGACY_TEMP_ARTIFACT_RECORD_TYPE, project_id, block_id, CAS_VERSION_SENTINEL, vnames),
            ).fetchall()
            for r in rows2:
                p = r.get("payload") or {}
                sh = _extract_legacy_temp_logical_sha(p, pf)
                b64 = p.get("artifact_bytes_b64")
                if len(sh) == 64 and isinstance(b64, str):
                    raw_b = base64.b64decode(b64.encode("ascii"))
                    if not is_cas_delta_bytes(raw_b):
                        out[sh] = raw_b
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
    ak = cas_artifact_kind(pf)
    _, _, has_art, has_trk = detect_cas_backends(conn, schema)
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in sha256_hexes if s and len(s.strip()) == 64))
    if not unique_shas:
        return {}
    out: dict[str, dict[str, Any]] = {}
    remaining = unique_shas

    if has_art and remaining:
        tbl = sql.Identifier(schema, "di_design_artifact")
        vnames = [cas_view_name(pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT id, COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha, "
                "COALESCE((metadata->>'logical_byte_length')::bigint, byte_length) AS logical_len, "
                "byte_length AS stored_len FROM {} "
                "WHERE project_id=%s AND block_id=%s "
                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND artifact_kind=%s AND COALESCE(view_name,'') = ANY(%s) "
                "AND state='active'"
            ).format(tbl),
            (project_id, block_id, CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, ak, vnames),
        ).fetchall()
        for r in rows:
            sh = str(r["logical_sha"] or "").lower()
            if sh:
                out[sh] = {
                    "id": r["id"],
                    "sha256_hex": sh,
                    "byte_length": int(r["logical_len"] or r["stored_len"] or 0),
                    "stored_byte_length": int(r["stored_len"] or 0),
                }
        remaining = [h for h in remaining if h not in out]

    if has_trk and is_temp_fallback_enabled() and remaining:
        tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        dkeys = [_cas_temp_dedupe_key(project_id, block_id, pf, h) for h in remaining]
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload->>'sha256' AS sha256, "
                "COALESCE((payload->>'logical_byte_length')::bigint, (payload->>'byte_length')::bigint) AS logical_len, "
                "(payload->>'byte_length')::bigint AS stored_len FROM {} "
                "WHERE record_type=%s AND state='active' AND dedupe_key = ANY(%s)"
            ).format(tbl),
            (CAS_TEMP_RECORD_TYPE, dkeys),
        ).fetchall()
        for r in rows:
            sh = str(r["sha256"] or "").lower()
            if sh:
                out[sh] = {
                    "id": r["id"],
                    "sha256_hex": sh,
                    "byte_length": int(r["logical_len"] or r["stored_len"] or 0),
                    "stored_byte_length": int(r["stored_len"] or 0),
                }
        remaining = [h for h in remaining if h not in out]

        if pf in CIRCUIT_CAS_PACK_FAMILIES and remaining:
            vnames = [cas_view_name(pf, h) for h in remaining]
            rows2 = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} "
                    "WHERE record_type=%s AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'=%s AND payload->>'artifact_kind'='other' "
                    "AND payload->>'view_name' = ANY(%s)"
                ).format(tbl),
                (LEGACY_TEMP_ARTIFACT_RECORD_TYPE, project_id, block_id, CAS_VERSION_SENTINEL, vnames),
            ).fetchall()
            for r in rows2:
                p = r.get("payload") or {}
                sh = _extract_legacy_temp_logical_sha(p, pf)
                if len(sh) == 64:
                    m = p.get("metadata") if isinstance(p.get("metadata"), Mapping) else {}
                    stored_len = int(p.get("byte_length") or 0)
                    logical_len = int(m.get("logical_byte_length") or stored_len)
                    out[sh] = {
                        "id": r["id"],
                        "sha256_hex": sh,
                        "byte_length": logical_len,
                        "stored_byte_length": stored_len,
                    }

    return out


def prune_unreferenced_cas_chunks(
    conn: Any,
    schema: str,
    *,
    referenced_keys: set[tuple[str, str, str, str]],
    grace_seconds: int = 3600,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Exact Mark-and-Sweep GC for unreferenced CAS chunks older than `grace_seconds`."""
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

    # 2. Option A: di_design_artifact (__cas__ rows, using logical SHA-256 so DAFPDLT1 delta rows match)
    if has_art:
        tbl = sql.Identifier(schema, "di_design_artifact")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, view_name, "
                "COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha, "
                "byte_length, metadata->>'pack_family' AS pack_family "
                "FROM {} "
                "WHERE COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                "AND view_name LIKE %s AND created_at < %s"
            ).format(tbl),
            (CAS_VERSION_SENTINEL, CAS_STAGE_SENTINEL, f"{CAS_VIEW_PREFIX}%", cutoff),
        ).fetchall()
        doomed_ids: list[UUID] = []
        doomed_bytes = 0
        for r in rows:
            pf = str(r["pack_family"] or "net_route")
            sh = str(r["logical_sha"] or "").lower()
            if len(sh) != 64:
                vn = str(r.get("view_name") or "")
                pfx = f"{CAS_VIEW_PREFIX}{pf}:"
                if vn.startswith(pfx):
                    sh = vn[len(pfx) :].lower()
            if (r["project_id"], r["block_id"], pf, sh) not in referenced_keys:
                doomed_ids.append(r["id"])
                doomed_bytes += int(r["byte_length"] or 0)
        summary["design_artifact"] = {"rows": len(doomed_ids), "bytes": doomed_bytes}
        if not dry_run and doomed_ids:
            conn.execute(sql.SQL("DELETE FROM {} WHERE id = ANY(%s)").format(tbl), (doomed_ids,))

    # 3. Tier 3: temp_fallback (`fp_cas_chunk_tmp` + legacy circuit `fp_temp_artifact` CAS rows)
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

        rows_leg = conn.execute(
            sql.SQL(
                "SELECT id, payload FROM {} "
                "WHERE record_type=%s AND payload->>'version_id'=%s "
                "AND payload->>'view_name' LIKE %s AND created_at < %s"
            ).format(tbl),
            (LEGACY_TEMP_ARTIFACT_RECORD_TYPE, CAS_VERSION_SENTINEL, f"{CAS_VIEW_PREFIX}%", cutoff),
        ).fetchall()
        for r in rows_leg:
            p = r.get("payload") or {}
            vn = str(p.get("view_name") or "")
            m = p.get("metadata") if isinstance(p.get("metadata"), Mapping) else {}
            pf = str(m.get("pack_family") or "")
            if not pf and vn.startswith(CAS_VIEW_PREFIX):
                parts = vn[len(CAS_VIEW_PREFIX) :].split(":", 1)
                if len(parts) == 2:
                    pf = parts[0]
            sh = _extract_legacy_temp_logical_sha(p, pf)
            key = (str(p.get("project_id") or ""), str(p.get("block_id") or ""), pf, sh)
            if pf and key not in referenced_keys:
                doomed_tids.append(r["id"])
                doomed_tbytes += int(p.get("byte_length") or 0)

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
