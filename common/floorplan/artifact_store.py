"""Shared neutral persistence helpers for `di_design_artifact` and version-scope resolution.

Neutral module with no imports from ``oa.*`` or ``vwp_bridge.*`` so both server roles
can store design artifacts and resolve Design Atlas version scopes without cross-server imports.
Note: kept out of `common/floorplan/__init__.py` because local `vwp` CLI environments
do not install `psycopg`.
"""
from __future__ import annotations

from hashlib import sha256
import logging
import os
from typing import Any
from uuid import UUID

import psycopg
from psycopg import sql

from common.area_power.catalog import VWP_CATALOG_ACTOR, register_version, resolve_catalog
from common.area_power.errors import DomainError
from common.area_power.jsonutil import dumps
from common.db_crypto import (
    AAD_ARTIFACT_BYTES,
    AAD_THUMBNAIL_BYTES,
    encrypt_artifact_metadata,
    encrypt_blob,
    is_db_encryption_enabled,
    lookup_hmac,
)
from common.design_steps import (
    design_stages_match,
    is_vector_master_view_name,
    normalize_eco_stage,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    should_write_temp_fallback,
    temp_insert_artifact,
)

LOG = logging.getLogger("common.floorplan.artifact_store")
MAX_ARTIFACT_BYTES = 16 * 1024 * 1024


def get_pack_keep_archived() -> int | None:
    """Return how many superseded archived generations to keep (`0` = prune immediately; `None` = disable physical DELETE)."""
    raw = os.environ.get("FLOORPLAN_PACK_KEEP_ARCHIVED", "0").strip().lower()
    if not raw:
        return 0
    if raw in ("off", "all", "keep", "none", "false", "disabled"):
        return None
    try:
        val = int(raw)
    except ValueError:
        LOG.warning("Invalid FLOORPLAN_PACK_KEEP_ARCHIVED=%r; defaulting to 0.", raw)
        return 0
    return None if val < 0 else val


def _match_stage_area_upload(uploads: list[dict[str, Any]], stage: str | None) -> UUID | None:
    """Prefer the newest ready Area/Power upload whose design_stage matches `stage` (eco_num), else newest upload."""
    if not uploads:
        return None
    if stage:
        for row in uploads:
            contract = row.get("input_contract") or {}
            meta = contract.get("metadata") if isinstance(contract, dict) else None
            raw_stage = meta.get("design_stage") if isinstance(meta, dict) else None
            if raw_stage and design_stages_match(raw_stage, stage):
                return row["id"]
    return uploads[0]["id"]


def resolve_floorplan_scope(
    db: Any,
    *,
    project: str,
    block: str,
    version: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    source_namespace: str | None = None,
    register: bool = False,
    previous_version: str | None = None,
    previous_net_ver: str | None = None,
    previous_revision: str | None = None,
    previous_layout: str | None = None,
    previous_eco_num: str | None = None,
    previous_source_namespace: str | None = None,
    host_db_factory: Any = None,
    actor: str = VWP_CATALOG_ACTOR,
) -> dict[str, Any]:
    """Resolve (or register) the Design Atlas catalog version and match the best Area/Power upload."""
    if register:
        cat = register_version(
            db,
            project=project,
            block=block,
            net_ver=net_ver or "",
            revision=revision or "",
            eco_num=eco_num or "",
            layout=layout,
            source_namespace=source_namespace,
            previous_version=previous_version,
            previous_net_ver=previous_net_ver,
            previous_revision=previous_revision,
            previous_layout=previous_layout,
            previous_eco_num=previous_eco_num,
            previous_source_namespace=previous_source_namespace,
            host_db_factory=host_db_factory,
            actor=actor,
        )
    else:
        cat = resolve_catalog(
            db,
            project=project,
            block=block,
            version=version,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            source_namespace=source_namespace,
            host_db_factory=host_db_factory,
        )

    area_project_id = UUID(str(cat["project_id"]))
    area_block_id = UUID(str(cat["block_id"]))
    area_version_id = UUID(str(cat["version_id"]))
    proj_meta = cat.get("project") or {}
    blk_meta = cat.get("block") or {}
    ver_meta = cat.get("version") or {}

    native_project_id = str(proj_meta.get("native_id") or area_project_id)
    native_block_id = str(blk_meta.get("native_id") or area_block_id)
    native_version_id = str(ver_meta.get("native_id") or area_version_id)
    resolved_eco_num = ver_meta.get("eco_num") or eco_num
    stage_key = normalize_eco_stage(resolved_eco_num)

    area_upload_id: UUID | None = None
    with db.connect() as conn:
        ups = db.uploads(
            conn,
            project_id=area_project_id,
            block_id=area_block_id,
            version_id=area_version_id,
            state="ready",
            limit=50,
        )
        area_upload_id = _match_stage_area_upload(ups, stage_key)

    return {
        "native_project_id": native_project_id,
        "native_block_id": native_block_id,
        "native_version_id": native_version_id,
        "area_project_id": area_project_id,
        "area_block_id": area_block_id,
        "area_version_id": area_version_id,
        "area_upload_id": area_upload_id,
        "net_ver": ver_meta.get("net_ver") or net_ver,
        "revision": ver_meta.get("revision") or revision,
        "layout": ver_meta.get("layout") or layout,
        "eco_num": resolved_eco_num,
        "source_namespace": ver_meta.get("source_namespace") or source_namespace,
        "previous_area_version_id": ver_meta.get("previous_version_id"),
        "stage": stage_key,
    }


