"""DB-backed `DAFPDLT1` delta chain reader, bounded OA LRU cache, & transitive GC expansion."""
from __future__ import annotations

import base64
from collections import OrderedDict
import os
import threading
from typing import Any, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.errors import DomainError
from .cas_delta_codec import (
    CAS_DELTA_MAX_HOPS,
    CAS_DELTA_PACK_FAMILIES,
    inspect_cas_delta_header,
    is_cas_delta_bytes,
    reconstruct_cas_delta_chains_batch,
)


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


def _check_delta_tables(conn: Any, schema: str) -> tuple[bool, bool]:
    ex_row = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS has_art, to_regclass(%s) IS NOT NULL AS has_trk",
        (f"{schema}.di_design_artifact", f"{schema}.di_area_power_tracking_record"),
    ).fetchone()
    return bool(ex_row and ex_row["has_art"]), bool(ex_row and ex_row["has_trk"])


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
    """Delegate single-row CAS base/delta lookup to `_fetch_artifact_rows_batch_for_delta`."""
    has_art, has_trk = _check_delta_tables(conn, schema)
    if artifact_id is not None:
        by_id, _ = _fetch_artifact_rows_batch_for_delta(
            conn, schema, has_art=has_art, has_trk=has_trk, artifact_ids=[artifact_id]
        )
        if artifact_id in by_id:
            return by_id[artifact_id]
    if project_id and block_id and pack_family and logical_sha:
        lsh = logical_sha.lower()
        _, by_sha = _fetch_artifact_rows_batch_for_delta(
            conn,
            schema,
            has_art=has_art,
            has_trk=has_trk,
            sha_keys=[(project_id, block_id, pack_family, lsh, artifact_kind)],
        )
        return by_sha.get((project_id, block_id, pack_family, lsh))
    return None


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

    has_art, has_trk = _check_delta_tables(conn, schema)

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
            elif st["pid"] and st["bid"] and st["pf"]:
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

        # Fallback SHA lookup only for items whose explicit base_uid missed
        fallback_shas = [
            (st["pid"], st["bid"], st["pf"], st["cur_base_sha"], st["ak"])
            for st, base_uid in still_waiting
            if base_uid is not None and base_uid not in by_id and st["pid"] and st["bid"] and st["pf"]
        ]
        if fallback_shas:
            _, extra_by_sha = _fetch_artifact_rows_batch_for_delta(
                conn,
                schema,
                has_art=has_art,
                has_trk=has_trk,
                sha_keys=fallback_shas,
            )
            by_sha.update(extra_by_sha)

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
    return resolve_cas_artifacts_batch(
        conn,
        schema,
        [
            {
                "raw_bytes": raw_bytes,
                "metadata": metadata,
                "artifact_id": artifact_id,
                "project_id": project_id,
                "block_id": block_id,
                "pack_family": pack_family,
                "artifact_kind": artifact_kind,
            }
        ],
    )[0]


# ── Transitive Mark-and-Sweep GC Ancestor Expansion ──────────────────────────

def expand_transitive_delta_references(
    conn: Any,
    schema: str,
    *,
    referenced_ids: set[UUID],
    referenced_cas_keys: set[tuple[str, str, str, str]],
) -> None:
    """Transitively protect every `DAFPDLT1` base artifact UUID and `(project, block, family, sha256)` key."""
    has_art, has_trk = _check_delta_tables(conn, schema)
    if has_art:
        tbl = sql.Identifier(schema, "di_design_artifact")
        frontier_ids = set(referenced_ids)
        visited_ids = set(referenced_ids)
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

    if has_trk:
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
