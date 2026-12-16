"""Universal block-aware raw-space binary delta (`DAFPDLT1` v1) store & OA reconstruction cache.

Transparently delta-compresses CAS parts for all 9 non-net_route / non-netlist pack families:
  `cell_pack`, `cell_name_pack`, `pin_pack`, `pmk_pack`, `cts_pack`,
  `routing_pack`, `scan_pack`, `timing_pack`, `sdc_pack`.

Design invariants:
- ZERO DB DDL changes: stored inside existing `di_design_artifact` (`view_name='cas_chunk:<pf>:<logical_sha>'`)
  and `temp_artifact_fallback` (`fp_cas_chunk_tmp` / `fp_temp_artifact`).
- Satisfies `di_design_artifact_bytes_ck` (`sha256 = sha256(artifact_bytes)`, `byte_length = octet_length(...)`)
  strictly by storing the delta's physical SHA-256 in `sha256` and the logical SHA-256 in `view_name` +
  `metadata['sha256']`.
- 100% bit-for-bit lossless: Rust `encode_cas_delta_rs` verifies exact static-`libz` recompression per block
  at encode time, and `reconstruct_cas_delta_chain_rs` verifies exact SHA-256 on reconstruction.
- Bounded chain depth (`max_depth = 4`, auto-promote to L0 base at `> 65%` ratio) + bounded OA low-RAM LRU
  cache (`FLOORPLAN_DELTA_CACHE_MIB`, default `48 MiB`).
"""
from __future__ import annotations

import base64
from collections import OrderedDict
import os
import threading
from typing import Any, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.errors import DomainError
from ._rust_accel import get_rust_accel

CAS_DELTA_MAGIC = b"DAFPDLT1"
CAS_DELTA_MAX_DEPTH = 4
CAS_DELTA_MAX_RATIO = 0.65
CAS_DELTA_LEAF_REANCHOR_RATIO = 0.25
CAS_DELTA_MIN_PART_BYTES = 512

CAS_DELTA_PACK_FAMILIES: frozenset[str] = frozenset(
    {
        "cell_pack",
        "cell_name_pack",
        "pin_pack",
        "pmk_pack",
        "cts_pack",
        "routing_pack",
        "scan_pack",
        "timing_pack",
        "sdc_pack",
        "netlist_pack",
    }
)


def is_cas_delta_enabled() -> bool:
    raw = os.environ.get("AREA_POWER_CAS_DELTA_ENABLED", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_cas_delta_bytes(data: bytes | memoryview | None) -> bool:
    if not data or len(data) < 92:
        return False
    return bytes(data[:8]) == CAS_DELTA_MAGIC


def is_cas_delta_metadata(meta: dict[str, Any] | None) -> bool:
    return isinstance(meta, dict) and meta.get("delta_magic") == "DAFPDLT1"


def compute_cas_part_sketch(part_bytes: bytes) -> list[str]:
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "compute_cas_part_sketch_rs") or not part_bytes:
        return []
    vals = rs.compute_cas_part_sketch_rs(part_bytes)
    return [f"{int(v):016x}" for v in vals]


def sketch_overlap_score(a: Sequence[str], b: Sequence[str]) -> int:
    if not a or not b or len(a) != len(b):
        return 0
    return sum(1 for x, y in zip(a, b) if x == y)


def inspect_cas_delta_header(delta_frame: bytes) -> tuple[str, int, str]:
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "inspect_cas_delta_header_rs"):
        base_sha, orig_len, orig_sha = rs.inspect_cas_delta_header_rs(delta_frame)
        return str(base_sha), int(orig_len), str(orig_sha)
    if len(delta_frame) < 92 or delta_frame[:8] != CAS_DELTA_MAGIC:
        raise DomainError("Invalid DAFPDLT1 delta frame.", code="corrupt_cas_delta", status_code=500)
    import struct

    base_sha = delta_frame[12:44].hex()
    orig_len = struct.unpack_from("<I", delta_frame, 44)[0]
    orig_sha = delta_frame[48:80].hex()
    return base_sha, int(orig_len), orig_sha


