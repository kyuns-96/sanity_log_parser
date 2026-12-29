"""DB-backed `DAFPDLT1` forward-delta compressor, VWP Reverse-Delta planner, & atomic Bridge commit engine."""
from __future__ import annotations

import base64
from hashlib import sha256 as _sha256
from typing import Any, Mapping, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.jsonutil import digest as json_digest, dumps
from ._rust_accel import get_rust_accel
from .cas_delta_codec import (
    CAS_DELTA_LEAF_REANCHOR_RATIO,
    CAS_DELTA_MAX_DEPTH,
    CAS_DELTA_MAX_RATIO,
    CAS_DELTA_MIN_PART_BYTES,
    CAS_DELTA_PACK_FAMILIES,
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    _build_sketch_inverted_index,
    _match_best_l0_target,
    compute_cas_part_sketch,
    encode_cas_delta,
    inspect_cas_delta_header,
    is_cas_delta_bytes,
    is_cas_delta_enabled,
    is_cas_delta_metadata,
    sketch_overlap_score,
)
from .cas_delta_reader import (
    _fetch_artifact_row_for_delta,
    resolve_cas_artifact_bytes,
)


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
    """Fetch lightweight metadata + MinHash sketches of recent active CAS parts (ZERO TOAST read)."""
    if pack_family not in CAS_DELTA_PACK_FAMILIES or not is_cas_delta_enabled():
        return []
    out: list[dict[str, Any]] = []
    seen_shas: set[str] = set()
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
                if pack_family == "netlist_pack" and m.get("netlist_frame_type") in ("part", "tombstone"):
                    continue
                depth = int(m.get("delta_depth") or 0)
                if depth < 0 or depth >= max_depth:
                    continue
                vn = str(r.get("view_name") or "")
                lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                if len(lsha) != 64 or lsha in seen_shas:
                    continue
                seen_shas.add(lsha)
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

    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
    ).fetchone()
    if tr_exists and tr_exists["ok"]:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, payload->>'sha256' AS logical_sha, "
                "COALESCE((payload->>'logical_byte_length')::bigint, (payload->>'byte_length')::bigint, 0) AS byte_length, "
                "COALESCE((payload->>'delta_depth')::int, 0) AS delta_depth, "
                "payload->'sketch' AS sketch, payload->>'netlist_frame_type' AS nl_ft "
                "FROM {} WHERE record_type='fp_cas_chunk_tmp' AND state='active' "
                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                "AND payload->>'pack_family'=%s "
                "AND COALESCE((payload->>'delta_depth')::int, 0) < %s "
                "ORDER BY created_at DESC LIMIT %s"
            ).format(tr_tbl),
            (project_id, block_id, pack_family, int(max_depth), int(limit)),
        ).fetchall()
        for r in rows:
            if pack_family == "netlist_pack" and r.get("nl_ft") in ("part", "tombstone"):
                continue
            depth = int(r.get("delta_depth") or 0)
            if depth < 0 or depth >= max_depth:
                continue
            lsha = str(r.get("logical_sha") or "").lower()
            if len(lsha) != 64 or lsha in seen_shas:
                continue
            seen_shas.add(lsha)
            sk = r.get("sketch")
            out.append(
                {
                    "id": r["id"],
                    "logical_sha256": lsha,
                    "logical_byte_length": int(r.get("byte_length") or 0),
                    "delta_depth": depth,
                    "sketch": list(sk) if isinstance(sk, list) else [],
                }
            )
        if artifact_kind == "other" and len(out) < limit:
            rows2 = conn.execute(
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
                (project_id, block_id, prefix + "%", int(max_depth), int(limit - len(out))),
            ).fetchall()
            for r in rows2:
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
                if len(lsha) != 64 or lsha in seen_shas:
                    continue
                seen_shas.add(lsha)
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
    """Attempt bounded-depth `DAFPDLT1` delta compression against the best active CAS candidate."""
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
    """Load lightweight metadata of active L0 CAS chunks (`delta_magic <> 'DAFPDLT1'`) with ZERO TOAST reads."""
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
        if pack_family == "netlist_pack" and meta.get("artifact_type") == "index":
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
            if artifact_kind == "other":
                rows2 = conn.execute(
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
                for r in rows2:
                    m = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
                    vn = str(r.get("view_name") or "")
                    lsha = str(m.get("sha256") or (vn[len(prefix) :] if vn.startswith(prefix) else "")).lower()
                    _ingest_entry(r["id"], lsha, int(r.get("byte_length") or 0), m)

    prev_pool: list[dict[str, Any]] = []
    ckpt_pool: list[dict[str, Any]] = []
    for item in by_sha.values():
        if item["rev_checkpoint"]:
            ckpt_pool.append(item)
        else:
            prev_pool.append(item)
    return prev_pool, ckpt_pool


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
    """Compute a lightweight, cycle-free Reverse-Delta + Skip-Checkpoint plan on `vwp_bridge` (ZERO TOAST read)."""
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
    """Atomically apply VWP-computed `DAFPDLT1` reverse deltas onto active L0 targets (ZERO bridge CPU)."""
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

            for target_uid, base_uid, dbytes in index_delta_entries:
                if target_uid == base_uid or not is_cas_delta_bytes(dbytes):
                    continue
                base_sha, orig_len, orig_sha = inspect_cas_delta_header(dbytes)
                if len(dbytes) >= orig_len or orig_len <= 0:
                    continue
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
        tr_exists = conn.execute(
            "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_area_power_tracking_record",)
        ).fetchone()
        if tr_exists and tr_exists["ok"]:
            tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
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
                if artifact_kind == "other" and len(base_id_by_sha) < len(base_shas):
                    bviews = [f"{prefix}{sh}" for sh in base_shas if sh not in base_id_by_sha]
                    brows2 = conn.execute(
                        sql.SQL(
                            "SELECT id, payload->>'view_name' AS view_name FROM {} "
                            "WHERE record_type='fp_temp_artifact' AND state='active' "
                            "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                            "AND payload->>'version_id'='__cas__' AND payload->>'view_name' = ANY(%s) "
                            "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1'"
                        ).format(tr_tbl),
                        (project_id, block_id, bviews),
                    ).fetchall()
                    for br in brows2:
                        vn = str(br.get("view_name") or "")
                        if vn.startswith(prefix):
                            base_id_by_sha.setdefault(vn[len(prefix) :].lower(), br["id"])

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
                    if trow is not None:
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
                        continue

                    if artifact_kind == "other":
                        trow2 = conn.execute(
                            sql.SQL(
                                "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                                "AND payload->>'version_id'='__cas__' AND payload->>'view_name'=%s "
                                "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                            ).format(tr_tbl),
                            (project_id, block_id, f"{prefix}{tsha}"),
                        ).fetchone()
                        if trow2 is not None:
                            p2 = dict(trow2.get("payload") or {})
                            if int(p2.get("byte_length") or 0) != orig_len:
                                skipped_parts += 1
                                continue
                            m2 = dict(p2.get("metadata") or {})
                            m2.update(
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
                            p2["metadata"] = m2
                            p2["artifact_bytes_b64"] = base64.b64encode(dbytes).decode("ascii")
                            p2["byte_length"] = len(dbytes)
                            p2["sha256"] = _sha256(dbytes).hexdigest()
                            pjson2 = dumps(p2)
                            conn.execute(
                                sql.SQL(
                                    "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                                ).format(tr_tbl),
                                (pjson2, json_digest(pjson2), actor, trow2["id"]),
                            )
                            fb_flipped_shas.add(tsha)
                            fb_used_bases.add(bsha)
                            flipped_parts += 1
                            saved_bytes += max(0, orig_len - len(dbytes))
                            continue

                    skipped_parts += 1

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
                if frow is not None:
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
                elif artifact_kind == "other":
                    frow2 = conn.execute(
                        sql.SQL(
                            "SELECT id, payload FROM {} WHERE record_type='fp_temp_artifact' AND state='active' "
                            "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                            "AND payload->>'version_id'='__cas__' AND payload->>'view_name'=%s "
                            "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1' LIMIT 1"
                        ).format(tr_tbl),
                        (project_id, block_id, f"{prefix}{fsh}"),
                    ).fetchone()
                    if frow2 is not None:
                        p2 = dict(frow2.get("payload") or {})
                        m2 = dict(p2.get("metadata") or {})
                        m2["rev_checkpoint"] = True
                        m2["rev_chain_len"] = 0
                        p2["metadata"] = m2
                        pjson2 = dumps(p2)
                        conn.execute(
                            sql.SQL(
                                "UPDATE {} SET payload=%s::jsonb, payload_sha256=%s, updated_by=%s, updated_at=CURRENT_TIMESTAMP WHERE id=%s"
                            ).format(tr_tbl),
                            (pjson2, json_digest(pjson2), actor, frow2["id"]),
                        )
                        frozen_parts += 1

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
