"""Floorplan binary artifact & multi-artifact batch slice service (Layer 1)."""
from __future__ import annotations

import struct
from typing import Any, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.db import design_artifact_table_exists as _artifact_table_exists
from common.area_power.errors import DomainError
from common.floorplan.cas_delta import (
    is_cas_delta_bytes,
    is_cas_delta_metadata,
    resolve_cas_artifacts_batch,
)
from common.floorplan.temp_artifact_fallback import temp_get_artifact
from oa.common_artifacts import read_authorized_artifact_binary
from ._service_common import _authorize_joined_project, _decompress_gzip_bounded
from .schemas import MAX_SLICE_BATCH_BYTES, MAX_SLICE_BATCH_COUNT, SLICE_BATCH_MAGIC


def _coalesce_plain_slices(
    slices: Sequence[tuple[int, int]],
    total_len: int,
    *,
    merge_gap: int = 32_768,
    max_span: int = 2_097_152,
) -> tuple[list[tuple[int, int]], list[tuple[int, int, int]]]:
    """Coalesce nearby byte slices into minimal contiguous DB read spans."""
    clamped: list[tuple[int, int]] = []
    for off, length in slices:
        if off < 0 or length <= 0:
            raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
        if off >= total_len:
            raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
        eff_len = min(length, total_len - off)
        clamped.append((off, off + eff_len))
    ordered = sorted(set(clamped))
    spans: list[tuple[int, int]] = []
    for start, end in ordered:
        if not spans:
            spans.append((start, end))
            continue
        ps, pe = spans[-1]
        if start <= pe + merge_gap and max(pe, end) - ps <= max_span:
            spans[-1] = (ps, max(pe, end))
        else:
            spans.append((start, end))
    mapping: list[tuple[int, int, int]] = []
    for start, end in clamped:
        lo, hi = 0, len(spans) - 1
        found = 0
        while lo <= hi:
            mid = (lo + hi) >> 1
            ss, se = spans[mid]
            if start < ss:
                hi = mid - 1
            elif start >= se:
                lo = mid + 1
            else:
                found = mid
                break
        mapping.append((found, start - spans[found][0], end - start))
    return [(s, e - s) for s, e in spans], mapping


def _pack_slice_batch(slices: Sequence[bytes]) -> bytes:
    header = bytearray(SLICE_BATCH_MAGIC)
    header += struct.pack("<I", len(slices))
    parts: list[bytes] = [bytes(header)]
    for blob in slices:
        parts.append(struct.pack("<I", len(blob)))
        parts.append(blob)
    return b"".join(parts)


