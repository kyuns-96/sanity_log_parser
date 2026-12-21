"""Universal block-aware raw-space binary delta (`DAFPDLT1` v1) store, VWP Reverse-Delta planner, & OA reconstruction cache.

Supports ALL 11 pack families (parts + pack indices) transparently with ZERO DB DDL or FE changes:
  `net_route`, `netlist_pack`, `cell_pack`, `cell_name_pack`, `pin_pack`, `pmk_pack`,
  `cts_pack`, `routing_pack`, `scan_pack`, `timing_pack`, `sdc_pack`.

Design invariants:
- ZERO DB DDL changes: stored inside existing `di_design_artifact` (`view_name='cas_chunk:<pf>:<logical_sha>'`
  for CAS parts, and version-scoped rows for pack indices) and `temp_artifact_fallback`.
- Satisfies `di_design_artifact_bytes_ck` (`sha256 = sha256(artifact_bytes)`, `byte_length = octet_length(...)`)
  strictly by storing the delta's physical SHA-256 in `sha256` and the logical SHA-256 in `view_name` +
  `metadata['sha256']`.
- 100% bit-for-bit lossless: Rust `encode_cas_delta_rs` / `encode_cas_delta_batch_rs` verifies exact
  static-`libz` recompression per block at encode time, and `reconstruct_cas_delta_chain_rs` verifies exact
  SHA-256 on reconstruction.
- Reverse-Delta + 8-ECO Skip-Checkpoint: latest ECO is ALWAYS L0 (`depth = 0`, zero read overhead),
  VWP computes reverse deltas in parallel (16 Rust workers), and `vwp_bridge` performs pure metadata/SQL
  updates (zero zlib/XDelta CPU). Every `stride` (default 8) ECOs, the previous checkpoint L0 is skip-flipped
  to the new L0 so even ECO 1 after 40 ECOs stays <= ~11 hops while keeping only 1 full L0 copy in DB.
- Strict cycle-freeness: reverse deltas ONLY flip an active L0 row (`delta_magic <> 'DAFPDLT1'`) to point to
  a distinct active L0 row (`out_degree == 0`), making cycles mathematically impossible even under concurrency.
"""
from __future__ import annotations

import base64
from collections import OrderedDict
from hashlib import sha256 as _sha256
import os
import threading
from typing import Any, Mapping, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest as json_digest, dumps
from ._rust_accel import get_rust_accel

CAS_DELTA_MAGIC = b"DAFPDLT1"
CAS_DELTA_MAX_DEPTH = 8
CAS_DELTA_MAX_HOPS = 64
CAS_REVERSE_DELTA_DEFAULT_STRIDE = 8
CAS_DELTA_MAX_RATIO = 0.65
CAS_DELTA_LEAF_REANCHOR_RATIO = 0.25
CAS_DELTA_MIN_PART_BYTES = 512

CAS_DELTA_PACK_FAMILIES: frozenset[str] = frozenset(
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
        "sdc_pack",
        "netlist_pack",
    }
)


def is_cas_delta_enabled() -> bool:
    raw = os.environ.get("AREA_POWER_CAS_DELTA_ENABLED", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_bridge_server_delta_enabled() -> bool:
    """Allow ops to disable server-side forward-delta fallback on modest vwp-bridge hosts (`AREA_POWER_BRIDGE_SERVER_DELTA=0`)."""
    raw = os.environ.get("AREA_POWER_BRIDGE_SERVER_DELTA", "1").strip().lower()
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


def compute_cas_part_sketches_batch(parts: Sequence[bytes], *, workers: int = 0) -> list[list[str]]:
    if not parts:
        return []
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "compute_cas_part_sketches_batch_rs"):
        rows = rs.compute_cas_part_sketches_batch_rs([bytes(p) for p in parts], int(workers))
        return [[f"{int(v):016x}" for v in r] for r in rows]
    return [compute_cas_part_sketch(bytes(p)) for p in parts]


def sketch_overlap_score(a: Sequence[str], b: Sequence[str]) -> int:
    if not a or not b or len(a) != len(b):
        return 0
    return sum(1 for x, y in zip(a, b) if x == y)


def inspect_cas_delta_header(delta_frame: bytes) -> tuple[str, int, str]:
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "inspect_cas_delta_header_rs"):
        try:
            base_sha, orig_len, orig_sha = rs.inspect_cas_delta_header_rs(delta_frame)
            return str(base_sha), int(orig_len), str(orig_sha)
        except ValueError as exc:
            raise DomainError(str(exc), code="corrupt_cas_delta", status_code=500) from exc
    if len(delta_frame) < 92 or delta_frame[:8] != CAS_DELTA_MAGIC:
        raise DomainError("Invalid DAFPDLT1 delta frame.", code="corrupt_cas_delta", status_code=500)
    import struct

    version = struct.unpack_from("<H", delta_frame, 8)[0]
    if version != 1:
        raise DomainError(f"Unsupported DAFPDLT1 version {version}.", code="corrupt_cas_delta", status_code=500)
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


def encode_cas_delta_batch(
    pairs: Sequence[tuple[bytes, bytes]],
    *,
    max_ratio: float = CAS_DELTA_MAX_RATIO,
    workers: int = 0,
) -> list[bytes | None]:
    if not pairs:
        return []
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "encode_cas_delta_batch_rs"):
        res = rs.encode_cas_delta_batch_rs([(bytes(b), bytes(c)) for b, c in pairs], float(max_ratio), int(workers))
        return [bytes(x) if x is not None else None for x in res]
    return [encode_cas_delta(b, c, max_ratio=max_ratio) for b, c in pairs]


def reconstruct_cas_delta_chains_batch(
    chains: Sequence[tuple[bytes, Sequence[bytes]]],
    *,
    workers: int = 0,
) -> list[bytes]:
    if not chains:
        return []
    rs = get_rust_accel()
    if rs is not None and hasattr(rs, "reconstruct_cas_delta_chains_batch_rs"):
        try:
            payload = [(bytes(b), [bytes(d) for d in ds]) for b, ds in chains]
            return [bytes(x) for x in rs.reconstruct_cas_delta_chains_batch_rs(payload, int(workers))]
        except Exception as exc:
            raise DomainError(
                f"Failed to batch-reconstruct DAFPDLT1 delta artifacts: {exc}",
                code="corrupt_cas_delta",
                status_code=500,
            ) from exc
    return [reconstruct_cas_delta_chain(b, ds) for b, ds in chains]


