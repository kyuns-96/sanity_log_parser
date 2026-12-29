"""Server-side Rust-accelerated streaming search over `DAFPNAME` v1 cell-name blocks (Layer 2)."""
from __future__ import annotations

from collections import OrderedDict
import threading
import time
from typing import Any
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.floorplan import (
    CELL_NAME_KIND_BY_CODE,
    CELL_NAME_KIND_TO_MASK,
    CELL_NAME_PACK_HEADER_SIZE,
    decode_cell_name_index_artifact,
    dequantize_coord_u16,
    quantize_coord_u16,
    search_cell_name_blocks,
    select_cell_name_blocks_for_query,
)
from common.floorplan.cas_delta import (
    is_cas_delta_bytes,
    is_cas_delta_metadata,
    resolve_cas_artifacts_batch,
)
from common.floorplan.temp_artifact_fallback import temp_get_artifact
from oa.common_artifacts import fetch_artifact_resolved_bytes
from ._service_common import _authorize_fp_version
from .artifact_service import _coalesce_plain_slices
from .schemas import SearchVersionCellsInput

_CELL_NAME_INDEX_CACHE_MAX = 16
_cell_name_index_cache: OrderedDict[tuple[str, str], Any] = OrderedDict()
_cell_name_index_cache_lock = threading.Lock()
_CELL_SEARCH_BATCH_BLOCKS = 64
_CELL_SEARCH_INLINE_PART_MAX_BYTES = 262_144
_CELL_SEARCH_DEADLINE_S = 12.0


def _load_cell_name_index_cached(
    conn: Any,
    schema: str,
    index_aid: UUID,
    *,
    table_exists: bool,
) -> Any:
    key = (schema, str(index_aid))
    with _cell_name_index_cache_lock:
        hit = _cell_name_index_cache.get(key)
        if hit is not None:
            _cell_name_index_cache.move_to_end(key)
            return hit

    raw_bytes, _ = fetch_artifact_resolved_bytes(
        conn,
        schema,
        index_aid,
        table_exists=table_exists,
        artifact_kind="routing",
    )
    if raw_bytes is None:
        raise DomainError("Cell name index artifact not found.", code="not_found", status_code=404)
    parsed = decode_cell_name_index_artifact(raw_bytes)
    with _cell_name_index_cache_lock:
        _cell_name_index_cache[key] = parsed
        _cell_name_index_cache.move_to_end(key)
        while len(_cell_name_index_cache) > _CELL_NAME_INDEX_CACHE_MAX:
            _cell_name_index_cache.popitem(last=False)
    return parsed