def encode_cas_delta(
    base_bytes: bytes,
    child_bytes: bytes,
    *,
    max_ratio: float = CAS_DELTA_MAX_RATIO,
) -> bytes | None:
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "encode_cas_delta_rs"):
        return None
    out = rs.encode_cas_delta_rs(base_bytes, child_bytes, float(max_ratio))
    return bytes(out) if out is not None else None


def reconstruct_cas_delta_chain(base_bytes: bytes, delta_frames: Sequence[bytes]) -> bytes:
    if not delta_frames:
        return base_bytes
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "reconstruct_cas_delta_chain_rs"):
        raise DomainError(
            "Rust floorplan accelerator is required to reconstruct DAFPDLT1 delta artifacts.",
            code="cas_delta_accel_missing",
            status_code=503,
        )
    try:
        return bytes(rs.reconstruct_cas_delta_chain_rs(base_bytes, [bytes(d) for d in delta_frames]))
    except Exception as exc:
        raise DomainError(
            f"Failed to reconstruct DAFPDLT1 delta artifact: {exc}",
            code="corrupt_cas_delta",
            status_code=500,
        ) from exc


# ── Bounded Low-RAM OA Reconstructed-Part LRU Cache ──────────────────────────

def _env_delta_cache_bytes() -> int:
    try:
        mib = int(os.environ.get("FLOORPLAN_DELTA_CACHE_MIB", "48").strip())
    except ValueError:
        mib = 48
    return max(8, min(512, mib)) * 1024 * 1024


_DELTA_CACHE_MAX_BYTES = _env_delta_cache_bytes()
_DELTA_CACHE_MAX_ITEMS = 512
_DELTA_CACHE_LOCK = threading.Lock()
_DELTA_CACHE: OrderedDict[tuple[str, ...], bytes] = OrderedDict()
_DELTA_CACHE_BYTES = 0


def clear_cas_delta_cache() -> None:
    global _DELTA_CACHE_BYTES
    with _DELTA_CACHE_LOCK:
        _DELTA_CACHE.clear()
        _DELTA_CACHE_BYTES = 0


def cas_delta_cache_stats() -> tuple[int, int]:
    with _DELTA_CACHE_LOCK:
        return len(_DELTA_CACHE), _DELTA_CACHE_BYTES


def _cache_get(key: tuple[str, ...]) -> bytes | None:
    with _DELTA_CACHE_LOCK:
        hit = _DELTA_CACHE.get(key)
        if hit is not None:
            _DELTA_CACHE.move_to_end(key)
        return hit


def _cache_put(key: tuple[str, ...], blob: bytes) -> None:
    global _DELTA_CACHE_BYTES
    blen = len(blob)
    if blen <= 0 or blen > _DELTA_CACHE_MAX_BYTES // 2:
        return
    with _DELTA_CACHE_LOCK:
        prev = _DELTA_CACHE.pop(key, None)
        if prev is not None:
            _DELTA_CACHE_BYTES -= len(prev)
        _DELTA_CACHE[key] = blob
        _DELTA_CACHE_BYTES += blen
        while len(_DELTA_CACHE) > _DELTA_CACHE_MAX_ITEMS or _DELTA_CACHE_BYTES > _DELTA_CACHE_MAX_BYTES:
            _, evicted = _DELTA_CACHE.popitem(last=False)
            _DELTA_CACHE_BYTES -= len(evicted)