def _fetch_artifact_rows_batch_for_delta(
    conn: Any,
    schema: str,
    *,
    has_art: bool,
    has_trk: bool,
    artifact_ids: Sequence[UUID] = (),
    sha_keys: Sequence[tuple[str, str, str, str, str | None]] = (),
) -> tuple[dict[UUID, tuple[UUID, bytes, dict[str, Any]]], dict[tuple[str, str, str, str], tuple[UUID, bytes, dict[str, Any]]]]:
    """Batch-fetch base/delta rows by UUID list and `(project, block, pack_family, logical_sha)` keys."""
    by_id: dict[UUID, tuple[UUID, bytes, dict[str, Any]]] = {}
    by_sha: dict[tuple[str, str, str, str], tuple[UUID, bytes, dict[str, Any]]] = {}

    uniq_ids = list(dict.fromkeys(artifact_ids))
    uniq_shas = list(dict.fromkeys(sha_keys))

    if has_art:
        tbl = sql.Identifier(schema, "di_design_artifact")
        if uniq_ids:
            rows = conn.execute(
                sql.SQL("SELECT id, artifact_bytes, metadata FROM {} WHERE id = ANY(%s) AND state IN ('active', 'archived')").format(tbl),
                (uniq_ids,),
            ).fetchall()
            for r in rows:
                if r.get("artifact_bytes") is not None:
                    by_id[r["id"]] = (r["id"], bytes(r["artifact_bytes"]), dict(r.get("metadata") or {}))
        if uniq_shas:
            # Group by (project_id, block_id, artifact_kind) for clean indexed ANY(%s) queries
            groups: dict[tuple[str, str, str | None], list[tuple[str, str, str]]] = {}
            for pid, bid, pf, lsha, ak in uniq_shas:
                vname = f"cas_chunk:{pf}:{lsha.lower()}"
                groups.setdefault((pid, bid, ak), []).append((pf, lsha.lower(), vname))
            for (pid, bid, ak), items in groups.items():
                vnames = list(dict.fromkeys(v for _, _, v in items))
                vname_to_key = {v: (pid, bid, pf, lsh) for pf, lsh, v in items}
                if ak:
                    rows = conn.execute(
                        sql.SQL(
                            "SELECT id, view_name, artifact_bytes, metadata FROM {} "
                            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                            "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                            "AND view_name = ANY(%s) AND state='active'"
                        ).format(tbl),
                        (pid, bid, ak, vnames),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        sql.SQL(
                            "SELECT id, view_name, artifact_bytes, metadata FROM {} "
                            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                            "AND COALESCE(design_stage,'')='__cas__' "
                            "AND view_name = ANY(%s) AND state='active'"
                        ).format(tbl),
                        (pid, bid, vnames),
                    ).fetchall()
                for r in rows:
                    vn = str(r.get("view_name") or "")
                    k = vname_to_key.get(vn)
                    if k is not None and k not in by_sha and r.get("artifact_bytes") is not None:
                        by_sha[k] = (r["id"], bytes(r["artifact_bytes"]), dict(r.get("metadata") or {}))

    miss_ids = [uid for uid in uniq_ids if uid not in by_id]
    miss_shas = [x for x in uniq_shas if (x[0], x[1], x[2], x[3].lower()) not in by_sha]

    if has_trk and (miss_ids or miss_shas):
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        if miss_ids:
            trows = conn.execute(
                sql.SQL(
                    "SELECT id, record_type, payload FROM {} "
                    "WHERE id = ANY(%s) AND record_type IN ('fp_cas_chunk_tmp', 'fp_temp_artifact') "
                    "AND state IN ('active', 'archived')"
                ).format(tr_tbl),
                (miss_ids,),
            ).fetchall()
            for trow in trows:
                p = trow.get("payload") or {}
                if trow["record_type"] == "fp_cas_chunk_tmp" and isinstance(p.get("chunk_b64"), str):
                    by_id[trow["id"]] = (trow["id"], base64.b64decode(p["chunk_b64"].encode("ascii")), dict(p))
                elif trow["record_type"] == "fp_temp_artifact" and isinstance(p.get("artifact_bytes_b64"), str):
                    by_id[trow["id"]] = (
                        trow["id"],
                        base64.b64decode(p["artifact_bytes_b64"].encode("ascii")),
                        dict(p.get("metadata") or {}),
                    )
        if miss_shas:
            dkey_to_key = {
                f"cas:{pid}:{bid}:{pf}:{lsh.lower()}": (pid, bid, pf, lsh.lower())
                for pid, bid, pf, lsh, _ in miss_shas
            }
            trows = conn.execute(
                sql.SQL(
                    "SELECT id, dedupe_key, payload FROM {} "
                    "WHERE record_type='fp_cas_chunk_tmp' AND dedupe_key = ANY(%s) AND state='active'"
                ).format(tr_tbl),
                (list(dkey_to_key.keys()),),
            ).fetchall()
            for trow in trows:
                k = dkey_to_key.get(str(trow.get("dedupe_key") or ""))
                p = trow.get("payload") or {}
                if k is not None and k not in by_sha and isinstance(p.get("chunk_b64"), str):
                    by_sha[k] = (trow["id"], base64.b64decode(p["chunk_b64"].encode("ascii")), dict(p))

            still_miss = [x for x in miss_shas if (x[0], x[1], x[2], x[3].lower()) not in by_sha]
            if still_miss:
                by_pb: dict[tuple[str, str], list[tuple[str, str, str]]] = {}
                for pid, bid, pf, lsh, _ in still_miss:
                    by_pb.setdefault((pid, bid), []).append((pf, lsh.lower(), f"cas_chunk:{pf}:{lsh.lower()}"))
                for (pid, bid), items in by_pb.items():
                    vnames = list(dict.fromkeys(v for _, _, v in items))
                    vmap = {v: (pid, bid, pf, lsh) for pf, lsh, v in items}
                    trows2 = conn.execute(
                        sql.SQL(
                            "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                            "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                            "AND payload->>'version_id'='__cas__' AND payload->>'view_name' = ANY(%s)"
                        ).format(tr_tbl),
                        (pid, bid, vnames),
                    ).fetchall()
                    for trow2 in trows2:
                        p = trow2.get("payload") or {}
                        vn = str(p.get("view_name") or "")
                        k = vmap.get(vn)
                        if k is not None and k not in by_sha and isinstance(p.get("artifact_bytes_b64"), str):
                            by_sha[k] = (
                                trow2["id"],
                                base64.b64decode(p["artifact_bytes_b64"].encode("ascii")),
                                dict(p.get("metadata") or {}),
                            )

    return by_id, by_sha