def _fetch_cell_name_block_slices(
    conn: Any,
    schema: str,
    *,
    table_exists: bool,
    index: Any,
    part_aid_by_no: dict[int, UUID],
    block_indices: list[int],
) -> tuple[list[bytes], int]:
    """Read compressed `DAFPNAME` block payloads for a bounded batch in 1-2 SQL round-trips."""
    if not block_indices:
        return [], 0

    by_part: dict[int, list[int]] = {}
    missing_parts = 0
    for bi in block_indices:
        blk = index.blocks[bi]
        if blk.part_no not in part_aid_by_no:
            missing_parts += 1
            continue
        by_part.setdefault(blk.part_no, []).append(bi)

    if not by_part:
        return [], missing_parts

    unique_aids = list(dict.fromkeys(part_aid_by_no[pno] for pno in by_part))
    tbl = sql.Identifier(schema, "di_design_artifact")
    table_rows: dict[UUID, dict[str, Any]] = {}
    if table_exists and unique_aids:
        rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, metadata, octet_length(artifact_bytes) AS total_length, "
                "CASE WHEN metadata->>'delta_magic' = 'DAFPDLT1' OR octet_length(artifact_bytes) <= %s "
                "     THEN artifact_bytes ELSE NULL END AS artifact_bytes "
                "FROM {} WHERE id = ANY(%s) AND state='active'"
            ).format(tbl),
            (_CELL_SEARCH_INLINE_PART_MAX_BYTES, unique_aids),
        ).fetchall()
        for r in rows:
            table_rows[r["id"]] = r

    fallback_rows: dict[UUID, dict[str, Any]] = {}
    for aid in unique_aids:
        if aid not in table_rows:
            trow = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if trow and trow.get("state") == "active" and trow.get("artifact_bytes") is not None:
                fallback_rows[aid] = trow

    full_by_aid: dict[UUID, bytes] = {}
    span_aids: list[UUID] = []
    span_offs_1: list[int] = []
    span_lens: list[int] = []
    span_plan: dict[int, list[tuple[int, int, int]]] = {}

    delta_fetch_aids: list[UUID] = []
    delta_pending: list[tuple[UUID, dict[str, Any]]] = []
    for pno, idxs in by_part.items():
        aid = part_aid_by_no[pno]
        trow = table_rows.get(aid)
        if trow is not None:
            rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {}
            inline_raw = trow.get("artifact_bytes")
            if is_cas_delta_metadata(rmeta) or (inline_raw is not None and is_cas_delta_bytes(bytes(inline_raw))):
                if inline_raw is None:
                    delta_fetch_aids.append(aid)
                else:
                    delta_pending.append((
                        aid,
                        {
                            "raw_bytes": bytes(inline_raw),
                            "metadata": rmeta,
                            "artifact_id": aid,
                            "project_id": str(trow.get("project_id") or "") or None,
                            "block_id": str(trow.get("block_id") or "") or None,
                            "artifact_kind": "routing",
                        },
                    ))
            elif inline_raw is not None:
                full_by_aid[aid] = bytes(inline_raw)
            else:
                total_len = int(trow.get("total_length") or 0)
                req_slices = [
                    (CELL_NAME_PACK_HEADER_SIZE + index.blocks[bi].offset, index.blocks[bi].length) for bi in idxs
                ]
                merged_spans, mapping = _coalesce_plain_slices(req_slices, total_len)
                base_si = len(span_aids)
                for off, ln in merged_spans:
                    span_aids.append(aid)
                    span_offs_1.append(int(off) + 1)
                    span_lens.append(int(ln))
                span_plan[pno] = [(base_si + si, rel, ln) for si, rel, ln in mapping]
        elif aid in fallback_rows:
            fb_raw = bytes(fallback_rows[aid]["artifact_bytes"])
            if is_cas_delta_bytes(fb_raw):
                delta_pending.append((
                    aid,
                    {
                        "raw_bytes": fb_raw,
                        "metadata": fallback_rows[aid].get("metadata"),
                        "artifact_id": aid,
                    },
                ))
            else:
                full_by_aid[aid] = fb_raw

    if delta_fetch_aids:
        drows = conn.execute(
            sql.SQL("SELECT id, artifact_bytes FROM {} WHERE id = ANY(%s) AND state='active'").format(tbl),
            (list(dict.fromkeys(delta_fetch_aids)),),
        ).fetchall()
        raw_by_daid = {r["id"]: bytes(r["artifact_bytes"]) for r in drows if r.get("artifact_bytes") is not None}
        for aid in list(dict.fromkeys(delta_fetch_aids)):
            rb = raw_by_daid.get(aid)
            if rb is not None:
                trow = table_rows.get(aid) or {}
                rmeta = trow.get("metadata") if isinstance(trow.get("metadata"), dict) else {}
                delta_pending.append((
                    aid,
                    {
                        "raw_bytes": rb,
                        "metadata": rmeta,
                        "artifact_id": aid,
                        "project_id": str(trow.get("project_id") or "") or None,
                        "block_id": str(trow.get("block_id") or "") or None,
                        "artifact_kind": "routing",
                    },
                ))
    if delta_pending:
        resolved_dp = resolve_cas_artifacts_batch(conn, schema, [it for _, it in delta_pending])
        for (aid, _), rec_b in zip(delta_pending, resolved_dp):
            full_by_aid[aid] = rec_b

    span_blobs: list[bytes] = []
    if len(span_aids) == 1:
        srow = conn.execute(
            sql.SQL(
                "SELECT substring(artifact_bytes FROM %s FOR %s) AS part_bytes "
                "FROM {} WHERE id=%s AND state='active'"
            ).format(tbl),
            (span_offs_1[0], span_lens[0], span_aids[0]),
        ).fetchone()
        if srow and srow.get("part_bytes") is not None:
            span_blobs = [bytes(srow["part_bytes"])]
    elif len(span_aids) > 1:
        srows = conn.execute(
            sql.SQL(
                "SELECT s.idx, substring(a.artifact_bytes FROM s.off FOR s.len) AS part_bytes "
                "FROM unnest(%s::uuid[], %s::int[], %s::int[]) WITH ORDINALITY AS s(aid, off, len, idx) "
                "JOIN {} a ON a.id = s.aid AND a.state = 'active' "
                "ORDER BY s.idx"
            ).format(tbl),
            (span_aids, span_offs_1, span_lens),
        ).fetchall()
        span_blobs = [bytes(sr["part_bytes"]) for sr in srows if sr.get("part_bytes") is not None]

    out_blocks: list[bytes] = []
    failed = missing_parts
    for pno, idxs in by_part.items():
        aid = part_aid_by_no[pno]
        if aid in full_by_aid:
            buf = full_by_aid[aid]
            for bi in idxs:
                blk = index.blocks[bi]
                s0 = CELL_NAME_PACK_HEADER_SIZE + blk.offset
                s1 = s0 + blk.length
                if s1 <= len(buf):
                    out_blocks.append(buf[s0:s1])
                else:
                    failed += 1
        elif pno in span_plan and len(span_blobs) == len(span_aids):
            for si, rel, ln in span_plan[pno]:
                blob = span_blobs[si]
                if rel + ln <= len(blob):
                    out_blocks.append(blob[rel : rel + ln])
                else:
                    failed += 1
        else:
            failed += len(idxs)
    return out_blocks, failed