def _fetch_artifact_row_for_delta(
    conn: Any,
    schema: str,
    *,
    artifact_id: UUID | None = None,
    project_id: str | None = None,
    block_id: str | None = None,
    pack_family: str | None = None,
    logical_sha: str | None = None,
    artifact_kind: str | None = None,
) -> tuple[UUID | None, bytes, dict[str, Any]] | None:
    """Load one CAS base/delta row by UUID or `(project, block, pack_family, logical_sha)` across tiers."""
    art_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    has_art = bool(art_exists_row and art_exists_row["ok"])

    if has_art:
        tbl = sql.Identifier(schema, "di_design_artifact")
        if artifact_id is not None:
            row = conn.execute(
                sql.SQL("SELECT id, artifact_bytes, metadata FROM {} WHERE id=%s AND state='active'").format(tbl),
                (artifact_id,),
            ).fetchone()
            if row and row.get("artifact_bytes") is not None:
                return row["id"], bytes(row["artifact_bytes"]), dict(row.get("metadata") or {})
        if project_id and block_id and pack_family and logical_sha:
            vname = f"cas_chunk:{pack_family}:{logical_sha.lower()}"
            if artifact_kind:
                row = conn.execute(
                    sql.SQL(
                        "SELECT id, artifact_bytes, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                        "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                        "AND view_name=%s AND state='active' LIMIT 1"
                    ).format(tbl),
                    (project_id, block_id, artifact_kind, vname),
                ).fetchone()
            else:
                row = conn.execute(
                    sql.SQL(
                        "SELECT id, artifact_bytes, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                        "AND COALESCE(design_stage,'')='__cas__' AND view_name=%s AND state='active' LIMIT 1"
                    ).format(tbl),
                    (project_id, block_id, vname),
                ).fetchone()
            if row and row.get("artifact_bytes") is not None:
                return row["id"], bytes(row["artifact_bytes"]), dict(row.get("metadata") or {})

    # Fallback: tracking table (`fp_cas_chunk_tmp` and `fp_temp_artifact`)
    tr_exists_row = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
    ).fetchone()
    if tr_exists_row and tr_exists_row["ok"]:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        if artifact_id is not None:
            trow = conn.execute(
                sql.SQL(
                    "SELECT id, record_type, payload FROM {} "
                    "WHERE id=%s AND record_type IN ('fp_cas_chunk_tmp', 'fp_temp_artifact') AND state='active'"
                ).format(tr_tbl),
                (artifact_id,),
            ).fetchone()
            if trow:
                p = trow.get("payload") or {}
                if trow["record_type"] == "fp_cas_chunk_tmp" and isinstance(p.get("chunk_b64"), str):
                    return trow["id"], base64.b64decode(p["chunk_b64"].encode("ascii")), dict(p)
                if trow["record_type"] == "fp_temp_artifact" and isinstance(p.get("artifact_bytes_b64"), str):
                    return (
                        trow["id"],
                        base64.b64decode(p["artifact_bytes_b64"].encode("ascii")),
                        dict(p.get("metadata") or {}),
                    )
        if project_id and block_id and pack_family and logical_sha:
            from hashlib import sha256 as _sha256

            dkey = _sha256(f"cas:{project_id}:{block_id}:{pack_family}:{logical_sha.lower()}".encode("utf-8")).digest()
            trow = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND dedupe_key=%s AND state='active'"
                ).format(tr_tbl),
                (dkey,),
            ).fetchone()
            if trow:
                p = trow.get("payload") or {}
                if isinstance(p.get("chunk_b64"), str):
                    return trow["id"], base64.b64decode(p["chunk_b64"].encode("ascii")), dict(p)
            vname = f"cas_chunk:{pack_family}:{logical_sha.lower()}"
            trow2 = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'='__cas__' AND payload->>'view_name'=%s LIMIT 1"
                ).format(tr_tbl),
                (project_id, block_id, vname),
            ).fetchone()
            if trow2:
                p = trow2.get("payload") or {}
                if isinstance(p.get("artifact_bytes_b64"), str):
                    return (
                        trow2["id"],
                        base64.b64decode(p["artifact_bytes_b64"].encode("ascii")),
                        dict(p.get("metadata") or {}),
                    )
    return None