def _prune_archived_vector_masters(
    conn: Any,
    schema: str,
    *,
    project_id: str,
    block_id: str,
    version_tag: str,
    stage_db: str,
    view_name: str,
    keep_id: UUID,
    keep_archived: int | None = None,
) -> dict[str, int]:
    """Physically delete superseded archived `vector_master` rows beyond `keep_archived`."""
    effective_keep = get_pack_keep_archived() if keep_archived is None else keep_archived
    if effective_keep is None or effective_keep < 0:
        return {"pruned_count": 0, "pruned_bytes": 0}
    tbl = sql.Identifier(schema, "di_design_artifact")
    try:
        with conn.transaction():
            if effective_keep == 0:
                rows = conn.execute(
                    sql.SQL(
                        "DELETE FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                        "AND COALESCE(design_stage,'')=%s AND artifact_kind='floorplan' "
                        "AND view_name=%s AND state='archived' AND id <> %s "
                        "RETURNING byte_length"
                    ).format(tbl),
                    (project_id, block_id, version_tag, stage_db, view_name, keep_id),
                ).fetchall()
            else:
                rows = conn.execute(
                    sql.SQL(
                        "WITH doomed AS ("
                        "  SELECT id FROM {} "
                        "  WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                        "  AND COALESCE(design_stage,'')=%s AND artifact_kind='floorplan' "
                        "  AND view_name=%s AND state='archived' AND id <> %s "
                        "  ORDER BY updated_at DESC, created_at DESC, id DESC "
                        "  OFFSET %s"
                        ") "
                        "DELETE FROM {} a USING doomed d WHERE a.id = d.id "
                        "RETURNING a.byte_length"
                    ).format(tbl, tbl),
                    (project_id, block_id, version_tag, stage_db, view_name, keep_id, effective_keep),
                ).fetchall()
            return {
                "pruned_count": len(rows),
                "pruned_bytes": sum(int(r["byte_length"] or 0) for r in rows),
            }
    except psycopg.errors.InsufficientPrivilege as exc:
        LOG.warning("Skipped pruning archived vector_master rows: %s", type(exc).__name__)
        return {"pruned_count": 0, "pruned_bytes": 0}