def search_version_cells(
    service: Any,
    fp_version_id: UUID,
    body: SearchVersionCellsInput,
) -> dict[str, Any]:
    """Server-side Rust-accelerated streaming search across all `DAFPNAME` v1 blocks."""
    t0 = time.monotonic()
    schema = service.db.raw.settings.db_schema
    with service.db.connect() as conn:
        fp_row, _ = _authorize_fp_version(service, conn, fp_version_id, write=False)

        cnp = (fp_row.get("payload") or {}).get("cell_name_pack")
        if not isinstance(cnp, dict) or not cnp.get("index_artifact_id"):
            return {
                "items": [],
                "modules": [],
                "total_matches": 0,
                "scanned_blocks": 0,
                "eligible_blocks": 0,
                "total_blocks": 0,
                "failed_blocks": 0,
                "truncated": False,
                "partial": False,
                "stripped_pin_suffix": None,
                "elapsed_ms": 0,
                "engine": "none",
            }

        table_exists = _artifact_table_exists(conn, schema)
        index_aid = UUID(str(cnp["index_artifact_id"]))
        index = _load_cell_name_index_cached(conn, schema, index_aid, table_exists=table_exists)
        total_blocks = len(index.blocks)
        if total_blocks == 0:
            return {
                "items": [],
                "modules": [],
                "total_matches": 0,
                "scanned_blocks": 0,
                "eligible_blocks": 0,
                "total_blocks": 0,
                "failed_blocks": 0,
                "truncated": False,
                "partial": False,
                "stripped_pin_suffix": None,
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "engine": "none",
            }

        part_aid_by_no: dict[int, UUID] = {}
        for part in cnp.get("parts") or []:
            if isinstance(part, dict) and part.get("artifact_id") is not None and part.get("part_no") is not None:
                part_aid_by_no[int(part["part_no"])] = UUID(str(part["artifact_id"]))

        sep = index.hier_separator or "/"
        dx0, dy0, dx1, dy1 = index.die_bbox_um
        kind_mask = CELL_NAME_KIND_TO_MASK.get(body.kind_filter, 7)
        scope_clean = (body.scope_prefix or "").strip().replace("\\", "").strip(sep)
        bbox_q: tuple[int, int, int, int] | None = None
        if body.bbox_um is not None:
            rx0 = min(body.bbox_um[0], body.bbox_um[2])
            ry0 = min(body.bbox_um[1], body.bbox_um[3])
            rx1 = max(body.bbox_um[0], body.bbox_um[2])
            ry1 = max(body.bbox_um[1], body.bbox_um[3])
            bbox_q = (
                quantize_coord_u16(rx0, dx0, dx1),
                quantize_coord_u16(ry0, dy0, dy1),
                quantize_coord_u16(rx1, dx0, dx1),
                quantize_coord_u16(ry1, dy0, dy1),
            )

        def _execute_query(active_query: str) -> dict[str, Any]:
            clean_q = active_query.strip().replace("\\", "")
            q_tokens = [p.lstrip(sep) for p in clean_q.split() if p.lstrip(sep) and p.lstrip(sep) != "*"]
            is_empty_q = len(q_tokens) == 0
            single_plain_path = (
                len(q_tokens) == 1
                and sep in q_tokens[0]
                and "*" not in q_tokens[0]
                and "?" not in q_tokens[0]
                and not q_tokens[0].endswith(sep)
            )
            priority_idxs, rest_idxs = select_cell_name_blocks_for_query(
                index,
                query=clean_q,
                kind_mask=kind_mask,
                scope_prefix=scope_clean,
                bbox_q=bbox_q,
            )
            eligible_blocks = len(priority_idxs) + len(rest_idxs)
            limit = int(body.limit)
            keep_cap = min(2000, max(200, limit * 2))
            max_per_parent = 0 if is_empty_q else 8

            merged_hits: list[tuple[int, str, str, int, int, int]] = []
            merged_mods: dict[str, list[int]] = {}
            total_matches = 0
            scanned_blocks = 0
            failed_blocks = 0
            partial = False
            engine = "none"

            def _scan_list(idx_list: list[int], *, first_batch_cap: int = _CELL_SEARCH_BATCH_BLOCKS) -> bool:
                nonlocal total_matches, scanned_blocks, failed_blocks, partial, engine
                pos = 0
                first = True
                while pos < len(idx_list):
                    if (time.monotonic() - t0) >= _CELL_SEARCH_DEADLINE_S and scanned_blocks > 0:
                        partial = True
                        return True
                    step = first_batch_cap if first else _CELL_SEARCH_BATCH_BLOCKS
                    first = False
                    batch = idx_list[pos : pos + step]
                    pos += len(batch)
                    slices, fetch_fail = _fetch_cell_name_block_slices(
                        conn,
                        schema,
                        table_exists=table_exists,
                        index=index,
                        part_aid_by_no=part_aid_by_no,
                        block_indices=batch,
                    )
                    failed_blocks += fetch_fail
                    scanned_blocks += len(batch)
                    if not slices:
                        continue
                    res, eng = search_cell_name_blocks(
                        slices,
                        query=clean_q,
                        hier_sep=sep,
                        scope_prefix=scope_clean,
                        kind_mask=kind_mask,
                        bbox_q=bbox_q,
                        limit=keep_cap,
                        max_per_parent_desc=max_per_parent,
                        collect_modules=bool(body.include_modules and not is_empty_q),
                    )
                    if eng != "none":
                        engine = eng
                    total_matches += int(res["total_matches"])
                    failed_blocks += int(res["failed_blocks"])
                    batch_hits = res["items"]
                    if batch_hits:
                        merged_hits.extend(batch_hits)
                        if len(merged_hits) >= keep_cap * 2:
                            merged_hits.sort(key=lambda h: (-h[0], len(h[1]) + len(h[2]), h[1], h[2]))
                            del merged_hits[keep_cap:]
                    for m_sc, m_path, m_cnt, mx0, my0, mx1, my1 in res["modules"]:
                        cur = merged_mods.get(m_path)
                        if cur is not None:
                            if m_sc > cur[0]:
                                cur[0] = m_sc
                            cur[1] += m_cnt
                            if mx0 < cur[2]:
                                cur[2] = mx0
                            if my0 < cur[3]:
                                cur[3] = my0
                            if mx1 > cur[4]:
                                cur[4] = mx1
                            if my1 > cur[5]:
                                cur[5] = my1
                        elif len(merged_mods) < 2048:
                            merged_mods[m_path] = [m_sc, m_cnt, mx0, my0, mx1, my1]
                    if is_empty_q and len(merged_hits) >= limit:
                        return True
                return False

            stopped = _scan_list(priority_idxs, first_batch_cap=32)
            has_exact_full = any(h[0] >= 500 for h in merged_hits)
            if not stopped and not (single_plain_path and has_exact_full):
                _scan_list(rest_idxs)

            merged_hits.sort(key=lambda h: (-h[0], len(h[1]) + len(h[2]), h[1], h[2]))
            top_hits = merged_hits[:limit]
            items_out = []
            for sc, p_str, l_str, xq, yq, kc in top_hits:
                full_p = f"{p_str}{sep}{l_str}" if p_str else l_str
                items_out.append({
                    "full_path": full_p,
                    "parent_path": p_str,
                    "leaf_name": l_str,
                    "x": round(dequantize_coord_u16(xq, dx0, dx1), 3),
                    "y": round(dequantize_coord_u16(yq, dy0, dy1), 3),
                    "kind": CELL_NAME_KIND_BY_CODE[kc] if 0 <= kc < len(CELL_NAME_KIND_BY_CODE) else "std",
                    "score": int(sc),
                })

            mods_sorted = sorted(
                merged_mods.items(),
                key=lambda kv: (-kv[1][0], -kv[1][1], len(kv[0]), kv[0]),
            )[:32]
            mods_out = [
                {
                    "path": m_path,
                    "cell_count": int(mv[1]),
                    "bbox": [
                        round(dequantize_coord_u16(mv[2], dx0, dx1), 3),
                        round(dequantize_coord_u16(mv[3], dy0, dy1), 3),
                        round(dequantize_coord_u16(mv[4], dx0, dx1), 3),
                        round(dequantize_coord_u16(mv[5], dy0, dy1), 3),
                    ],
                    "score": int(mv[0]),
                }
                for m_path, mv in mods_sorted
            ]
            return {
                "items": items_out,
                "modules": mods_out,
                "total_matches": int(total_matches),
                "scanned_blocks": int(scanned_blocks),
                "eligible_blocks": int(eligible_blocks),
                "total_blocks": int(total_blocks),
                "failed_blocks": int(failed_blocks),
                "truncated": bool(
                    total_matches > len(items_out)
                    or (is_empty_q and scanned_blocks < eligible_blocks)
                    or partial
                ),
                "partial": bool(partial),
                "stripped_pin_suffix": None,
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "engine": engine,
            }

        raw_q = body.query.strip().replace("\\", "")
        result = _execute_query(raw_q)

        if (
            not result["items"]
            and not result["modules"]
            and not result["partial"]
            and raw_q
            and " " not in raw_q
            and "*" not in raw_q
            and "?" not in raw_q
            and sep in raw_q
            and not raw_q.endswith(sep)
            and (time.monotonic() - t0) < (_CELL_SEARCH_DEADLINE_S * 0.7)
        ):
            cut = raw_q.rfind(sep)
            base_q = raw_q[:cut].strip(sep)
            pin_suf = raw_q[cut + len(sep) :]
            if base_q and 1 <= len(pin_suf) <= 32:
                retry = _execute_query(base_q)
                if retry["items"] or retry["modules"]:
                    retry["stripped_pin_suffix"] = pin_suf
                    return retry

        return result