def resolve_cas_artifact_bytes(
    conn: Any,
    schema: str,
    *,
    raw_bytes: bytes,
    metadata: dict[str, Any] | None = None,
    artifact_id: UUID | None = None,
    project_id: str | None = None,
    block_id: str | None = None,
    pack_family: str | None = None,
    artifact_kind: str | None = None,
) -> bytes:
    """Return exact reconstructed bytes if `raw_bytes` is a `DAFPDLT1` delta, else return `raw_bytes` untouched."""
    if not is_cas_delta_bytes(raw_bytes):
        return raw_bytes

    meta = metadata or {}
    base_sha, _, logical_sha = inspect_cas_delta_header(raw_bytes)
    cache_key: tuple[str, ...] = (
        ("id", str(artifact_id), logical_sha)
        if artifact_id is not None
        else ("sha", project_id or "", block_id or "", pack_family or "", logical_sha)
    )
    cached = _cache_get(cache_key)
    if cached is not None:
        return cached

    # Walk chain backwards until hitting the L0 non-delta base (bounded <= 16 hops)
    deltas_rev: list[bytes] = [raw_bytes]
    cur_meta = meta
    cur_base_sha = base_sha
    cur_pf = pack_family or str(meta.get("pack_family") or "")
    visited_shas: set[str] = {logical_sha}
    base_bytes: bytes | None = None

    for _ in range(16):
        if cur_base_sha in visited_shas:
            raise DomainError("Cycle detected in DAFPDLT1 delta chain.", code="corrupt_cas_delta", status_code=500)
        visited_shas.add(cur_base_sha)

        base_uid: UUID | None = None
        raw_bid = cur_meta.get("delta_base_id")
        if raw_bid:
            try:
                base_uid = UUID(str(raw_bid))
            except (ValueError, TypeError):
                base_uid = None

        # Fast-path: check if parent itself is already in LRU cache!
        if base_uid is not None:
            parent_cached = _cache_get(("id", str(base_uid), cur_base_sha))
            if parent_cached is not None:
                base_bytes = parent_cached
                break
        if project_id and block_id and cur_pf:
            parent_cached2 = _cache_get(("sha", project_id, block_id, cur_pf, cur_base_sha))
            if parent_cached2 is not None:
                base_bytes = parent_cached2
                break

        fetched = _fetch_artifact_row_for_delta(
            conn,
            schema,
            artifact_id=base_uid,
            project_id=project_id,
            block_id=block_id,
            pack_family=cur_pf or None,
            logical_sha=cur_base_sha,
            artifact_kind=artifact_kind,
        )
        if fetched is None:
            raise DomainError(
                f"Missing DAFPDLT1 base artifact ({cur_base_sha[:12]}) during reconstruction.",
                code="cas_delta_base_missing",
                status_code=500,
            )
        f_uid, f_bytes, f_meta = fetched
        if not is_cas_delta_bytes(f_bytes):
            base_bytes = f_bytes
            break
        deltas_rev.append(f_bytes)
        cur_meta = f_meta
        cur_base_sha, _, _ = inspect_cas_delta_header(f_bytes)

    if base_bytes is None:
        raise DomainError("DAFPDLT1 delta chain exceeded maximum depth.", code="corrupt_cas_delta", status_code=500)

    deltas_fwd = list(reversed(deltas_rev))
    reconstructed = reconstruct_cas_delta_chain(base_bytes, deltas_fwd)
    _cache_put(cache_key, reconstructed)
    return reconstructed


# ── Ingest-Time Candidate Discovery & Delta Compression ──────────────────────

