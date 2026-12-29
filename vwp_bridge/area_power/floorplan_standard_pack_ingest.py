"""Standard 7-pack (`cell_pack`..`scan_pack`) part & index ingestion for VWP-bridge."""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import logging
from typing import Any, Callable, Sequence
from uuid import UUID, uuid4

import psycopg
from psycopg import sql

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.design_steps import format_catalog_fp_ver
from common.floorplan import (
    CAS_VERSION_SENTINEL,
    CasChunkWriteItem,
    find_cas_artifact_parts,
    put_cas_chunks_batch,
    reject_raw_def_or_lef,
)
from common.floorplan.artifact_store import (
    get_pack_keep_archived,
    insert_design_artifact_row,
    resolve_floorplan_scope,
)
from common.floorplan.pack_registry import STANDARD_FLOORPLAN_PACKS, StandardFloorplanPackEntry
from common.floorplan.temp_artifact_fallback import (
    should_write_temp_fallback,
    temp_archive_previous_packs,
    temp_find_reusable_pack_part,
    temp_list_pack_parts,
)
from .floorplan_ingest_schemas import (
    FloorplanCellNamePackInput,
    FloorplanCellPackInput,
    FloorplanCtsPackInput,
    FloorplanPinPackInput,
    FloorplanPmkPackInput,
    FloorplanRoutingPackInput,
    FloorplanScanPackInput,
    _StandardPackInputBase,
    _env_flag_enabled,
    _version_record_dedupe_key,
    is_net_route_pack_enabled,
)

LOG = logging.getLogger("vwp_bridge.area_power.floorplan_ingest")


def _find_reusable_pack_part(
    conn: Any,
    schema: str,
    *,
    use_temp: bool,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    stage_db: str,
    artifact_kind: str,
    pack_prefix: str,
    digest_bytes: bytes,
    sha256_hex: str,
    byte_length: int,
    preferred_pack_id: str,
    actor: str,
) -> dict[str, Any] | None:
    """Reuse an existing part with identical `(sha256, byte_length)` in the same version/stage/kind."""
    if use_temp:
        return temp_find_reusable_pack_part(
            conn,
            schema,
            native_project_id=native_project_id,
            native_block_id=native_block_id,
            version_tag=version_tag,
            artifact_kind=artifact_kind,
            pack_prefix=pack_prefix,
            sha256_hex=sha256_hex,
            byte_length=byte_length,
            preferred_pack_id=preferred_pack_id,
            actor=actor,
            design_stage=stage_db,
        )

    tbl = sql.Identifier(schema, "di_design_artifact")
    like1 = f"{pack_prefix}:%"
    like2 = f"%:{pack_prefix}:%"
    row = conn.execute(
        sql.SQL(
            "SELECT id, byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s AND state='active' "
            "AND sha256=%s AND byte_length=%s "
            "AND metadata->>'artifact_type'='part' "
            "AND (view_name LIKE %s OR view_name LIKE %s) "
            "ORDER BY CASE WHEN COALESCE(metadata->>'pack_id','')=%s THEN 0 ELSE 1 END, created_at ASC "
            "LIMIT 1"
        ).format(tbl),
        (
            native_project_id,
            native_block_id,
            version_tag,
            stage_db,
            artifact_kind,
            digest_bytes,
            int(byte_length),
            like1,
            like2,
            preferred_pack_id,
        ),
    ).fetchone()
    if row:
        return {"id": row["id"], "deduplicated": True, "byte_length": int(row["byte_length"])}

    archived = conn.execute(
        sql.SQL(
            "SELECT id, byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s AND state='archived' "
            "AND sha256=%s AND byte_length=%s "
            "AND metadata->>'artifact_type'='part' "
            "AND (view_name LIKE %s OR view_name LIKE %s) "
            "ORDER BY updated_at DESC, created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (
            native_project_id,
            native_block_id,
            version_tag,
            stage_db,
            artifact_kind,
            digest_bytes,
            int(byte_length),
            like1,
            like2,
        ),
    ).fetchone()
    if not archived:
        return None
    conn.execute(
        sql.SQL(
            "UPDATE {} SET state='active', updated_at=GREATEST(CURRENT_TIMESTAMP, created_at) WHERE id=%s"
        ).format(tbl),
        (archived["id"],),
    )
    return {"id": archived["id"], "deduplicated": True, "byte_length": int(archived["byte_length"])}