def insert_design_artifact_row(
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
    # [TEMP_ARTIFACT_FALLBACK] Route to di_area_power_tracking_record when di_design_artifact is not provisioned yet.
    tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    if should_write_temp_fallback(bool(tbl_exists_row and tbl_exists_row["ok"])):
        return temp_insert_artifact(
            conn,
            schema,
            artifact_id=artifact_id,
            project_id=project_id,
            block_id=block_id,
            fp_ver=fp_ver,
            version_id=version_id,
            design_stage=design_stage,
            tool_name=tool_name,
            net_ver=net_ver,
            revision=revision,
            eco_num=eco_num,
            layout=layout,
            area_project_id=area_project_id,
            area_block_id=area_block_id,
            area_version_id=area_version_id,
            area_upload_id=area_upload_id,
            artifact_kind=artifact_kind,
            view_name=view_name,
            title=title,
            caption=caption,
            metadata=metadata,
            original_filename=original_filename,
            mime_type=mime_type,
            width_px=width_px,
            height_px=height_px,
            artifact_bytes=artifact_bytes,
            thumbnail_bytes=thumbnail_bytes,
            uploaded_by=uploaded_by,
        )

    plain_sha_hex = sha256(artifact_bytes).hexdigest()
    plain_len = len(artifact_bytes)
    enc_on = is_db_encryption_enabled()
    stored_bytes = (
        encrypt_blob(
            artifact_bytes,
            aad=AAD_ARTIFACT_BYTES,
            deterministic_scope=f"{project_id}|{block_id}|{artifact_kind}|{view_name}",
        )
        if enc_on
        else artifact_bytes
    )
    if len(stored_bytes) > MAX_ARTIFACT_BYTES:
        raise DomainError("Encrypted artifact exceeds 16 MiB storage cap.", code="file_too_large", status_code=413)
    stored_thumb = (
        encrypt_blob(thumbnail_bytes, aad=AAD_THUMBNAIL_BYTES)
        if (enc_on and thumbnail_bytes is not None)
        else thumbnail_bytes
    )
    if stored_thumb is not None and len(stored_thumb) > 262_144:
        stored_thumb = None
    digest_bytes = sha256(stored_bytes).digest()
    plain_hmac = lookup_hmac(f"art:{project_id}:{block_id}", plain_sha_hex) if enc_on else None
    meta_to_store: dict[str, Any] = dict(metadata) if isinstance(metadata, dict) else {}
    if enc_on and meta_to_store.get("artifact_type") in ("part", "index"):
        meta_to_store["plain_sha256"] = plain_sha_hex
        meta_to_store["plain_byte_length"] = plain_len
    stored_meta = encrypt_artifact_metadata(meta_to_store, plain_hmac=plain_hmac) if enc_on else metadata

    version_tag = (version_id or "").strip() or (f"fp:{fp_ver}" if fp_ver else "")
    stage_val = (design_stage or "").strip() or None
    tool_val = (tool_name or "").strip() or None
    tbl = sql.Identifier(schema, "di_design_artifact")
    is_master = is_vector_master_view_name(view_name, stage_val) and artifact_kind == "floorplan"

    # Check existing active duplicate scoped by (project_id, block_id, version_id, design_stage, artifact_kind, view_name, sha256)
    existing = conn.execute(
        sql.SQL(
            "SELECT id, sha256, byte_length, metadata, created_at FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
            "AND COALESCE(view_name,'')=%s AND sha256=%s AND state='active' LIMIT 1"
        ).format(tbl),
        (project_id, block_id, version_tag, stage_val or "", artifact_kind, view_name, digest_bytes),
    ).fetchone()
    if existing:
        if is_master:
            _prune_archived_vector_masters(
                conn,
                schema,
                project_id=project_id,
                block_id=block_id,
                version_tag=version_tag,
                stage_db=stage_val or "",
                view_name=view_name,
                keep_id=existing["id"],
            )
        ex_meta = existing.get("metadata") or {}
        return {
            "id": existing["id"],
            "deduplicated": True,
            "byte_length": int(ex_meta.get("plain_byte_length") or plain_len),
        }

    # Archive superseded vector_master for the same version + step + view_name when re-uploading an updated scene
    if is_master:
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=GREATEST(CURRENT_TIMESTAMP, created_at) "
                "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
                "AND COALESCE(design_stage,'')=%s AND artifact_kind='floorplan' "
                "AND view_name=%s AND state='active'"
            ).format(tbl),
            (project_id, block_id, version_tag, stage_val or "", view_name),
        )

    conn.execute(
        sql.SQL(
            "INSERT INTO {} ("
            "id, project_id, block_id, version_id, net_ver, revision, eco_num, layout, "
            "area_project_id, area_block_id, area_version_id, area_snapshot_id, area_upload_id, "
            "artifact_kind, design_stage, tool_name, view_name, title, caption, tags, metadata, "
            "original_filename, mime_type, width_px, height_px, sha256, byte_length, "
            "artifact_bytes, thumbnail_bytes, state, uploaded_by"
            ") VALUES ("
            "%s, %s, %s, %s, %s, %s, %s, %s, "
            "%s, %s, %s, NULL, %s, "
            "%s, %s, %s, %s, %s, %s, '[]'::jsonb, %s::jsonb, "
            "%s, %s, %s, %s, %s, %s, "
            "%s, %s, 'active', %s"
            ")"
        ).format(tbl),
        (
            artifact_id, project_id, block_id, version_tag or None, net_ver, revision, eco_num, layout,
            area_project_id, area_block_id, area_version_id, area_upload_id,
            artifact_kind, stage_val, tool_val, view_name, title or None, caption or None, dumps(stored_meta),
            original_filename, mime_type, width_px, height_px, digest_bytes, len(stored_bytes),
            stored_bytes, stored_thumb, uploaded_by,
        ),
    )
    if is_master:
        _prune_archived_vector_masters(
            conn,
            schema,
            project_id=project_id,
            block_id=block_id,
            version_tag=version_tag,
            stage_db=stage_val or "",
            view_name=view_name,
            keep_id=artifact_id,
        )
    return {"id": artifact_id, "deduplicated": False, "byte_length": plain_len}


__all__ = [
    "_match_stage_area_upload",
    "_prune_archived_vector_masters",
    "get_pack_keep_archived",
    "insert_design_artifact_row",
    "resolve_floorplan_scope",
]