def read_multi_artifact_slices_packed(
    service: Any,
    items: Sequence[tuple[UUID, Sequence[tuple[int, int]]]],
) -> bytes:
    """Read byte slices across 1..N artifacts in one single PostgreSQL round-trip."""
    total_slices = 0
    total_req_bytes = 0
    for _, slist in items:
        if not slist:
            raise DomainError("Empty slice list.", code="invalid_range", status_code=416)
        for off, length in slist:
            if off < 0 or length <= 0 or length > 8 * 1024 * 1024:
                raise DomainError("Invalid byte slice offset/length.", code="invalid_range", status_code=416)
            total_slices += 1
            total_req_bytes += length
    if total_slices == 0 or total_slices > MAX_SLICE_BATCH_COUNT or total_req_bytes > MAX_SLICE_BATCH_BYTES:
        raise DomainError("Slice batch exceeds size limits.", code="invalid_range", status_code=416)

    schema = service.db.raw.settings.db_schema
    tbl = sql.Identifier(schema, "di_design_artifact")
    tr_tbl = service.db.table("di_area_power_tracking_record")
    unique_ids: list[UUID] = []
    seen_ids: set[UUID] = set()
    for aid, _ in items:
        if aid not in seen_ids:
            seen_ids.add(aid)
            unique_ids.append(aid)

    with service.db.connect() as conn:
        table_meta: dict[UUID, dict[str, Any]] = {}
        if _artifact_table_exists(conn, schema):
            rows = conn.execute(
                sql.SQL(
                    "SELECT a.id, a.project_id, a.block_id, a.area_project_id, a.metadata, "
                    "octet_length(a.artifact_bytes) AS total_length, "
                    "to_jsonb(p) AS _proj_row "
                    "FROM {} a "
                    "LEFT JOIN {} p ON p.id = a.area_project_id AND p.record_type = 'project' "
                    "WHERE a.id = ANY(%s) AND a.state='active'"
                ).format(tbl, tr_tbl),
                (unique_ids,),
            ).fetchall()
            for r in rows:
                table_meta[r["id"]] = r

        fallback_blobs: dict[UUID, dict[str, Any]] = {}
        missing_ids = [aid for aid in unique_ids if aid not in table_meta]
        for aid in missing_ids:
            t_row = temp_get_artifact(conn, schema, aid, include_bytes=True)
            if not t_row or t_row.get("state") != "active":
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            fallback_blobs[aid] = t_row

        checked_projects: set[UUID] = set()
        for aid in unique_ids:
            from_tbl = aid in table_meta
            meta = table_meta.get(aid) if from_tbl else fallback_blobs.get(aid)
            if meta is None:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            pid = meta.get("area_project_id")
            if pid:
                if pid not in checked_projects:
                    if from_tbl:
                        _authorize_joined_project(service, conn, pid, meta.get("_proj_row"))
                    else:
                        proj = service.db.record(conn, pid, kind="project")
                        service.authorize(conn, proj, write=False)
                    checked_projects.add(pid)
            elif service.access is not None and not service.access.development:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)

        delta_resolved: dict[UUID, bytes] = {}
        delta_table_ids = [
            aid for aid in unique_ids if aid in table_meta and is_cas_delta_metadata(table_meta[aid].get("metadata"))
        ]
        delta_batch_keys: list[UUID] = []
        delta_batch_items: list[dict[str, Any]] = []
        if delta_table_ids:
            drows = conn.execute(
                sql.SQL(
                    "SELECT id, project_id, block_id, metadata, artifact_bytes FROM {} WHERE id = ANY(%s) AND state='active'"
                ).format(tbl),
                (delta_table_ids,),
            ).fetchall()
            for dr in drows:
                delta_batch_keys.append(dr["id"])
                delta_batch_items.append(
                    {
                        "raw_bytes": bytes(dr["artifact_bytes"]),
                        "metadata": dr.get("metadata"),
                        "artifact_id": dr["id"],
                        "project_id": str(dr.get("project_id") or ""),
                        "block_id": str(dr.get("block_id") or ""),
                        "artifact_kind": "routing",
                    }
                )
        for aid, fblob in fallback_blobs.items():
            fb_raw = bytes(fblob["artifact_bytes"])
            if is_cas_delta_bytes(fb_raw):
                delta_batch_keys.append(aid)
                delta_batch_items.append(
                    {
                        "raw_bytes": fb_raw,
                        "metadata": fblob.get("metadata"),
                        "artifact_id": aid,
                    }
                )
        if delta_batch_items:
            resolved_batch = resolve_cas_artifacts_batch(conn, schema, delta_batch_items)
            for aid, rec_b in zip(delta_batch_keys, resolved_batch):
                delta_resolved[aid] = rec_b

        span_aids: list[UUID] = []
        span_offs_1: list[int] = []
        span_lens: list[int] = []
        item_plans: list[tuple[bool, UUID, list[tuple[int, int, int]]]] = []
        for aid, slist in items:
            if aid in delta_resolved:
                full_bytes = delta_resolved[aid]
                total_len = len(full_bytes)
                fb_mapping: list[tuple[int, int, int]] = []
                for off, ln in slist:
                    if off >= total_len:
                        raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                    fb_mapping.append((0, off, min(ln, total_len - off)))
                item_plans.append((False, aid, fb_mapping))
            elif aid in table_meta:
                total_len = int(table_meta[aid]["total_length"] or 0)
                merged_spans, mapping = _coalesce_plain_slices(slist, total_len)
                base_span_idx = len(span_aids)
                for off, ln in merged_spans:
                    span_aids.append(aid)
                    span_offs_1.append(int(off) + 1)
                    span_lens.append(int(ln))
                item_plans.append((True, aid, [(base_span_idx + si, rel, ln) for si, rel, ln in mapping]))
            else:
                full_bytes = bytes(fallback_blobs[aid]["artifact_bytes"])
                total_len = len(full_bytes)
                fb_mapping = []
                for off, ln in slist:
                    if off >= total_len:
                        raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
                    fb_mapping.append((0, off, min(ln, total_len - off)))
                item_plans.append((False, aid, fb_mapping))

        span_blobs: list[bytes] = []
        if len(span_aids) == 1:
            srow = conn.execute(
                sql.SQL(
                    "SELECT substring(artifact_bytes FROM %s FOR %s) AS part_bytes "
                    "FROM {} WHERE id=%s AND state='active'"
                ).format(tbl),
                (span_offs_1[0], span_lens[0], span_aids[0]),
            ).fetchone()
            if not srow or srow.get("part_bytes") is None:
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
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
            if len(srows) != len(span_aids):
                raise DomainError("Artifact not found.", code="not_found", status_code=404)
            for sr in srows:
                pb = sr.get("part_bytes")
                if pb is None:
                    raise DomainError("Artifact not found.", code="not_found", status_code=404)
                span_blobs.append(bytes(pb))

    out_slices: list[bytes] = []
    for from_table, aid, mapping in item_plans:
        if from_table:
            for si, rel, ln in mapping:
                out_slices.append(span_blobs[si][rel : rel + ln])
        else:
            full_bytes = delta_resolved[aid] if aid in delta_resolved else bytes(fallback_blobs[aid]["artifact_bytes"])
            for _, off, ln in mapping:
                out_slices.append(full_bytes[off : off + ln])
    return _pack_slice_batch(out_slices)


def read_artifact_binary(
    service: Any,
    artifact_id: UUID,
    *,
    byte_offset: int | None = None,
    byte_length: int | None = None,
    accept_gzip: bool = False,
    if_none_match: str | None = None,
) -> dict[str, Any]:
    return read_authorized_artifact_binary(
        service,
        artifact_id,
        byte_offset=byte_offset,
        byte_length=byte_length,
        accept_gzip=accept_gzip,
        if_none_match=if_none_match,
        decompress_svg_fn=_decompress_gzip_bounded,
    )