def _find_or_reactivate_pack_index(
    conn: Any,
    schema: str,
    *,
    use_temp: bool,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    stage_db: str,
    artifact_kind: str,
    view_name: str,
    digest_bytes: bytes,
) -> dict[str, Any] | None:
    """Reactivate an archived pack index if its exact `(view_name, sha256)` already exists and no active copy exists."""
    if use_temp:
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    sha_hex = digest_bytes.hex()
    active = conn.execute(
        sql.SQL(
            "SELECT id, COALESCE((metadata->>'logical_byte_length')::bigint, byte_length) AS byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
            "AND COALESCE(view_name,'')=%s AND (sha256=%s OR metadata->>'sha256'=%s) AND state='active' LIMIT 1"
        ).format(tbl),
        (native_project_id, native_block_id, version_tag, stage_db, artifact_kind, view_name, digest_bytes, sha_hex),
    ).fetchone()
    if active:
        return {"id": active["id"], "deduplicated": True, "byte_length": int(active["byte_length"])}

    archived = conn.execute(
        sql.SQL(
            "SELECT id, COALESCE((metadata->>'logical_byte_length')::bigint, byte_length) AS byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
            "AND COALESCE(view_name,'')=%s AND (sha256=%s OR metadata->>'sha256'=%s) AND state='archived' "
            "ORDER BY updated_at DESC, created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (native_project_id, native_block_id, version_tag, stage_db, artifact_kind, view_name, digest_bytes, sha_hex),
    ).fetchone()
    if not archived:
        return None
    conn.execute(
        sql.SQL(
            "UPDATE {} SET state='active', updated_at=GREATEST(CURRENT_TIMESTAMP, created_at) WHERE id=%s"
        ).format(tbl),
        (archived["id"],),
    )
    return {"id": archived["id"], "deduplicated": True, "byte_length": int(archived["byte_length"])}


def _resolve_pack_parts_for_index(
    conn: Any,
    schema: str,
    *,
    use_temp: bool,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    stage_db: str,
    artifact_kind: str,
    pack_prefix: str,
    pack_id: str,
    index_parts: Sequence[Any],
    incomplete_code: str,
    label: str,
) -> dict[int, dict[str, Any]]:
    """Resolve every part referenced by `index_parts` from active rows (preferring CAS / `pack_id`, else SHA reuse)."""
    raw_rows: list[dict[str, Any]] = []
    if not use_temp:
        tbl = sql.Identifier(schema, "di_design_artifact")
        like1 = f"{pack_prefix}:%"
        like2 = f"%:{pack_prefix}:%"
        prows = conn.execute(
            sql.SQL(
                "SELECT id, sha256, byte_length, metadata FROM {} "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s AND state='active' "
                "AND metadata->>'artifact_type'='part' "
                "AND (view_name LIKE %s OR view_name LIKE %s) "
                "ORDER BY created_at ASC"
            ).format(tbl),
            (native_project_id, native_block_id, version_tag, stage_db, artifact_kind, like1, like2),
        ).fetchall()
        for pr in prows:
            pm = pr["metadata"] or {}
            raw_rows.append(
                {
                    "id": pr["id"],
                    "pack_id": str(pm.get("pack_id") or ""),
                    "part_no": int(pm.get("part_no", -1)),
                    "sha256_hex": bytes(pr["sha256"]).hex(),
                    "byte_length": int(pr["byte_length"]),
                }
            )
    else:
        raw_rows = temp_list_pack_parts(
            conn,
            schema,
            native_project_id=native_project_id,
            native_block_id=native_block_id,
            version_tag=version_tag,
            artifact_kind=artifact_kind,
            pack_prefix=pack_prefix,
            pack_id=None,
            design_stage=stage_db,
        )

    by_pack_and_no: dict[int, dict[str, Any]] = {}
    by_sha_and_len: dict[tuple[str, int], dict[str, Any]] = {}
    for item in raw_rows:
        key = (item["sha256_hex"], item["byte_length"])
        if item["pack_id"] == pack_id:
            by_pack_and_no[item["part_no"]] = item
            by_sha_and_len[key] = item
        elif key not in by_sha_and_len:
            by_sha_and_len[key] = item

    cas_parts = find_cas_artifact_parts(
        conn,
        schema,
        project_id=native_project_id,
        block_id=native_block_id,
        pack_family=pack_prefix,
        sha256_hexes=[pref.sha256 for pref in index_parts],
    )

    resolved: dict[int, dict[str, Any]] = {}
    for pref in index_parts:
        stored = cas_parts.get(pref.sha256)
        if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
            stored = by_pack_and_no.get(pref.part_no)
        if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
            stored = by_sha_and_len.get((pref.sha256, pref.byte_length))
        if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
            raise DomainError(
                f"{label} part {pref.part_no} is missing or does not match index checksum.",
                code=incomplete_code,
                status_code=409,
            )
        resolved[pref.part_no] = stored
    return resolved


def _archive_and_prune_superseded_packs(
    conn: Any,
    schema: str,
    *,
    table_exists: bool,
    use_temp: bool,
    native_project_id: str,
    native_block_id: str,
    version_tag: str,
    stage_db: str,
    artifact_kind: str,
    pack_prefix: str,
    keep_pack_id: str,
    keep_ids: Sequence[UUID],
    actor: str,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Archive superseded pack rows (protecting `keep_ids`) and physically prune archived rows beyond `keep_archived`."""
    effective_keep = get_pack_keep_archived() if keep_archived is None else keep_archived
    unique_keep_ids = list(dict.fromkeys(keep_ids))
    like1 = f"{pack_prefix}:%"
    like2 = f"%:{pack_prefix}:%"
    pruned_count = 0
    pruned_bytes = 0

    if table_exists and not use_temp:
        tbl = sql.Identifier(schema, "di_design_artifact")
        if unique_keep_ids:
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET metadata = jsonb_set(metadata, '{{pack_id}}', to_jsonb(%s::text), true), "
                    "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                    "WHERE id = ANY(%s) AND state='active' "
                    "AND COALESCE(version_id, '') <> %s "
                    "AND metadata->>'artifact_type'='part' "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (keep_pack_id, unique_keep_ids, CAS_VERSION_SENTINEL, keep_pack_id),
            )
        upd_params: list[Any] = [native_project_id, native_block_id, version_tag, stage_db, artifact_kind, like1, like2]
        if unique_keep_ids:
            keep_clause = "AND NOT (id = ANY(%s))"
            upd_params.append(unique_keep_ids)
        else:
            keep_clause = "AND COALESCE(metadata->>'pack_id', '') <> %s"
            upd_params.append(keep_pack_id)
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=GREATEST(CURRENT_TIMESTAMP, created_at) "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s AND state='active' "
                "AND (view_name LIKE %s OR view_name LIKE %s) "
                + keep_clause
            ).format(tbl),
            tuple(upd_params),
        )

        if effective_keep is not None and effective_keep >= 0:
            try:
                with conn.transaction():
                    def _arch_where(prefix: str = "") -> sql.SQL:
                        parts_sql = [
                            sql.SQL(
                                f"{prefix}project_id=%s AND {prefix}block_id=%s AND COALESCE({prefix}version_id,'')=%s "
                                f"AND COALESCE({prefix}design_stage,'')=%s AND {prefix}artifact_kind=%s AND {prefix}state='archived' "
                                f"AND ({prefix}view_name LIKE %s OR {prefix}view_name LIKE %s)"
                            )
                        ]
                        if unique_keep_ids:
                            parts_sql.append(sql.SQL(f" AND NOT ({prefix}id = ANY(%s))"))
                        parts_sql.append(
                            sql.SQL(
                                " AND NOT EXISTS (SELECT 1 FROM {} _d "
                                "WHERE _d.project_id=%s AND _d.block_id=%s "
                                "AND _d.metadata->>'delta_magic' = 'DAFPDLT1' "
                                f"AND _d.metadata->>'delta_base_id' = {prefix}id::text)"
                            ).format(tbl)
                        )
                        return sql.SQL("").join(parts_sql)

                    base_params: list[Any] = [
                        native_project_id,
                        native_block_id,
                        version_tag,
                        stage_db,
                        artifact_kind,
                        like1,
                        like2,
                    ]
                    if unique_keep_ids:
                        base_params.append(unique_keep_ids)
                    base_params.extend([native_project_id, native_block_id])

                    if effective_keep == 0:
                        rows = conn.execute(
                            sql.SQL("DELETE FROM {} WHERE {} RETURNING byte_length").format(tbl, _arch_where()),
                            tuple(base_params),
                        ).fetchall()
                    else:
                        rows = conn.execute(
                            sql.SQL(
                                "WITH archived_packs AS ("
                                "  SELECT COALESCE(NULLIF(metadata->>'pack_id', ''), id::text) AS pack_key, "
                                "         MAX(CASE WHEN metadata->>'artifact_type'='index' THEN updated_at END) AS idx_updated, "
                                "         MAX(updated_at) AS last_updated, "
                                "         MAX(created_at) AS last_created "
                                "  FROM {} WHERE {} "
                                "  GROUP BY 1 "
                                "  ORDER BY idx_updated DESC NULLS LAST, last_updated DESC, last_created DESC, pack_key DESC "
                                "  OFFSET %s"
                                ") "
                                "DELETE FROM {} a USING archived_packs p "
                                "WHERE {} "
                                "AND COALESCE(NULLIF(a.metadata->>'pack_id', ''), a.id::text) = p.pack_key "
                                "RETURNING a.byte_length"
                            ).format(tbl, _arch_where(), tbl, _arch_where("a.")),
                            tuple(base_params) + (effective_keep,) + tuple(base_params),
                        ).fetchall()
                    pruned_count += len(rows)
                    pruned_bytes += sum(int(r["byte_length"] or 0) for r in rows)
            except psycopg.errors.InsufficientPrivilege as exc:
                LOG.warning("Skipped pruning archived %s rows in di_design_artifact: %s", pack_prefix, type(exc).__name__)

    temp_res = temp_archive_previous_packs(
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
        artifact_kind=artifact_kind,
        pack_prefix=pack_prefix,
        keep_pack_id=keep_pack_id,
        actor=actor,
        design_stage=stage_db,
        keep_artifact_ids=unique_keep_ids,
        keep_archived=effective_keep,
    )
    if isinstance(temp_res, dict):
        pruned_count += int(temp_res.get("pruned_count") or 0)
        pruned_bytes += int(temp_res.get("pruned_bytes") or 0)
    return {"pruned_count": pruned_count, "pruned_bytes": pruned_bytes}


def _insert_pack_artifact_row(
    conn: Any,
    schema: str,
    *,
    scope: dict[str, Any],
    fp_ver_tag: str,
    version_tag: str,
    stage: str | None,
    tool_name: str | None,
    artifact_kind: str,
    view_name: str,
    title: str,
    metadata: dict[str, Any],
    filename: str,
    raw_bytes: bytes,
    actor: str,
) -> dict[str, Any]:
    return insert_design_artifact_row(
        conn,
        schema,
        artifact_id=uuid4(),
        project_id=scope["native_project_id"],
        block_id=scope["native_block_id"],
        fp_ver=fp_ver_tag,
        version_id=version_tag,
        design_stage=stage,
        tool_name=tool_name,
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        eco_num=scope["eco_num"],
        layout=scope["layout"],
        area_project_id=scope["area_project_id"],
        area_block_id=scope["area_block_id"],
        area_version_id=scope["area_version_id"],
        area_upload_id=scope["area_upload_id"],
        artifact_kind=artifact_kind,
        view_name=view_name,
        title=title,
        caption="",
        metadata=metadata,
        original_filename=filename,
        mime_type="application/octet-stream",
        width_px=None,
        height_px=None,
        artifact_bytes=raw_bytes,
        thumbnail_bytes=None,
        uploaded_by=actor,
    )


@dataclass(frozen=True)
class _StandardPackIngestSpec:
    is_enabled: Callable[[], bool]
    disabled_code: str
    unpack_frame: Callable[[bytes], tuple[int, int, Any]]
    part_frame_type: int
    index_frame_type: int
    decode_index: Callable[[bytes], Any]
    pack_prefix: str
    artifact_kind: str
    label: str
    label_lower: str
    title_prefix: str
    invalid_code: str
    incomplete_code: str
    payload_key: str
    build_extra_summary_and_kpi: Callable[[Any, dict[str, Any]], tuple[dict[str, Any], dict[str, Any]]]
    check_frame_version: bool = False


def _spec_from_registry(entry: StandardFloorplanPackEntry) -> _StandardPackIngestSpec:
    return _StandardPackIngestSpec(
        is_enabled=lambda env=entry.env_var: _env_flag_enabled(env),
        disabled_code=entry.disabled_code,
        unpack_frame=entry.unpack_frame,
        part_frame_type=entry.part_frame_type,
        index_frame_type=entry.index_frame_type,
        decode_index=entry.decode_index,
        pack_prefix=entry.key,
        artifact_kind=entry.artifact_kind,
        label=entry.label,
        label_lower=entry.label_lower,
        title_prefix=entry.title_prefix,
        invalid_code=entry.invalid_code,
        incomplete_code=entry.incomplete_code,
        payload_key=entry.key,
        build_extra_summary_and_kpi=entry.build_extra_summary_and_kpi,
        check_frame_version=entry.check_frame_version,
    )


_STANDARD_PACK_SPECS_BY_FAMILY: dict[str, _StandardPackIngestSpec] = {
    entry.key: _spec_from_registry(entry) for entry in STANDARD_FLOORPLAN_PACKS
}


def _require_cas_pack_family_enabled(pack_family: str) -> None:
    if pack_family == "net_route":
        if not is_net_route_pack_enabled():
            raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)
        return
    spec = _STANDARD_PACK_SPECS_BY_FAMILY.get(pack_family)
    if spec is None:
        raise DomainError(f"Unsupported CAS pack_family '{pack_family}'.", code="invalid_pack_family", status_code=422)
    if not spec.is_enabled():
        raise DomainError(f"Floorplan {spec.label_lower} ingestion is disabled.", code=spec.disabled_code, status_code=503)


def _ingest_standard_floorplan_pack(
    spec: _StandardPackIngestSpec,
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: _StandardPackInputBase,
    actor: str,
) -> dict[str, Any]:
    if not spec.is_enabled():
        raise DomainError(f"Floorplan {spec.label_lower} ingestion is disabled.", code=spec.disabled_code, status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    frame_ver, frame_type, _ = spec.unpack_frame(raw_bytes)
    if spec.check_frame_version and frame_ver != body.format_version:
        raise DomainError(f"{spec.label} binary format_version does not match metadata.", code=spec.invalid_code, status_code=422)
    expected_frame_type = spec.part_frame_type if body.artifact_type == "part" else spec.index_frame_type
    if frame_type != expected_frame_type:
        raise DomainError(f"{spec.label} binary artifact_type does not match metadata.", code=spec.invalid_code, status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError(f"{spec.label} SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    stage = scope["stage"]
    stage_db = stage or ""
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )

    parsed_index = None
    if body.artifact_type == "part":
        if body.part_no is None or body.part_no >= body.part_count:
            raise DomainError(
                f"Valid part_no (< part_count) is required for {spec.label_lower} part uploads.",
                code="invalid_metadata",
                status_code=422,
            )
        view_name = f"{spec.pack_prefix}:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = spec.decode_index(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError(f"{spec.label} index pack_id does not match metadata.", code=spec.invalid_code, status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError(f"{spec.label} index version label does not match resolved catalog version.", code=spec.invalid_code, status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError(f"{spec.label} index design_stage does not match resolved eco_num stage.", code=spec.invalid_code, status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError(f"{spec.label} index part count does not match metadata.", code=spec.invalid_code, status_code=422)
        view_name = f"{spec.pack_prefix}:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "pack_family": spec.pack_prefix,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
        "logical_byte_length": len(raw_bytes),
        "delta_depth": 0,
        "rev_chain_len": max(0, int(body.rev_chain_len or 0)),
    }
    title = f"{spec.title_prefix} {body.artifact_type} ({fp_ver_tag})"

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                f"Master scene for this catalog version must be uploaded before {spec.label_lower} artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)

        if parsed_index is None:
            cas_res = put_cas_chunks_batch(
                conn,
                schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                area_project_id=scope["area_project_id"],
                pack_family=spec.pack_prefix,
                items=[
                    CasChunkWriteItem(
                        sha256_hex=actual_sha,
                        chunk_bytes=raw_bytes,
                        codec=1,
                        raw_byte_length=len(raw_bytes),
                    )
                ],
                actor=actor,
            )
            cas_hit = find_cas_artifact_parts(
                conn,
                schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                pack_family=spec.pack_prefix,
                sha256_hexes=[actual_sha],
            ).get(actual_sha)
            if cas_hit is not None:
                return {
                    "artifact_id": cas_hit["id"],
                    "pack_id": body.pack_id,
                    "eco_num": scope["eco_num"],
                    "stage": stage,
                    "artifact_type": "part",
                    "part_no": body.part_no,
                    "deduplicated": bool(cas_res.get("deduplicated")),
                    "byte_length": cas_hit["byte_length"],
                }
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind=spec.artifact_kind,
                pack_prefix=spec.pack_prefix,
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn,
                schema,
                scope=scope,
                fp_ver_tag=fp_ver_tag,
                version_tag=version_tag,
                stage=stage,
                tool_name=body.tool_name,
                artifact_kind=spec.artifact_kind,
                view_name=view_name,
                title=title,
                metadata=art_meta,
                filename=filename,
                raw_bytes=raw_bytes,
                actor=actor,
            )
            return {
                "artifact_id": art["id"],
                "pack_id": body.pack_id,
                "eco_num": scope["eco_num"],
                "stage": stage,
                "artifact_type": "part",
                "part_no": body.part_no,
                "deduplicated": art["deduplicated"],
                "byte_length": art["byte_length"],
            }

        part_by_no = _resolve_pack_parts_for_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind=spec.artifact_kind,
            pack_prefix=spec.pack_prefix,
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code=spec.incomplete_code,
            label=spec.label,
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind=spec.artifact_kind,
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn,
            schema,
            scope=scope,
            fp_ver_tag=fp_ver_tag,
            version_tag=version_tag,
            stage=stage,
            tool_name=body.tool_name,
            artifact_kind=spec.artifact_kind,
            view_name=view_name,
            title=title,
            metadata=art_meta,
            filename=filename,
            raw_bytes=raw_bytes,
            actor=actor,
        )

        keep_ids = [art["id"], *(part_by_no[pref.part_no]["id"] for pref in parsed_index.parts)]
        prune_res = _archive_and_prune_superseded_packs(
            conn,
            schema,
            table_exists=table_exists,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind=spec.artifact_kind,
            pack_prefix=spec.pack_prefix,
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        base_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "sha256": pref.sha256,
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
        }
        extra_summary, kpi_updates = spec.build_extra_summary_and_kpi(parsed_index, base_summary)
        pack_summary = {**base_summary, **extra_summary}

        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload[spec.payload_key] = pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(kpi_updates)
        updated_payload["step_kpi"] = prev_kpi
        db.update_record(
            conn,
            existing_fp["id"],
            actor,
            version_id=existing_fp["version_id"],
            upload_id=existing_fp["upload_id"],
            payload=updated_payload,
        )
        return {
            "fp_version_id": existing_fp["id"],
            "version_id": scope["area_version_id"],
            "eco_num": scope["eco_num"],
            "stage": stage,
            "fp_ver": fp_ver_tag,
            "artifact_id": art["id"],
            "pack_id": body.pack_id,
            "artifact_type": "index",
            "activated": True,
            "deduplicated": art["deduplicated"],
            "pruned_count": prune_res["pruned_count"],
            "pruned_bytes": prune_res["pruned_bytes"],
            spec.payload_key: pack_summary,
        }


def ingest_floorplan_cell_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanCellPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["cell_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_cell_name_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanCellNamePackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["cell_name_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_pin_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanPinPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["pin_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_pmk_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanPmkPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["pmk_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_cts_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanCtsPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["cts_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_routing_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanRoutingPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["routing_pack"], db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_scan_pack(db: Any, settings: Any, raw_bytes: bytes, filename: str, body: FloorplanScanPackInput, actor: str) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_STANDARD_PACK_SPECS_BY_FAMILY["scan_pack"], db, settings, raw_bytes, filename, body, actor)