def load_delta_candidates(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    artifact_kind: str = "routing",
    use_temp_fallback: bool = False,
    max_depth: int = CAS_DELTA_MAX_DEPTH,
    limit: int = 300,
) -> list[dict[str, Any]]:
    """Fetch lightweight metadata + MinHash sketches of recent active CAS parts (ZERO TOAST read)."""
    if pack_family not in CAS_DELTA_PACK_FAMILIES or not is_cas_delta_enabled():
        return []
    out: list[dict[str, Any]] = []
    prefix = f"cas_chunk:{pack_family}:"

    if not use_temp_fallback:
        art_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if art_exists and art_exists["ok"]:
            tbl = sql.Identifier(schema, "di_design_artifact")
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, view_name, byte_length, metadata FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                    "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                    "AND view_name LIKE %s AND state='active' "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tbl),
                (project_id, block_id, artifact_kind, prefix + "%", int(limit)),
            ).fetchall()
            for r in rows:
                m = r.get("metadata") or {}
                if not isinstance(m, dict):
                    continue
                if pack_family == "netlist_pack" and m.get("netlist_frame_type") != "digest":
                    continue
                depth = int(m.get("delta_depth") or 0)
                if depth < 0 or depth >= max_depth:
                    continue
                vn = str(r.get("view_name") or "")
                lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                if len(lsha) != 64:
                    continue
                sk = m.get("sketch")
                out.append(
                    {
                        "id": r["id"],
                        "logical_sha256": lsha,
                        "logical_byte_length": int(m.get("logical_byte_length") or r.get("byte_length") or 0),
                        "delta_depth": depth,
                        "sketch": list(sk) if isinstance(sk, list) else [],
                    }
                )
            return out

    # Temp fallback candidates
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
    ).fetchone()
    if tr_exists and tr_exists["ok"]:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        if artifact_kind == "other":
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, payload->>'view_name' AS view_name, "
                    "COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length, "
                    "payload->'metadata' AS metadata "
                    "FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'version_id'='__cas__' AND payload->>'view_name' LIKE %s "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tr_tbl),
                (project_id, block_id, prefix + "%", int(limit)),
            ).fetchall()
        else:
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, payload->>'sha256' AS logical_sha, "
                    "COALESCE((payload->>'logical_byte_length')::bigint, (payload->>'byte_length')::bigint, 0) AS byte_length, "
                    "COALESCE((payload->>'delta_depth')::int, 0) AS delta_depth, "
                    "payload->'sketch' AS sketch "
                    "FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                    "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                    "AND payload->>'pack_family'=%s "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tr_tbl),
                (project_id, block_id, pack_family, int(limit)),
            ).fetchall()
        for r in rows:
            if artifact_kind == "other":
                m = r.get("metadata") or {}
                if not isinstance(m, dict):
                    continue
                if pack_family == "netlist_pack" and m.get("netlist_frame_type") != "digest":
                    continue
                depth = int(m.get("delta_depth") or 0)
                if depth < 0 or depth >= max_depth:
                    continue
                vn = str(r.get("view_name") or "")
                lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                sk = m.get("sketch")
                lblen = int(m.get("logical_byte_length") or r.get("byte_length") or 0)
            else:
                depth = int(r.get("delta_depth") or 0)
                if depth < 0 or depth >= max_depth:
                    continue
                lsha = str(r.get("logical_sha") or "").lower()
                sk = r.get("sketch")
                lblen = int(r.get("byte_length") or 0)
            if len(lsha) != 64:
                continue
            out.append(
                {
                    "id": r["id"],
                    "logical_sha256": lsha,
                    "logical_byte_length": lblen,
                    "delta_depth": depth,
                    "sketch": list(sk) if isinstance(sk, list) else [],
                }
            )
    return out