def resolve_cas_artifacts_batch(
    conn: Any,
    schema: str,
    items: Sequence[dict[str, Any]],
    *,
    workers: int = 0,
) -> list[bytes]:
    """Batch-resolve a list of possibly-`DAFPDLT1` artifacts using batched hop SQL + Rayon parallel Rust decode.

    Each item dict accepts: `raw_bytes`, `metadata` (opt), `artifact_id` (opt), `project_id` (opt),
    `block_id` (opt), `pack_family` (opt), `artifact_kind` (opt).
    """
    n = len(items)
    if n == 0:
        return []
    out: list[bytes | None] = [None] * n

    # State for items that need delta chain reconstruction
    active: list[dict[str, Any]] = []
    for idx, it in enumerate(items):
        raw_b = bytes(it["raw_bytes"])
        if not is_cas_delta_bytes(raw_b):
            out[idx] = raw_b
            continue
        meta = it.get("metadata") or {}
        aid = it.get("artifact_id")
        pid = it.get("project_id")
        bid = it.get("block_id")
        pf = it.get("pack_family") or str(meta.get("pack_family") or "")
        ak = it.get("artifact_kind")
        base_sha, _, logical_sha = inspect_cas_delta_header(raw_b)
        ckey: tuple[str, ...] = (
            ("id", str(aid), logical_sha)
            if aid is not None
            else ("sha", pid or "", bid or "", pf, logical_sha)
        )
        cached = _cache_get(ckey)
        if cached is not None:
            out[idx] = cached
            continue
        active.append(
            {
                "idx": idx,
                "cache_key": ckey,
                "deltas_rev": [raw_b],
                "cur_meta": meta,
                "cur_base_sha": base_sha,
                "pid": pid,
                "bid": bid,
                "pf": pf,
                "ak": ak,
                "visited": {logical_sha},
                "base_bytes": None,
            }
        )

    if not active:
        return [b for b in out if b is not None]

    # Single table-existence check for the entire batch instead of N*H per-hop `to_regclass` queries
    ex_row = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS has_art, to_regclass(%s) IS NOT NULL AS has_trk",
        (f"{schema}.di_design_artifact", f"{schema}.di_area_power_tracking_record"),
    ).fetchone()
    has_art = bool(ex_row and ex_row["has_art"])
    has_trk = bool(ex_row and ex_row["has_trk"])

    unresolved = list(active)
    for _ in range(CAS_DELTA_MAX_HOPS):
        if not unresolved:
            break
        need_ids: list[UUID] = []
        need_shas: list[tuple[str, str, str, str, str | None]] = []
        still_waiting: list[tuple[dict[str, Any], UUID | None]] = []

        for st in unresolved:
            cur_bsha = st["cur_base_sha"]
            if cur_bsha in st["visited"]:
                raise DomainError("Cycle detected in DAFPDLT1 delta chain.", code="corrupt_cas_delta", status_code=500)
            st["visited"].add(cur_bsha)

            base_uid: UUID | None = None
            raw_bid = st["cur_meta"].get("delta_base_id")
            if raw_bid:
                try:
                    base_uid = UUID(str(raw_bid))
                except (ValueError, TypeError):
                    base_uid = None

            if base_uid is not None:
                pc = _cache_get(("id", str(base_uid), cur_bsha))
                if pc is not None:
                    st["base_bytes"] = pc
                    continue
            if st["pid"] and st["bid"] and st["pf"]:
                pc2 = _cache_get(("sha", st["pid"], st["bid"], st["pf"], cur_bsha))
                if pc2 is not None:
                    st["base_bytes"] = pc2
                    continue

            if base_uid is not None:
                need_ids.append(base_uid)
            if st["pid"] and st["bid"] and st["pf"]:
                need_shas.append((st["pid"], st["bid"], st["pf"], cur_bsha, st["ak"]))
            still_waiting.append((st, base_uid))

        if not still_waiting:
            break

        by_id, by_sha = _fetch_artifact_rows_batch_for_delta(
            conn,
            schema,
            has_art=has_art,
            has_trk=has_trk,
            artifact_ids=need_ids,
            sha_keys=need_shas,
        )

        next_unresolved: list[dict[str, Any]] = []
        for st, base_uid in still_waiting:
            fetched = by_id.get(base_uid) if base_uid is not None else None
            if fetched is None and st["pid"] and st["bid"] and st["pf"]:
                fetched = by_sha.get((st["pid"], st["bid"], st["pf"], st["cur_base_sha"].lower()))
            if fetched is None:
                raise DomainError(
                    f"Missing DAFPDLT1 base artifact ({st['cur_base_sha'][:12]}) during reconstruction.",
                    code="cas_delta_base_missing",
                    status_code=500,
                )
            _, f_bytes, f_meta = fetched
            if not is_cas_delta_bytes(f_bytes):
                st["base_bytes"] = f_bytes
            else:
                st["deltas_rev"].append(f_bytes)
                st["cur_meta"] = f_meta
                st["cur_base_sha"], _, _ = inspect_cas_delta_header(f_bytes)
                next_unresolved.append(st)
        unresolved = next_unresolved

    chains_to_decode: list[tuple[bytes, list[bytes]]] = []
    for st in active:
        if st["base_bytes"] is None:
            raise DomainError("DAFPDLT1 delta chain exceeded maximum depth.", code="corrupt_cas_delta", status_code=500)
        chains_to_decode.append((st["base_bytes"], list(reversed(st["deltas_rev"]))))

    decoded_list = reconstruct_cas_delta_chains_batch(chains_to_decode, workers=workers)
    for st, rec_bytes in zip(active, decoded_list):
        _cache_put(st["cache_key"], rec_bytes)
        out[st["idx"]] = rec_bytes

    return [b for b in out if b is not None]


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
            # Allow `archived` when resolving an explicit `delta_base_id` so re-uploading a version
            # never breaks an older version's reverse-delta index chain.
            row = conn.execute(
                sql.SQL("SELECT id, artifact_bytes, metadata FROM {} WHERE id=%s AND state IN ('active', 'archived')").format(tbl),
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
                    "WHERE id=%s AND record_type IN ('fp_cas_chunk_tmp', 'fp_temp_artifact') AND state IN ('active', 'archived')"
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
            dkey_str = f"cas:{project_id}:{block_id}:{pack_family}:{logical_sha.lower()}"
            trow = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND dedupe_key=%s AND state='active'"
                ).format(tr_tbl),
                (dkey_str,),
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

    # Walk chain backwards until hitting the L0 non-delta base (bounded <= CAS_DELTA_MAX_HOPS)
    deltas_rev: list[bytes] = [raw_bytes]
    cur_meta = meta
    cur_base_sha = base_sha
    cur_pf = pack_family or str(meta.get("pack_family") or "")
    visited_shas: set[str] = {logical_sha}
    base_bytes: bytes | None = None

    for _ in range(CAS_DELTA_MAX_HOPS):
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
    limit: int = 2000,
) -> list[dict[str, Any]]:
    """Fetch lightweight metadata + MinHash sketches of recent active CAS parts (ZERO TOAST read).

    Filters `delta_depth < max_depth` directly in SQL so leaf rows never starve shallow anchors.
    """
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
                    "AND COALESCE((metadata->>'delta_depth')::int, 0) < %s "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tbl),
                (project_id, block_id, artifact_kind, prefix + "%", int(max_depth), int(limit)),
            ).fetchall()
            for r in rows:
                m = r.get("metadata") or {}
                if not isinstance(m, dict):
                    continue
                if pack_family == "netlist_pack" and m.get("netlist_frame_type") == "digest":
                    pass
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
                    "AND COALESCE((payload->'metadata'->>'delta_depth')::int, 0) < %s "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tr_tbl),
                (project_id, block_id, prefix + "%", int(max_depth), int(limit)),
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
                    "AND COALESCE((payload->>'delta_depth')::int, 0) < %s "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tr_tbl),
                (project_id, block_id, pack_family, int(max_depth), int(limit)),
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

        for _ in range(CAS_DELTA_MAX_HOPS):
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
                            "AND COALESCE(version_id,'')='__cas__' AND view_name=%s AND state IN ('active', 'archived') LIMIT 1"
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

        for _ in range(CAS_DELTA_MAX_HOPS):
            if not frontier_keys:
                break
            dkeys = [f"cas:{pid}:{bid}:{pf}:{sh}" for pid, bid, pf, sh in frontier_keys]
            rows = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state IN ('active', 'archived') "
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

        # Also expand versioned `fp_temp_artifact` delta bases by UUID
        frontier_tids = set(referenced_ids)
        visited_tids = set(referenced_ids)
        for _ in range(CAS_DELTA_MAX_HOPS):
            if not frontier_tids:
                break
            trows = conn.execute(
                sql.SQL(
                    "SELECT id, payload FROM {} WHERE id = ANY(%s) "
                    "AND record_type='fp_temp_artifact' AND payload->'metadata'->>'delta_magic' = 'DAFPDLT1'"
                ).format(tr_tbl),
                (list(frontier_tids),),
            ).fetchall()
            next_tids: set[UUID] = set()
            for r in trows:
                p = r.get("payload") or {}
                m = p.get("metadata") or {}
                raw_bid = m.get("delta_base_id")
                if raw_bid:
                    try:
                        buid = UUID(str(raw_bid))
                        referenced_ids.add(buid)
                        if buid not in visited_tids:
                            visited_tids.add(buid)
                            next_tids.add(buid)
                    except (ValueError, TypeError):
                        pass
            frontier_tids = next_tids


# ── VWP-Offloaded Reverse-Delta Planner & Lightweight Bridge Commit Engine ───


def _normalize_stride(checkpoint_stride: int | None) -> int:
    try:
        s = int(checkpoint_stride or CAS_REVERSE_DELTA_DEFAULT_STRIDE)
    except (TypeError, ValueError):
        s = CAS_REVERSE_DELTA_DEFAULT_STRIDE
    return max(2, min(32, s))


def load_l0_reverse_targets(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    artifact_kind: str = "routing",
    use_temp_fallback: bool = False,
    preferred_shas: Sequence[str] | None = None,
    exclude_shas: set[str] | frozenset[str] | None = None,
    fallback_limit: int = 2048,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Load lightweight metadata of active L0 CAS chunks (`delta_magic <> 'DAFPDLT1'`) with ZERO TOAST reads.

    Returns `(prev_tip_l0_rows, frozen_checkpoint_l0_rows)`.
    """
    if pack_family not in CAS_DELTA_PACK_FAMILIES or not is_cas_delta_enabled():
        return [], []
    excl = exclude_shas or frozenset()
    pref_clean = [s.strip().lower() for s in (preferred_shas or ()) if isinstance(s, str) and len(s.strip()) == 64]
    pref_set = set(pref_clean)
    prefix = f"cas_chunk:{pack_family}:"
    by_sha: dict[str, dict[str, Any]] = {}

    def _ingest_entry(uid: Any, lsha: str, byte_len: int, meta: dict[str, Any]) -> None:
        if len(lsha) != 64 or lsha in excl or lsha in by_sha:
            return
        if is_cas_delta_metadata(meta):
            return
        if pack_family == "netlist_pack" and meta.get("netlist_frame_type") in ("digest", "tombstone"):
            return
        if pack_family == "net_route" and meta.get("artifact_type") in ("digest", "tombstone", "index"):
            return
        sk = meta.get("sketch")
        by_sha[lsha] = {
            "id": uid,
            "logical_sha256": lsha,
            "logical_byte_length": int(meta.get("logical_byte_length") or byte_len or 0),
            "rev_chain_len": max(0, int(meta.get("rev_chain_len") or 0)),
            "rev_checkpoint": bool(meta.get("rev_checkpoint", False)),
            "sketch": list(sk) if isinstance(sk, list) else [],
            "preferred": lsha in pref_set,
        }

    if not use_temp_fallback:
        art_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if art_exists and art_exists["ok"]:
            tbl = sql.Identifier(schema, "di_design_artifact")
            # 1) Exact preferred parts from previous active version (handles 4,000+ part packs with 100% coverage)
            if pref_clean:
                pref_views = [f"{prefix}{sh}" for sh in dict.fromkeys(pref_clean) if sh not in excl]
                if pref_views:
                    rows = conn.execute(
                        sql.SQL(
                            "SELECT id, view_name, byte_length, metadata FROM {} "
                            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                            "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                            "AND view_name = ANY(%s) AND state='active' "
                            "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                        ).format(tbl),
                        (project_id, block_id, artifact_kind, pref_views),
                    ).fetchall()
                    for r in rows:
                        m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
                        vn = str(r.get("view_name") or "")
                        lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                        _ingest_entry(r["id"], lsha, int(r.get("byte_length") or 0), m)

            # 2) Active frozen checkpoint L0 parts (for 8-ECO skip-flips)
            ckpt_rows = conn.execute(
                sql.SQL(
                    "SELECT id, view_name, byte_length, metadata FROM {} "
                    "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                    "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                    "AND view_name LIKE %s AND state='active' "
                    "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                    "AND COALESCE((metadata->>'rev_checkpoint')::boolean, false) = true "
                    "ORDER BY created_at DESC LIMIT %s"
                ).format(tbl),
                (project_id, block_id, artifact_kind, prefix + "%", int(fallback_limit)),
            ).fetchall()
            for r in ckpt_rows:
                m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
                vn = str(r.get("view_name") or "")
                lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                _ingest_entry(r["id"], lsha, int(r.get("byte_length") or 0), m)

            # 3) Fallback recent L0 parts when preferred manifest wasn't provided or was empty
            if not pref_clean:
                rows = conn.execute(
                    sql.SQL(
                        "SELECT id, view_name, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                        "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                        "AND view_name LIKE %s AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                        "ORDER BY created_at DESC LIMIT %s"
                    ).format(tbl),
                    (project_id, block_id, artifact_kind, prefix + "%", int(fallback_limit)),
                ).fetchall()
                for r in rows:
                    m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
                    vn = str(r.get("view_name") or "")
                    lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                    _ingest_entry(r["id"], lsha, int(r.get("byte_length") or 0), m)
    else:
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
                        "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' "
                        "ORDER BY created_at DESC LIMIT %s"
                    ).format(tr_tbl),
                    (project_id, block_id, prefix + "%", int(fallback_limit)),
                ).fetchall()
                for r in rows:
                    m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
                    vn = str(r.get("view_name") or "")
                    lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                    _ingest_entry(r["id"], lsha, int(r.get("byte_length") or 0), m)
            else:
                rows = conn.execute(
                    sql.SQL(
                        "SELECT id, payload FROM {} "
                        "WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                        "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                        "AND payload->>'pack_family'=%s "
                        "AND COALESCE(payload->>'delta_magic', '') <> 'DAFPDLT1' "
                        "ORDER BY created_at DESC LIMIT %s"
                    ).format(tr_tbl),
                    (project_id, block_id, pack_family, int(fallback_limit)),
                ).fetchall()
                for r in rows:
                    p = r.get("payload") if isinstance(r.get("payload"), dict) else {}
                    lsha = str(p.get("sha256") or "").lower()
                    _ingest_entry(r["id"], lsha, int(p.get("logical_byte_length") or p.get("byte_length") or 0), p)

    prev_pool: list[dict[str, Any]] = []
    ckpt_pool: list[dict[str, Any]] = []
    for item in by_sha.values():
        if item["rev_checkpoint"]:
            ckpt_pool.append(item)
        else:
            prev_pool.append(item)
    return prev_pool, ckpt_pool


def _build_sketch_inverted_index(pool: Sequence[dict[str, Any]]) -> list[dict[str, list[int]]]:
    """Map each positional `(slot_idx, token)` of 16-salt MinHash sketches to pool indices."""
    slots: list[dict[str, list[int]]] = [{} for _ in range(16)]
    for idx, c in enumerate(pool):
        if int(c.get("logical_byte_length") or 0) < CAS_DELTA_MIN_PART_BYTES:
            continue
        sk = c.get("sketch") or ()
        if len(sk) != 16:
            continue
        for k, tok in enumerate(sk):
            if tok:
                slots[k].setdefault(tok, []).append(idx)
    return slots


def _match_best_l0_target(
    new_sha: str,
    new_sketch: Sequence[str],
    new_size: int,
    pool: Sequence[dict[str, Any]],
    used_shas: set[str],
    sketch_inv: Sequence[Mapping[str, Sequence[int]]] | None = None,
) -> dict[str, Any] | None:
    """Greedy best-sketch 1-to-1 match for one new L0 part against an L0 target pool."""
    if not pool or new_size < CAS_DELTA_MIN_PART_BYTES:
        return None
    best_item: dict[str, Any] | None = None
    best_key: tuple[int, int, int] | None = None
    pool_size = len(pool)

    # Fast positional inverted-index path when pool > 16 and new_sketch has all 16 salts:
    # computes exact positional `sketch_overlap_score` in O(candidates) instead of O(pool_size * 16).
    if sketch_inv is not None and pool_size > 16 and len(new_sketch) == 16 and len(sketch_inv) == 16:
        cand_counts: dict[int, int] = {}
        for k, tok in enumerate(new_sketch):
            if not tok:
                continue
            for idx in sketch_inv[k].get(tok, ()):
                cand_counts[idx] = cand_counts.get(idx, 0) + 1
        for idx, ov in cand_counts.items():
            c = pool[idx]
            c_sha = c["logical_sha256"]
            if c_sha == new_sha or c_sha in used_shas:
                continue
            c_len = int(c.get("logical_byte_length") or 0)
            if c_len > new_size * 4 or new_size > c_len * 4:
                continue
            pref_bonus = 1 if c.get("preferred") else 0
            key = (ov, pref_bonus, -abs(c_len - new_size))
            if best_key is None or key > best_key:
                best_key = key
                best_item = c
        return best_item

    for c in pool:
        c_sha = c["logical_sha256"]
        if c_sha == new_sha or c_sha in used_shas:
            continue
        c_len = int(c.get("logical_byte_length") or 0)
        if c_len < CAS_DELTA_MIN_PART_BYTES:
            continue
        if c_len > new_size * 4 or new_size > c_len * 4:
            continue
        c_sk = c.get("sketch") or ()
        ov = sketch_overlap_score(new_sketch, c_sk) if (new_sketch and c_sk) else 0
        if ov == 0:
            # Allow 0-overlap fallback ONLY for small pools (e.g. single-part routing/timing/sdc or small pack)
            if pool_size > 16 or c_len > new_size * 3 or new_size > c_len * 3:
                continue
        pref_bonus = 1 if c.get("preferred") else 0
        key = (ov, pref_bonus, -abs(c_len - new_size))
        if best_key is None or key > best_key:
            best_key = key
            best_item = c
    return best_item


def plan_reverse_deltas(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    all_requested_shas: Sequence[str],
    missing_shas: Sequence[str],
    part_sketches: Mapping[str, Sequence[str]] | None = None,
    part_sizes: Mapping[str, int] | None = None,
    preferred_target_shas: Sequence[str] | None = None,
    artifact_kind: str = "routing",
    use_temp_fallback: bool = False,
    checkpoint_stride: int = CAS_REVERSE_DELTA_DEFAULT_STRIDE,
) -> dict[str, Any]:
    """Compute a lightweight, cycle-free Reverse-Delta + Skip-Checkpoint plan on `vwp_bridge` (ZERO TOAST read).

    Invariant: Every target in `flip_pairs` and `freeze_shas` is strictly an active L0 row NOT present in
    `all_requested_shas`, so the latest ECO remains 100% L0 (`depth = 0`) and cycles are impossible.
    """
    stride = _normalize_stride(checkpoint_stride)
    empty_plan: dict[str, Any] = {
        "stride": stride,
        "flip_pairs": [],
        "freeze_shas": [],
        "new_chain_lens": {},
    }
    if not missing_shas or pack_family not in CAS_DELTA_PACK_FAMILIES or not is_cas_delta_enabled():
        return empty_plan

    excl = {s.strip().lower() for s in all_requested_shas if isinstance(s, str) and len(s.strip()) == 64}
    prev_pool, ckpt_pool = load_l0_reverse_targets(
        conn,
        schema,
        project_id=project_id,
        block_id=block_id,
        pack_family=pack_family,
        artifact_kind=artifact_kind,
        use_temp_fallback=use_temp_fallback,
        preferred_shas=preferred_target_shas,
        exclude_shas=excl,
    )
    if not prev_pool and not ckpt_pool:
        return empty_plan

    sketches = part_sketches or {}
    sizes = part_sizes or {}
    used_prev: set[str] = set()
    used_ckpt: set[str] = set()
    prev_inv = _build_sketch_inverted_index(prev_pool) if len(prev_pool) > 16 else None
    ckpt_inv = _build_sketch_inverted_index(ckpt_pool) if len(ckpt_pool) > 16 else None
    flip_pairs: list[dict[str, Any]] = []
    freeze_shas: list[str] = []
    new_chain_lens: dict[str, int] = {}

    for raw_sha in missing_shas:
        new_sha = raw_sha.strip().lower()
        if len(new_sha) != 64:
            continue
        new_sk = sketches.get(new_sha) or ()
        new_sz = int(sizes.get(new_sha) or 0)
        if new_sz <= 0:
            new_sz = CAS_DELTA_MIN_PART_BYTES

        match = _match_best_l0_target(new_sha, new_sk, new_sz, prev_pool, used_prev, sketch_inv=prev_inv)
        if match is None:
            new_chain_lens[new_sha] = 0
            continue
        t_sha = match["logical_sha256"]
        used_prev.add(t_sha)
        cur_clen = int(match.get("rev_chain_len") or 0)

        if cur_clen >= stride - 1:
            # Bucket boundary (e.g. ECO 8, 16, 24, 32, 40): freeze target as checkpoint L0, start fresh bucket
            freeze_shas.append(t_sha)
            new_chain_lens[new_sha] = 0
            continue

        next_clen = cur_clen + 1
        new_chain_lens[new_sha] = next_clen
        flip_pairs.append(
            {
                "new_sha": new_sha,
                "target_sha": t_sha,
                "target_byte_length": int(match.get("logical_byte_length") or 0),
                "kind": "prev",
            }
        )
        # Bucket completion (e.g. ECO 15, 23, 31, 39): also skip-flip matching frozen checkpoint L0 -> new_sha
        if next_clen == stride - 1 and ckpt_pool:
            ck_match = _match_best_l0_target(new_sha, new_sk, new_sz, ckpt_pool, used_ckpt, sketch_inv=ckpt_inv)
            if ck_match is not None:
                ck_sha = ck_match["logical_sha256"]
                used_ckpt.add(ck_sha)
                flip_pairs.append(
                    {
                        "new_sha": new_sha,
                        "target_sha": ck_sha,
                        "target_byte_length": int(ck_match.get("logical_byte_length") or 0),
                        "kind": "checkpoint",
                    }
                )

    return {
        "stride": stride,
        "flip_pairs": flip_pairs,
        "freeze_shas": list(dict.fromkeys(freeze_shas)),
        "new_chain_lens": new_chain_lens,
    }


def plan_index_reverse_delta(
    *,
    prev_index: Mapping[str, Any] | None,
    ckpt_index: Mapping[str, Any] | None,
    new_index_sha: str | None = None,
    checkpoint_stride: int = CAS_REVERSE_DELTA_DEFAULT_STRIDE,
) -> dict[str, Any]:
    """Build a Reverse-Delta + Skip-Checkpoint plan for a version-scoped pack index artifact."""
    stride = _normalize_stride(checkpoint_stride)
    out: dict[str, Any] = {
        "stride": stride,
        "flip_targets": [],
        "freeze_index_ids": [],
        "next_chain_len": 0,
    }
    if not prev_index or not prev_index.get("id") or not prev_index.get("sha256"):
        return out
    prev_sha = str(prev_index["sha256"]).lower()
    if new_index_sha and prev_sha == new_index_sha.strip().lower():
        return out
    prev_id = str(prev_index["id"])
    cur_clen = max(0, int(prev_index.get("rev_chain_len") or 0))
    if cur_clen >= stride - 1:
        out["freeze_index_ids"] = [prev_id]
        out["next_chain_len"] = 0
        return out
    next_clen = cur_clen + 1
    out["next_chain_len"] = next_clen
    out["flip_targets"].append(
        {
            "artifact_id": prev_id,
            "sha256": prev_sha,
            "byte_length": int(prev_index.get("byte_length") or 0),
            "kind": "prev",
        }
    )
    if next_clen == stride - 1 and ckpt_index and ckpt_index.get("id") and ckpt_index.get("sha256"):
        ck_id = str(ckpt_index["id"])
        ck_sha = str(ckpt_index["sha256"]).lower()
        if ck_id != prev_id and (not new_index_sha or ck_sha != new_index_sha.strip().lower()):
            out["flip_targets"].append(
                {
                    "artifact_id": ck_id,
                    "sha256": ck_sha,
                    "byte_length": int(ckpt_index.get("byte_length") or 0),
                    "kind": "checkpoint",
                }
            )
    return out


def apply_reverse_deltas_batch(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    pack_family: str,
    delta_entries: Sequence[tuple[str, bytes]],
    freeze_shas: Sequence[str] = (),
    index_delta_entries: Sequence[tuple[UUID, UUID, bytes]] = (),
    freeze_index_ids: Sequence[UUID] = (),
    artifact_kind: str = "routing",
    use_temp_fallback: bool = False,
    actor: str = "vwp_server",
) -> dict[str, Any]:
    """Atomically apply VWP-computed `DAFPDLT1` reverse deltas onto active L0 targets (ZERO bridge CPU).

    Enforces strict L0 -> L0 cycle-freeness in SQL:
    - `base` MUST exist in the same `(project_id, block_id, pack_family)` scope as active L0 (`delta_magic <> 'DAFPDLT1'`).
    - `target` MUST exist in the same scope as active L0 (`delta_magic <> 'DAFPDLT1'`) with matching `orig_len` and `orig_sha`.
    - `target_sha != base_sha`.
    """
    flipped_parts = 0
    skipped_parts = 0
    saved_bytes = 0
    frozen_parts = 0
    flipped_indices = 0
    frozen_indices = 0

    if not is_cas_delta_enabled():
        return {
            "flipped_parts": 0,
            "skipped_parts": len(delta_entries),
            "saved_bytes": 0,
            "frozen_parts": 0,
            "flipped_indices": 0,
            "frozen_indices": 0,
        }

    prefix = f"cas_chunk:{pack_family}:"

    # Pre-validate all DAFPDLT1 headers (~1us each, zero decompression)
    validated_parts: list[tuple[str, str, int, bytes]] = []
    for raw_tsha, dbytes in delta_entries:
        tsha = raw_tsha.strip().lower()
        if len(tsha) != 64 or not is_cas_delta_bytes(dbytes):
            skipped_parts += 1
            continue
        base_sha, orig_len, orig_sha = inspect_cas_delta_header(dbytes)
        if orig_sha != tsha or base_sha == tsha or len(dbytes) >= orig_len or orig_len <= 0:
            skipped_parts += 1
            continue
        validated_parts.append((tsha, base_sha, orig_len, dbytes))

    if not use_temp_fallback:
        art_exists = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        if art_exists and art_exists["ok"]:
            tbl = sql.Identifier(schema, "di_design_artifact")

            if validated_parts:
                # Batch-verify all referenced L0 bases exist in scope
                base_shas = list(dict.fromkeys(b for _, b, _, _ in validated_parts))
                base_views = [f"{prefix}{sh}" for sh in base_shas]
                brows = conn.execute(
                    sql.SQL(
                        "SELECT id, view_name, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                        "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                        "AND view_name = ANY(%s) AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                    ).format(tbl),
                    (project_id, block_id, artifact_kind, base_views),
                ).fetchall()
                base_id_by_sha: dict[str, UUID] = {}
                for br in brows:
                    bm = br.get("metadata") if isinstance(br.get("metadata"), dict) else {}
                    vn = str(br.get("view_name") or "")
                    bsh = str(bm.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                    if len(bsh) == 64:
                        base_id_by_sha[bsh] = br["id"]

                flipped_shas: set[str] = set()
                used_bases: set[str] = set()
                for tsha, bsha, orig_len, dbytes in validated_parts:
                    if bsha in flipped_shas or tsha in used_bases:
                        skipped_parts += 1
                        continue
                    base_uid = base_id_by_sha.get(bsha)
                    if base_uid is None:
                        skipped_parts += 1
                        continue
                    phys_dig = _sha256(dbytes).digest()
                    patch_meta = dumps(
                        {
                            "sha256": tsha,
                            "logical_byte_length": orig_len,
                            "delta_magic": "DAFPDLT1",
                            "delta_base_id": str(base_uid),
                            "delta_base_sha256": bsha,
                            "delta_depth": 1,
                            "delta_direction": "reverse",
                            "rev_checkpoint": False,
                            "rev_chain_len": 0,
                        }
                    )
                    res = conn.execute(
                        sql.SQL(
                            "UPDATE {} SET artifact_bytes=%s, sha256=%s, byte_length=%s, "
                            "metadata = COALESCE(metadata, '{{}}'::jsonb) || %s::jsonb, "
                            "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                            "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                            "AND view_name=%s AND state='active' "
                            "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                            "AND byte_length=%s "
                            "AND EXISTS (SELECT 1 FROM {} b WHERE b.id=%s AND b.state='active' "
                            "AND COALESCE(b.metadata->>'delta_magic', '') <> 'DAFPDLT1') "
                            "RETURNING id"
                        ).format(tbl, tbl),
                        (
                            dbytes,
                            phys_dig,
                            len(dbytes),
                            patch_meta,
                            project_id,
                            block_id,
                            artifact_kind,
                            f"{prefix}{tsha}",
                            orig_len,
                            base_uid,
                        ),
                    ).fetchone()
                    if res is not None:
                        flipped_shas.add(tsha)
                        used_bases.add(bsha)
                        flipped_parts += 1
                        saved_bytes += max(0, orig_len - len(dbytes))
                    else:
                        skipped_parts += 1

            clean_freezes = list(dict.fromkeys(s.strip().lower() for s in freeze_shas if isinstance(s, str) and len(s.strip()) == 64))
            if clean_freezes:
                fviews = [f"{prefix}{sh}" for sh in clean_freezes]
                freeze_meta_json = dumps({"rev_checkpoint": True, "rev_chain_len": 0})
                frows = conn.execute(
                    sql.SQL(
                        "UPDATE {} SET metadata = COALESCE(metadata, '{{}}'::jsonb) || %s::jsonb, "
                        "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')='__cas__' "
                        "AND COALESCE(design_stage,'')='__cas__' AND artifact_kind=%s "
                        "AND view_name = ANY(%s) AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                        "RETURNING id"
                    ).format(tbl),
                    (freeze_meta_json, project_id, block_id, artifact_kind, fviews),
                ).fetchall()
                frozen_parts += len(frows)

            # Pack index reverse-deltas (version-scoped rows identified by UUID)
            for target_uid, base_uid, dbytes in index_delta_entries:
                if target_uid == base_uid or not is_cas_delta_bytes(dbytes):
                    continue
                base_sha, orig_len, orig_sha = inspect_cas_delta_header(dbytes)
                if len(dbytes) >= orig_len or orig_len <= 0:
                    continue
                # Verify base_uid is active L0 in the exact same (project_id, block_id) scope with matching SHA
                brow = conn.execute(
                    sql.SQL(
                        "SELECT id, encode(sha256, 'hex') AS sha_hex, metadata FROM {} "
                        "WHERE id=%s AND project_id=%s AND block_id=%s AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                    ).format(tbl),
                    (base_uid, project_id, block_id),
                ).fetchone()
                if brow is None:
                    continue
                bm = brow.get("metadata") if isinstance(brow.get("metadata"), dict) else {}
                b_logical = str(bm.get("sha256") or brow.get("sha_hex") or "").lower()
                if b_logical != base_sha:
                    continue
                phys_dig = _sha256(dbytes).digest()
                patch_meta = dumps(
                    {
                        "sha256": orig_sha,
                        "logical_byte_length": orig_len,
                        "pack_family": pack_family,
                        "delta_magic": "DAFPDLT1",
                        "delta_base_id": str(base_uid),
                        "delta_base_sha256": base_sha,
                        "delta_depth": 1,
                        "delta_direction": "reverse",
                        "rev_checkpoint": False,
                        "rev_chain_len": 0,
                    }
                )
                ires = conn.execute(
                    sql.SQL(
                        "UPDATE {} SET artifact_bytes=%s, sha256=%s, byte_length=%s, "
                        "metadata = COALESCE(metadata, '{{}}'::jsonb) || %s::jsonb, "
                        "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                        "WHERE id=%s AND project_id=%s AND block_id=%s AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                        "AND byte_length=%s AND encode(sha256, 'hex')=%s "
                        "RETURNING id"
                    ).format(tbl),
                    (dbytes, phys_dig, len(dbytes), patch_meta, target_uid, project_id, block_id, orig_len, orig_sha),
                ).fetchone()
                if ires is not None:
                    flipped_indices += 1
                    saved_bytes += max(0, orig_len - len(dbytes))

            if freeze_index_ids:
                freeze_meta_json = dumps({"rev_checkpoint": True, "rev_chain_len": 0})
                fi_rows = conn.execute(
                    sql.SQL(
                        "UPDATE {} SET metadata = COALESCE(metadata, '{{}}'::jsonb) || %s::jsonb, "
                        "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                        "WHERE id = ANY(%s) AND project_id=%s AND block_id=%s AND state='active' "
                        "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1' "
                        "RETURNING id"
                    ).format(tbl),
                    (freeze_meta_json, list(dict.fromkeys(freeze_index_ids)), project_id, block_id),
                ).fetchall()
                frozen_indices += len(fi_rows)
    else:
        # Temp fallback path
        tr_exists = conn.execute(
            "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
        ).fetchone()
        if tr_exists and tr_exists["ok"]:
            tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
            if artifact_kind == "other":
                if validated_parts:
                    base_shas = list(dict.fromkeys(b for _, b, _, _ in validated_parts))
                    bviews = [f"{prefix}{sh}" for sh in base_shas]
                    brows = conn.execute(
                        sql.SQL(
                            "SELECT id, payload->>'view_name' AS view_name, payload->'metadata' AS metadata FROM {} "
                            "WHERE record_type='fp_temp_artifact' AND state='active' "
                            "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                            "AND payload->>'version_id'='__cas__' AND payload->>'view_name' = ANY(%s) "
                            "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1'"
                        ).format(tr_tbl),
                        (project_id, block_id, bviews),
                    ).fetchall()
                    base_id_by_sha = {}
                    for br in brows:
                        vn = str(br.get("view_name") or "")
                        if vn.startswith(prefix):
                            base_id_by_sha[vn[len(prefix) :].lower()] = br["id"]
                    fb_flipped_shas: set[str] = set()
                    fb_used_bases: set[str] = set()
                    for tsha, bsha, orig_len, dbytes in validated_parts:
                        if bsha in fb_flipped_shas or tsha in fb_used_bases:
                            skipped_parts += 1
                            continue
                        base_uid = base_id_by_sha.get(bsha)
                        if base_uid is None:
                            skipped_parts += 1
                            continue
                        trow = conn.execute(
                            sql.SQL(
                                "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                                "AND payload->>'version_id'='__cas__' AND payload->>'view_name'=%s "
                                "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                            ).format(tr_tbl),
                            (project_id, block_id, f"{prefix}{tsha}"),
                        ).fetchone()
                        if not trow:
                            skipped_parts += 1
                            continue
                        p = dict(trow.get("payload") or {})
                        if int(p.get("byte_length") or 0) != orig_len:
                            skipped_parts += 1
                            continue
                        m = dict(p.get("metadata") or {})
                        m.update(
                            {
                                "sha256": tsha,
                                "logical_byte_length": orig_len,
                                "delta_magic": "DAFPDLT1",
                                "delta_base_id": str(base_uid),
                                "delta_base_sha256": bsha,
                                "delta_depth": 1,
                                "delta_direction": "reverse",
                                "rev_checkpoint": False,
                                "rev_chain_len": 0,
                            }
                        )
                        p["metadata"] = m
                        p["artifact_bytes_b64"] = base64.b64encode(dbytes).decode("ascii")
                        p["byte_length"] = len(dbytes)
                        p["sha256"] = _sha256(dbytes).hexdigest()
                        pjson = dumps(p)
                        conn.execute(
                            sql.SQL(
                                "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                            ).format(tr_tbl),
                            (pjson, json_digest(pjson), actor, trow["id"]),
                        )
                        fb_flipped_shas.add(tsha)
                        fb_used_bases.add(bsha)
                        flipped_parts += 1
                        saved_bytes += max(0, orig_len - len(dbytes))

                clean_freezes = list(
                    dict.fromkeys(s.strip().lower() for s in freeze_shas if isinstance(s, str) and len(s.strip()) == 64)
                )
                for fsh in clean_freezes:
                    frow = conn.execute(
                        sql.SQL(
                            "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                            "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                            "AND payload->>'version_id'='__cas__' AND payload->>'view_name'=%s "
                            "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                        ).format(tr_tbl),
                        (project_id, block_id, f"{prefix}{fsh}"),
                    ).fetchone()
                    if frow:
                        p = dict(frow.get("payload") or {})
                        m = dict(p.get("metadata") or {})
                        m["rev_checkpoint"] = True
                        m["rev_chain_len"] = 0
                        p["metadata"] = m
                        pjson = dumps(p)
                        conn.execute(
                            sql.SQL(
                                "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                            ).format(tr_tbl),
                            (pjson, json_digest(pjson), actor, frow["id"]),
                        )
                        frozen_parts += 1
            else:
                if validated_parts:
                    base_shas = list(dict.fromkeys(b for _, b, _, _ in validated_parts))
                    bdkeys = [f"cas:{project_id}:{block_id}:{pack_family}:{sh}" for sh in base_shas]
                    brows = conn.execute(
                        sql.SQL(
                            "SELECT id, payload->>'sha256' AS sh FROM {} "
                            "WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                            "AND dedupe_key = ANY(%s) AND COALESCE(payload->>'delta_magic', '') <> 'DAFPDLT1'"
                        ).format(tr_tbl),
                        (bdkeys,),
                    ).fetchall()
                    base_id_by_sha = {str(br["sh"]).lower(): br["id"] for br in brows if br.get("sh")}
                    fb_flipped_shas: set[str] = set()
                    fb_used_bases: set[str] = set()
                    for tsha, bsha, orig_len, dbytes in validated_parts:
                        if bsha in fb_flipped_shas or tsha in fb_used_bases:
                            skipped_parts += 1
                            continue
                        base_uid = base_id_by_sha.get(bsha)
                        if base_uid is None:
                            skipped_parts += 1
                            continue
                        tdkey = f"cas:{project_id}:{block_id}:{pack_family}:{tsha}"
                        trow = conn.execute(
                            sql.SQL(
                                "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                                "AND dedupe_key=%s AND COALESCE(payload->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                            ).format(tr_tbl),
                            (tdkey,),
                        ).fetchone()
                        if not trow:
                            skipped_parts += 1
                            continue
                        p = dict(trow.get("payload") or {})
                        if int(p.get("byte_length") or 0) != orig_len:
                            skipped_parts += 1
                            continue
                        p.update(
                            {
                                "chunk_b64": base64.b64encode(dbytes).decode("ascii"),
                                "byte_length": len(dbytes),
                                "logical_byte_length": orig_len,
                                "delta_magic": "DAFPDLT1",
                                "delta_base_id": str(base_uid),
                                "delta_base_sha256": bsha,
                                "delta_depth": 1,
                                "delta_direction": "reverse",
                                "rev_checkpoint": False,
                                "rev_chain_len": 0,
                            }
                        )
                        pjson = dumps(p)
                        conn.execute(
                            sql.SQL(
                                "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                            ).format(tr_tbl),
                            (pjson, json_digest(pjson), actor, trow["id"]),
                        )
                        fb_flipped_shas.add(tsha)
                        fb_used_bases.add(bsha)
                        flipped_parts += 1
                        saved_bytes += max(0, orig_len - len(dbytes))

                clean_freezes = list(dict.fromkeys(s.strip().lower() for s in freeze_shas if isinstance(s, str) and len(s.strip()) == 64))
                for fsh in clean_freezes:
                    fdkey = f"cas:{project_id}:{block_id}:{pack_family}:{fsh}"
                    frow = conn.execute(
                        sql.SQL(
                            "SELECT id, payload FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                            "AND dedupe_key=%s AND COALESCE(payload->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                        ).format(tr_tbl),
                        (fdkey,),
                    ).fetchone()
                    if frow:
                        p = dict(frow.get("payload") or {})
                        p["rev_checkpoint"] = True
                        p["rev_chain_len"] = 0
                        pjson = dumps(p)
                        conn.execute(
                            sql.SQL(
                                "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                            ).format(tr_tbl),
                            (pjson, json_digest(pjson), actor, frow["id"]),
                        )
                        frozen_parts += 1

            # Pack index reverse-deltas & checkpoint freezes in temp-fallback table
            for target_uid, base_uid, dbytes in index_delta_entries:
                if target_uid == base_uid or not is_cas_delta_bytes(dbytes):
                    continue
                base_sha, orig_len, orig_sha = inspect_cas_delta_header(dbytes)
                if len(dbytes) >= orig_len or orig_len <= 0:
                    continue
                brow = conn.execute(
                    sql.SQL(
                        "SELECT id, payload FROM {} WHERE id=%s AND record_type='fp_temp_artifact' AND state='active' "
                        "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                        "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                    ).format(tr_tbl),
                    (base_uid, project_id, block_id),
                ).fetchone()
                if brow is None:
                    continue
                bp = dict(brow.get("payload") or {})
                bm = bp.get("metadata") if isinstance(bp.get("metadata"), dict) else {}
                b_logical = str(bm.get("sha256") or bp.get("sha256") or "").lower()
                if b_logical != base_sha:
                    continue
                trow = conn.execute(
                    sql.SQL(
                        "SELECT id, payload FROM {} WHERE id=%s AND record_type='fp_temp_artifact' AND state='active' "
                        "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                        "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                    ).format(tr_tbl),
                    (target_uid, project_id, block_id),
                ).fetchone()
                if trow is None:
                    continue
                tp = dict(trow.get("payload") or {})
                if int(tp.get("byte_length") or 0) != orig_len or str(tp.get("sha256") or "").lower() != orig_sha:
                    continue
                tm = dict(tp.get("metadata") or {})
                tm.update(
                    {
                        "sha256": orig_sha,
                        "logical_byte_length": orig_len,
                        "pack_family": pack_family,
                        "delta_magic": "DAFPDLT1",
                        "delta_base_id": str(base_uid),
                        "delta_base_sha256": base_sha,
                        "delta_depth": 1,
                        "delta_direction": "reverse",
                        "rev_checkpoint": False,
                        "rev_chain_len": 0,
                    }
                )
                tp["metadata"] = tm
                tp["artifact_bytes_b64"] = base64.b64encode(dbytes).decode("ascii")
                tp["byte_length"] = len(dbytes)
                tp["sha256"] = _sha256(dbytes).hexdigest()
                pjson = dumps(tp)
                conn.execute(
                    sql.SQL(
                        "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                    ).format(tr_tbl),
                    (pjson, json_digest(pjson), actor, trow["id"]),
                )
                flipped_indices += 1
                saved_bytes += max(0, orig_len - len(dbytes))

            for f_uid in list(dict.fromkeys(freeze_index_ids)):
                frow = conn.execute(
                    sql.SQL(
                        "SELECT id, payload FROM {} WHERE id=%s AND record_type='fp_temp_artifact' AND state='active' "
                        "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                        "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                    ).format(tr_tbl),
                    (f_uid, project_id, block_id),
                ).fetchone()
                if frow is not None:
                    fp = dict(frow.get("payload") or {})
                    fm = dict(fp.get("metadata") or {})
                    fm["rev_checkpoint"] = True
                    fm["rev_chain_len"] = 0
                    fp["metadata"] = fm
                    pjson = dumps(fp)
                    conn.execute(
                        sql.SQL(
                            "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                        ).format(tr_tbl),
                        (pjson, json_digest(pjson), actor, frow["id"]),
                    )
                    frozen_indices += 1

    return {
        "flipped_parts": flipped_parts,
        "skipped_parts": skipped_parts,
        "saved_bytes": saved_bytes,
        "frozen_parts": frozen_parts,
        "flipped_indices": flipped_indices,
        "frozen_indices": frozen_indices,
    }