def try_delta_compress_for_storage(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    logical_sha256: str,
    part_bytes: bytes,
    artifact_kind: str = "routing",
    use_temp_fallback: bool = False,
    candidates: list[dict[str, Any]] | None = None,
    max_depth: int = CAS_DELTA_MAX_DEPTH,
    max_ratio: float = CAS_DELTA_MAX_RATIO,
) -> tuple[bytes, dict[str, Any]]:
    """Attempt bounded-depth `DAFPDLT1` delta compression against the best active CAS candidate.

    Returns `(stored_bytes, extra_metadata)`. Falls back cleanly to full L0 base whenever delta
    compression is disabled, no similar base exists, or savings fall below `1 - max_ratio`.
    """
    sketch = compute_cas_part_sketch(part_bytes)
    base_meta: dict[str, Any] = {
        "logical_byte_length": len(part_bytes),
        "delta_depth": 0,
        "sketch": sketch,
    }
    if (
        pack_family not in CAS_DELTA_PACK_FAMILIES
        or not is_cas_delta_enabled()
        or len(part_bytes) < CAS_DELTA_MIN_PART_BYTES
        or not sketch
    ):
        return part_bytes, base_meta

    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "encode_cas_delta_rs"):
        return part_bytes, base_meta

    cands = candidates if candidates is not None else load_delta_candidates(
        conn,
        schema,
        project_id=project_id,
        block_id=block_id,
        pack_family=pack_family,
        artifact_kind=artifact_kind,
        use_temp_fallback=use_temp_fallback,
        max_depth=max_depth,
    )
    if not cands:
        return part_bytes, base_meta

    # Score candidates by MinHash sketch overlap; prefer higher overlap, then deeper (fresher) anchor, then closer size
    part_len = len(part_bytes)
    scored: list[tuple[int, int, int, dict[str, Any]]] = []
    for c in cands:
        c_sha = c["logical_sha256"]
        if c_sha == logical_sha256:
            continue
        c_depth = int(c.get("delta_depth") or 0)
        if c_depth >= max_depth:
            continue
        ov = sketch_overlap_score(sketch, c.get("sketch") or ())
        # Allow 0-overlap fallback ONLY when candidate pool is very small (e.g. single-part routing/timing/sdc)
        # and size is within 3x
        c_len = int(c.get("logical_byte_length") or 0)
        if ov == 0:
            if len(cands) > 16 or c_len <= 0 or c_len > part_len * 3 or part_len > c_len * 3:
                continue
        size_diff = -abs(c_len - part_len)
        scored.append((ov, c_depth, size_diff, c))

    if not scored:
        return part_bytes, base_meta

    scored.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)

    def _try_encode_against(cand: dict[str, Any]) -> bytes | None:
        fetched = _fetch_artifact_row_for_delta(
            conn,
            schema,
            artifact_id=cand.get("id"),
            project_id=project_id,
            block_id=block_id,
            pack_family=pack_family,
            logical_sha=cand["logical_sha256"],
            artifact_kind=artifact_kind,
        )
        if fetched is None:
            return None
        f_uid, f_bytes, f_meta = fetched
        base_full = resolve_cas_artifact_bytes(
            conn,
            schema,
            raw_bytes=f_bytes,
            metadata=f_meta,
            artifact_id=f_uid,
            project_id=project_id,
            block_id=block_id,
            pack_family=pack_family,
            artifact_kind=artifact_kind,
        )
        return encode_cas_delta(base_full, part_bytes, max_ratio=max_ratio)

    best_cand = scored[0][3]
    best_delta = _try_encode_against(best_cand)

    # Smart checkpoint promotion: if attaching creates a leaf at max_depth and delta > 25%, try shallow anchor (depth <= max_depth - 2)
    if (
        best_delta is not None
        and int(best_cand.get("delta_depth") or 0) == max_depth - 1
        and max_depth >= 3
        and len(best_delta) > int(part_len * CAS_DELTA_LEAF_REANCHOR_RATIO)
    ):
        shallow = [x[3] for x in scored[1:] if int(x[3].get("delta_depth") or 0) <= max_depth - 2]
        if shallow:
            alt_cand = shallow[0]
            alt_delta = _try_encode_against(alt_cand)
            if alt_delta is not None and len(alt_delta) <= int(len(best_delta) * 1.35):
                best_cand = alt_cand
                best_delta = alt_delta

    # If top candidate failed (e.g. sketch collision), try runner-up once
    if best_delta is None and len(scored) > 1 and scored[1][0] >= 1:
        alt_cand = scored[1][3]
        alt_delta = _try_encode_against(alt_cand)
        if alt_delta is not None:
            best_cand = alt_cand
            best_delta = alt_delta

    if best_delta is None:
        return part_bytes, base_meta

    new_depth = int(best_cand.get("delta_depth") or 0) + 1
    delta_meta: dict[str, Any] = {
        "logical_byte_length": part_len,
        "delta_magic": "DAFPDLT1",
        "delta_base_id": str(best_cand["id"]) if best_cand.get("id") else None,
        "delta_base_sha256": best_cand["logical_sha256"],
        "delta_depth": new_depth,
        "sketch": sketch,
    }
    return best_delta, delta_meta


# ── Transitive Mark-and-Sweep GC Ancestor Expansion ──────────────────────────

def expand_transitive_delta_references(
    conn: Any,
    schema: str,
    *,
    referenced_ids: set[UUID],
    referenced_cas_keys: set[tuple[str, str, str, str]],
) -> None:
    """Transitively protect every `DAFPDLT1` base artifact UUID and `(project, block, family, sha256)` key."""
    art_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if art_exists and art_exists["ok"]:
        tbl = sql.Identifier(schema, "di_design_artifact")
        frontier_ids = set(referenced_ids)
        visited_ids = set(referenced_ids)
        # Also seed from referenced_cas_keys so CAS-key-only references expand too
        if referenced_cas_keys:
            by_scope: dict[tuple[str, str], list[str]] = {}
            for pid, bid, pf, sh in referenced_cas_keys:
                if pf in CAS_DELTA_PACK_FAMILIES:
                    by_scope.setdefault((pid, bid), []).append(f"cas_chunk:{pf}:{sh}")
            for (pid, bid), vnames in by_scope.items():
                rows = conn.execute(
                    sql.SQL(
                        "SELECT id FROM {} WHERE project_id=%s AND block_id=%s "
                        "AND COALESCE(version_id,'')='__cas__' AND view_name = ANY(%s) AND state='active'"
                    ).format(tbl),
                    (pid, bid, vnames),
                ).fetchall()
                for r in rows:
                    uid = r["id"]
                    if uid not in visited_ids:
                        visited_ids.add(uid)
                        frontier_ids.add(uid)
                        referenced_ids.add(uid)

        for _ in range(16):
            if not frontier_ids:
                break
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, project_id, block_id, metadata FROM {} "
                    "WHERE id = ANY(%s) AND metadata->>'delta_magic' = 'DAFPDLT1'"
                ).format(tbl),
                (list(frontier_ids),),
            ).fetchall()
            next_frontier: set[UUID] = set()
            for r in rows:
                m = r.get("metadata") or {}
                pid = str(r.get("project_id") or "")
                bid = str(r.get("block_id") or "")
                pf = str(m.get("pack_family") or "")
                bsha = str(m.get("delta_base_sha256") or "").lower()
                if pid and bid and pf and len(bsha) == 64:
                    referenced_cas_keys.add((pid, bid, pf, bsha))
                raw_bid = m.get("delta_base_id")
                if raw_bid:
                    try:
                        buid = UUID(str(raw_bid))
                        referenced_ids.add(buid)
                        if buid not in visited_ids:
                            visited_ids.add(buid)
                            next_frontier.add(buid)
                    except (ValueError, TypeError):
                        pass
                elif pid and bid and pf and len(bsha) == 64:
                    brow = conn.execute(
                        sql.SQL(
                            "SELECT id FROM {} WHERE project_id=%s AND block_id=%s "
                            "AND COALESCE(version_id,'')='__cas__' AND view_name=%s AND state='active' LIMIT 1"
                        ).format(tbl),
                        (pid, bid, f"cas_chunk:{pf}:{bsha}"),
                    ).fetchone()
                    if brow and brow["id"] not in visited_ids:
                        buid = brow["id"]
                        referenced_ids.add(buid)
                        visited_ids.add(buid)
                        next_frontier.add(buid)
            frontier_ids = next_frontier

    # Also expand delta bases in temp_fallback (`fp_cas_chunk_tmp` / `fp_temp_artifact`)
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
    ).fetchone()
    if tr_exists and tr_exists["ok"]:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        frontier_keys = {(pid, bid, pf, sh) for pid, bid, pf, sh in referenced_cas_keys if pf in CAS_DELTA_PACK_FAMILIES}
        visited_keys = set(frontier_keys)
        from hashlib import sha256 as _sha256

        for _ in range(16):
            if not frontier_keys:
                break
            dkeys = [_sha256(f"cas:{pid}:{bid}:{pf}:{sh}".encode("utf-8")).digest() for pid, bid, pf, sh in frontier_keys]
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                    "AND dedupe_key = ANY(%s) AND payload->>'delta_magic' = 'DAFPDLT1'"
                ).format(tr_tbl),
                (dkeys,),
            ).fetchall()
            next_keys: set[tuple[str, str, str, str]] = set()
            for r in rows:
                p = r.get("payload") or {}
                pid = str(p.get("project_id") or "")
                bid = str(p.get("block_id") or "")
                pf = str(p.get("pack_family") or "")
                bsha = str(p.get("delta_base_sha256") or "").lower()
                if pid and bid and pf and len(bsha) == 64:
                    k = (pid, bid, pf, bsha)
                    referenced_cas_keys.add(k)
                    if k not in visited_keys:
                        visited_keys.add(k)
                        next_keys.add(k)
                raw_bid = p.get("delta_base_id")
                if raw_bid:
                    try:
                        referenced_ids.add(UUID(str(raw_bid)))
                    except (ValueError, TypeError):
                        pass
            frontier_keys = next_keys
