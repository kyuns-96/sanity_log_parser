"""VWP-bridge Floorplan ingestion into di_design_artifact + di_area_power_tracking_record.

Unified version identity:
- Uses the exact same Design Atlas catalog identity (`NET_VER + Revision + layout + eco_num`) as Sanity & Area/Power,
  with NO separate `step` axis: `eco_num` directly identifies both PnR stages (`syn`, `place`, `cts`, `psyn`, `route`,
  `route_opt`, `chip_finish`) and post-`chip_finish` ECOs (`eco00`..`eco99` or any company `eco_num`).
- Stores each catalog version's Floorplan snapshot under `di_design_artifact.version_id = <WS_VERSION key>`,
  `eco_num = <eco_num>`, `design_stage = normalize_eco_stage(eco_num)` with an independent tracking record per
  `(project, block, version)`.
- Strictly blocks raw DEF/LEF files and persists only validated SVG/image/anonymized-pack artifacts + Scene metadata.
"""
from __future__ import annotations

import argparse
from hashlib import sha256
import logging
import os
from typing import Any, Literal, Sequence
from uuid import UUID, uuid4

import psycopg
from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.design_steps import (
    compute_scene_step_kpi,
    design_stages_match,
    format_catalog_fp_ver,
    format_version_label,
    is_vector_master_view_name,
    normalize_eco_stage,
)
from common.floorplan import (
    ARTIFACT_TYPE_INDEX,
    ARTIFACT_TYPE_PART,
    CAS_VERSION_SENTINEL,
    CELL_NAME_ARTIFACT_TYPE_INDEX,
    CELL_NAME_ARTIFACT_TYPE_PART,
    CELL_NAME_PACK_FORMAT_VERSION,
    CELL_PACK_FORMAT_VERSION,
    CTS_ARTIFACT_TYPE_INDEX,
    CTS_ARTIFACT_TYPE_PART,
    CTS_PACK_FORMAT_VERSION,
    CasChunkWriteItem,
    FloorplanScene,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_PACK_FORMAT_VERSION,
    PIN_ARTIFACT_TYPE_INDEX,
    PIN_ARTIFACT_TYPE_PART,
    PIN_PACK_FORMAT_VERSION,
    ROUTING_ARTIFACT_TYPE_INDEX,
    ROUTING_ARTIFACT_TYPE_PART,
    ROUTING_PACK_FORMAT_VERSION,
    decode_cell_name_index_artifact,
    decode_cts_index_artifact,
    decode_index_artifact,
    decode_net_route_index_artifact,
    decode_pin_index_artifact,
    decode_routing_index_artifact,
    find_existing_cas_chunks,
    prune_unreferenced_cas_chunks,
    put_cas_chunks_batch,
    reject_raw_def_or_lef,
    render_scene_png,
    unpack_cas_chunk_batch,
    unpack_cell_name_frame,
    unpack_cts_frame,
    unpack_frame_ex,
    unpack_net_route_frame,
    unpack_pin_frame,
    unpack_routing_frame,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    TEMP_RECORD_TYPE,
    is_temp_fallback_enabled,
    should_write_temp_fallback,
    temp_archive_previous_cell_name_packs,
    temp_archive_previous_cell_packs,
    temp_archive_previous_cts_packs,
    temp_archive_previous_net_route_packs,
    temp_archive_previous_pin_packs,
    temp_archive_previous_routing_packs,
    temp_find_reusable_pack_part,
    temp_get_artifact,
    temp_insert_artifact,
    temp_list_cell_name_pack_parts,
    temp_list_cell_pack_parts,
    temp_list_cts_pack_parts,
    temp_list_pin_pack_parts,
    temp_list_routing_pack_parts,
)
from .catalog import register_version, resolve_catalog

LOG = logging.getLogger("vwp_bridge.area_power.floorplan_ingest")

ALLOWED_ARTIFACT_KINDS = (
    "floorplan", "placement", "congestion", "clock_tree", "routing",
    "power_map", "ir_drop", "timing_map", "density_map", "drc_map", "screenshot", "other",
)
ALLOWED_MIMES = ("image/svg+xml", "image/png", "image/webp", "image/jpeg", "application/pdf")
MAX_ARTIFACT_BYTES = 16 * 1024 * 1024


class _VersionScopeBase(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, max_length=200)
    net_ver: str | None = Field(default=None, max_length=1000)
    revision: str | None = Field(default=None, max_length=1000)
    layout: Literal["PRE", "POST"] | None = None
    eco_num: str | None = Field(default=None, max_length=100)
    source_namespace: str | None = Field(default=None, max_length=1000)
    tool_name: str | None = Field(default=None, max_length=64)

    @field_validator("tool_name")
    @classmethod
    def _clean_tool(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
            raise ValueError("tool_name must contain only printable characters.")
        return cleaned

    @model_validator(mode="after")
    def _validate_version_selector(self) -> "_VersionScopeBase":
        if not (self.version and self.version.strip()) and not (self.net_ver and self.net_ver.strip()):
            raise ValueError("Provide --net-ver (with --revision and --eco-num) or --version to identify the target catalog version.")
        return self


class FloorplanIngestInput(_VersionScopeBase):
    scope_kind: Literal["top", "subblock"] = "subblock"
    title: str = Field(default="", max_length=240)
    register_version: bool = False
    previous_version: str | None = Field(default=None, max_length=200)
    previous_net_ver: str | None = Field(default=None, max_length=1000)
    previous_revision: str | None = Field(default=None, max_length=1000)
    previous_layout: Literal["PRE", "POST"] | None = None
    previous_eco_num: str | None = Field(default=None, max_length=100)
    previous_source_namespace: str | None = Field(default=None, max_length=1000)
    scene: FloorplanScene

    @model_validator(mode="after")
    def _validate_registration_fields(self) -> "FloorplanIngestInput":
        has_prev = any(
            v is not None
            for v in (
                self.previous_version,
                self.previous_net_ver,
                self.previous_revision,
                self.previous_layout,
                self.previous_eco_num,
                self.previous_source_namespace,
            )
        )
        if self.register_version:
            if self.version:
                raise ValueError("Version registration uses net_ver, revision, and eco_num, not version.")
            if not (self.net_ver and self.net_ver.strip()) or not (self.revision and self.revision.strip()) or not (self.eco_num and self.eco_num.strip()):
                raise ValueError("register_version requires net_ver, revision, and eco_num.")
        elif has_prev:
            raise ValueError("previous_* lineage fields require register_version=True.")
        return self


class FloorplanAttachmentInput(_VersionScopeBase):
    artifact_kind: str = Field(default="screenshot")
    view_name: str = Field(min_length=1, max_length=120)
    mime_type: str = Field(default="image/png")
    title: str = Field(default="", max_length=240)
    caption: str = Field(default="", max_length=1000)


class FloorplanCellPackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1, 2] = CELL_PACK_FORMAT_VERSION


def is_cell_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_CELL_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanCellNamePackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = CELL_NAME_PACK_FORMAT_VERSION


def is_cell_name_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_CELL_NAME_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanPinPackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = PIN_PACK_FORMAT_VERSION


def is_pin_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_PIN_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanCtsPackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = CTS_PACK_FORMAT_VERSION


def is_cts_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_CTS_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanRoutingPackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = ROUTING_PACK_FORMAT_VERSION


def is_routing_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_ROUTING_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanCasMissingInput(_VersionScopeBase):
    pack_family: Literal["net_route", "cell_pack", "cell_name_pack", "cts_pack", "routing_pack"] = "net_route"
    sha256s: list[str] = Field(default_factory=list, max_length=100_000)


class FloorplanCasBatchInput(_VersionScopeBase):
    pack_family: Literal["net_route", "cell_pack", "cell_name_pack", "cts_pack", "routing_pack"] = "net_route"


class FloorplanNetRoutePackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    chunk_count: int = Field(ge=0, le=100_000)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = NET_ROUTE_PACK_FORMAT_VERSION


def is_net_route_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_NET_ROUTE_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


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


def _version_record_dedupe_key(area_project_id: UUID, area_block_id: UUID, area_version_id: UUID) -> bytes:
    return digest(["fp_ver_scope", str(area_project_id), str(area_block_id), str(area_version_id)])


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

    digest_bytes = sha256(artifact_bytes).digest()
    version_tag = (version_id or "").strip() or (f"fp:{fp_ver}" if fp_ver else "")
    stage_val = (design_stage or "").strip() or None
    tool_val = (tool_name or "").strip() or None
    tbl = sql.Identifier(schema, "di_design_artifact")
    is_master = is_vector_master_view_name(view_name, stage_val) and artifact_kind == "floorplan"

    # Check existing active duplicate scoped by (project_id, block_id, version_id, design_stage, artifact_kind, view_name, sha256)
    existing = conn.execute(
        sql.SQL(
            "SELECT id, sha256, byte_length, created_at FROM {} "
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
        return {"id": existing["id"], "deduplicated": True, "byte_length": existing["byte_length"]}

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
            artifact_kind, stage_val, tool_val, view_name, title or None, caption or None, dumps(metadata),
            original_filename, mime_type, width_px, height_px, digest_bytes, len(artifact_bytes),
            artifact_bytes, thumbnail_bytes, uploaded_by,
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
    return {"id": artifact_id, "deduplicated": False, "byte_length": len(artifact_bytes)}


def ingest_floorplan(
    db: Any,
    settings: Any,
    svg_bytes: bytes,
    filename: str,
    body: FloorplanIngestInput,
    actor: str,
) -> dict[str, Any]:
    reject_raw_def_or_lef(svg_bytes, filename)
    if not svg_bytes or len(svg_bytes) > MAX_ARTIFACT_BYTES:
        raise DomainError("Floorplan SVG size must be between 1 byte and 16 MiB.", code="file_too_large", status_code=413)
    if not svg_bytes.lstrip().startswith((b"<svg", b"<?xml")):
        raise DomainError("Master floorplan artifact must be valid SVG XML.", code="invalid_svg", status_code=422)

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
        register=body.register_version,
        previous_version=body.previous_version,
        previous_net_ver=body.previous_net_ver,
        previous_revision=body.previous_revision,
        previous_layout=body.previous_layout,
        previous_eco_num=body.previous_eco_num,
        previous_source_namespace=body.previous_source_namespace,
    )
    stage = scope["stage"]
    version_label = format_version_label(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )
    master_view_name = "vector_master"

    thumb_png = render_scene_png(body.scene, mode="overview", max_dim=360)
    if len(thumb_png) > 262144:
        thumb_png = None  # type: ignore[assignment]

    artifact_id = uuid4()
    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    scene_payload = body.scene.model_dump(mode="python")
    scene_payload.update(
        fp_ver=fp_ver_tag,
        design_stage=stage,
        tool_name=body.tool_name,
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        art = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=artifact_id,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=scope["native_version_id"],
            design_stage=stage,
            tool_name=body.tool_name,
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind="floorplan",
            view_name=master_view_name,
            title=body.title or f"{body.scene.design_name} ({version_label or fp_ver_tag})",
            caption="",
            metadata=scene_payload,
            original_filename=filename,
            mime_type="image/svg+xml",
            width_px=1600,
            height_px=1200,
            artifact_bytes=svg_bytes,
            thumbnail_bytes=thumb_png,
            uploaded_by=actor,
        )
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        existing_cp = (existing_fp["payload"] or {}).get("cell_pack") if (existing_fp and art["deduplicated"]) else None
        existing_cnp = (existing_fp["payload"] or {}).get("cell_name_pack") if (existing_fp and art["deduplicated"]) else None
        existing_pp = (existing_fp["payload"] or {}).get("pin_pack") if (existing_fp and art["deduplicated"]) else None
        existing_cts = (existing_fp["payload"] or {}).get("cts_pack") if (existing_fp and art["deduplicated"]) else None
        existing_rtg = (existing_fp["payload"] or {}).get("routing_pack") if (existing_fp and art["deduplicated"]) else None
        existing_nrp = (existing_fp["payload"] or {}).get("net_route_pack") if (existing_fp and art["deduplicated"]) else None
        step_kpi = compute_scene_step_kpi(scene_payload, cell_pack=existing_cp, cts_pack=existing_cts)
        if isinstance(existing_cnp, dict):
            step_kpi.update(
                has_cell_name_pack=True,
                cell_ff_count=int(existing_cnp.get("ff_count") or 0),
                cell_lat_count=int(existing_cnp.get("lat_count") or 0),
                cell_name_pack_total_bytes=int(existing_cnp.get("total_bytes") or 0),
            )
        if isinstance(existing_pp, dict):
            step_kpi.update(
                has_pin_pack=True,
                pin_pack_template_count=int(existing_pp.get("template_count") or 0),
                pin_pack_total_bytes=int(existing_pp.get("total_bytes") or 0),
            )
        if isinstance(existing_rtg, dict):
            step_kpi.update(
                has_routing_pack=True,
                routing_peak_pct=int(existing_rtg.get("peak_pct") or 0),
                routing_mean_pct=float(existing_rtg.get("mean_pct") or 0.0),
                routing_hotspot_bins=int(existing_rtg.get("hotspot_bins") or 0),
                routing_overflow_bins=int(existing_rtg.get("overflow_bins") or 0),
            )
        rec_payload = {
            "fp_ver": fp_ver_tag,
            "prev_fp_ver": None,
            "step": stage,
            "design_stage": stage,
            "tool_name": body.tool_name,
            "scope_kind": body.scope_kind,
            "title": body.title or f"{body.scene.design_name} · {version_label or fp_ver_tag}",
            "design_name": body.scene.design_name,
            "native_project_id": scope["native_project_id"],
            "native_block_id": scope["native_block_id"],
            "native_version_id": scope["native_version_id"],
            "artifact_version_id": scope["native_version_id"],
            "master_view_name": master_view_name,
            "master_artifact_id": str(art["id"]),
            "net_ver": scope["net_ver"],
            "revision": scope["revision"],
            "layout": scope["layout"],
            "eco_num": scope["eco_num"],
            "source_namespace": scope["source_namespace"],
            "area_version_id": str(scope["area_version_id"]),
            "previous_area_version_id": str(scope["previous_area_version_id"]) if scope["previous_area_version_id"] else None,
            "linked_net_ver": scope["net_ver"],
            "linked_revision": scope["revision"],
            "linked_layout": scope["layout"],
            "linked_eco_num": scope["eco_num"],
            "linked_area_version_id": str(scope["area_version_id"]),
            "linked_area_upload_id": str(scope["area_upload_id"]) if scope["area_upload_id"] else None,
            "stats": body.scene.stats,
            "bist_summary": [b.model_dump(mode="python") for b in body.scene.bist_summary],
            "cell_pack": existing_cp,
            "cell_name_pack": existing_cnp,
            "pin_pack": existing_pp,
            "cts_pack": existing_cts,
            "routing_pack": existing_rtg,
            "net_route_pack": existing_nrp,
            "step_kpi": step_kpi,
        }
        if existing_fp is not None:
            saved_fp = db.update_record(
                conn, existing_fp["id"], actor,
                version_id=scope["area_version_id"],
                upload_id=scope["area_upload_id"],
                payload=rec_payload,
            )
        else:
            saved_fp = db.insert_record(
                conn, "fp_version", rec_payload, actor,
                state="active",
                project_id=scope["area_project_id"],
                block_id=scope["area_block_id"],
                version_id=scope["area_version_id"],
                upload_id=scope["area_upload_id"],
                dedupe_key=fp_key,
            )

    return {
        "fp_version_id": saved_fp["id"],
        "version_id": scope["area_version_id"],
        "native_version_id": scope["native_version_id"],
        "net_ver": scope["net_ver"],
        "revision": scope["revision"],
        "layout": scope["layout"],
        "eco_num": scope["eco_num"],
        "stage": stage,
        "fp_ver": fp_ver_tag,
        "artifact_id": art["id"],
        "deduplicated": art["deduplicated"],
        "linked_area_upload_id": scope["area_upload_id"],
        "step_kpi": step_kpi,
    }


def ingest_floorplan_attachment(
    db: Any,
    settings: Any,
    img_bytes: bytes,
    filename: str,
    body: FloorplanAttachmentInput,
    actor: str,
) -> dict[str, Any]:
    reject_raw_def_or_lef(img_bytes, filename)
    if body.artifact_kind not in ALLOWED_ARTIFACT_KINDS:
        raise DomainError("Unsupported artifact_kind.", code="invalid_kind", status_code=422)
    if body.mime_type not in ALLOWED_MIMES:
        raise DomainError("Unsupported mime_type.", code="invalid_mime", status_code=422)
    if not img_bytes or len(img_bytes) > MAX_ARTIFACT_BYTES:
        raise DomainError("Attachment size must be between 1 byte and 16 MiB.", code="file_too_large", status_code=413)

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
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )
    stored_view_name = body.view_name.strip()
    artifact_id = uuid4()
    with db.connect() as conn:
        art = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=artifact_id,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=scope["native_version_id"],
            design_stage=stage,
            tool_name=body.tool_name,
            net_ver=scope["net_ver"],
            revision=scope["revision"],
            eco_num=scope["eco_num"],
            layout=scope["layout"],
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind=body.artifact_kind,
            view_name=stored_view_name,
            title=body.title or body.view_name,
            caption=body.caption,
            metadata={
                "fp_ver": fp_ver_tag,
                "design_stage": stage,
                "logical_view_name": body.view_name,
            },
            original_filename=filename,
            mime_type=body.mime_type,
            width_px=None,
            height_px=None,
            artifact_bytes=img_bytes,
            thumbnail_bytes=img_bytes if (body.mime_type in ("image/png", "image/webp", "image/jpeg") and len(img_bytes) <= 262144) else None,
            uploaded_by=actor,
        )
    return {
        "artifact_id": art["id"],
        "version_id": scope["area_version_id"],
        "eco_num": scope["eco_num"],
        "stage": stage,
        "fp_ver": fp_ver_tag,
        "view_name": body.view_name,
        "deduplicated": art["deduplicated"],
    }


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
        # `temp_insert_artifact` already reactivates archived rows matching `dedupe_key`.
        return None
    tbl = sql.Identifier(schema, "di_design_artifact")
    active = conn.execute(
        sql.SQL(
            "SELECT id, byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
            "AND COALESCE(view_name,'')=%s AND sha256=%s AND state='active' LIMIT 1"
        ).format(tbl),
        (native_project_id, native_block_id, version_tag, stage_db, artifact_kind, view_name, digest_bytes),
    ).fetchone()
    if active:
        return {"id": active["id"], "deduplicated": True, "byte_length": int(active["byte_length"])}

    archived = conn.execute(
        sql.SQL(
            "SELECT id, byte_length FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND COALESCE(design_stage,'')=%s AND artifact_kind=%s "
            "AND COALESCE(view_name,'')=%s AND sha256=%s AND state='archived' "
            "ORDER BY updated_at DESC, created_at DESC LIMIT 1 FOR UPDATE"
        ).format(tbl),
        (native_project_id, native_block_id, version_tag, stage_db, artifact_kind, view_name, digest_bytes),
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
    """Resolve every part referenced by `index_parts` from active rows (preferring `pack_id`, else SHA-matched reuse)."""
    temp_listers = {
        "cell_pack": temp_list_cell_pack_parts,
        "cell_name_pack": temp_list_cell_name_pack_parts,
        "pin_pack": temp_list_pin_pack_parts,
        "cts_pack": temp_list_cts_pack_parts,
        "routing_pack": temp_list_routing_pack_parts,
    }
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
            raw_rows.append({
                "id": pr["id"],
                "pack_id": str(pm.get("pack_id") or ""),
                "part_no": int(pm.get("part_no", -1)),
                "sha256_hex": bytes(pr["sha256"]).hex(),
                "byte_length": int(pr["byte_length"]),
            })
    else:
        raw_rows = temp_listers[pack_prefix](
            conn,
            schema,
            native_project_id=native_project_id,
            native_block_id=native_block_id,
            version_tag=version_tag,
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

    resolved: dict[int, dict[str, Any]] = {}
    for pref in index_parts:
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
            # Transfer reused part ownership to the newly activated pack_id so archived generations stay atomic.
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET metadata = jsonb_set(metadata, '{{pack_id}}', to_jsonb(%s::text), true), "
                    "updated_at = GREATEST(CURRENT_TIMESTAMP, created_at) "
                    "WHERE id = ANY(%s) AND state='active' "
                    "AND metadata->>'artifact_type'='part' "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (keep_pack_id, unique_keep_ids, keep_pack_id),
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
                    def _arch_where(prefix: str = "") -> str:
                        return (
                            f"{prefix}project_id=%s AND {prefix}block_id=%s AND COALESCE({prefix}version_id,'')=%s "
                            f"AND COALESCE({prefix}design_stage,'')=%s AND {prefix}artifact_kind=%s AND {prefix}state='archived' "
                            f"AND ({prefix}view_name LIKE %s OR {prefix}view_name LIKE %s)"
                            + (f" AND NOT ({prefix}id = ANY(%s))" if unique_keep_ids else "")
                        )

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

                    if effective_keep == 0:
                        rows = conn.execute(
                            sql.SQL("DELETE FROM {} WHERE " + _arch_where() + " RETURNING byte_length").format(tbl),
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
                                "  FROM {} WHERE " + _arch_where() + " "
                                "  GROUP BY 1 "
                                "  ORDER BY idx_updated DESC NULLS LAST, last_updated DESC, last_created DESC, pack_key DESC "
                                "  OFFSET %s"
                                ") "
                                "DELETE FROM {} a USING archived_packs p "
                                "WHERE " + _arch_where("a.") + " "
                                "AND COALESCE(NULLIF(a.metadata->>'pack_id', ''), a.id::text) = p.pack_key "
                                "RETURNING a.byte_length"
                            ).format(tbl, tbl),
                            tuple(base_params) + (effective_keep,) + tuple(base_params),
                        ).fetchall()
                    pruned_count += len(rows)
                    pruned_bytes += sum(int(r["byte_length"] or 0) for r in rows)
            except psycopg.errors.InsufficientPrivilege as exc:
                LOG.warning("Skipped pruning archived %s rows in di_design_artifact: %s", pack_prefix, type(exc).__name__)

    temp_archivers = {
        "cell_pack": temp_archive_previous_cell_packs,
        "cell_name_pack": temp_archive_previous_cell_name_packs,
        "pin_pack": temp_archive_previous_pin_packs,
        "cts_pack": temp_archive_previous_cts_packs,
        "routing_pack": temp_archive_previous_routing_packs,
        "net_route_pack": temp_archive_previous_net_route_packs,
    }
    temp_res = temp_archivers[pack_prefix](
        conn,
        schema,
        native_project_id=native_project_id,
        native_block_id=native_block_id,
        version_tag=version_tag,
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


def ingest_floorplan_cell_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCellPackInput,
    actor: str,
) -> dict[str, Any]:
    if not is_cell_pack_enabled():
        raise DomainError("Floorplan cell pack ingestion is disabled.", code="cell_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    frame_ver, frame_type, _ = unpack_frame_ex(raw_bytes)
    if frame_ver != body.format_version:
        raise DomainError("Cell pack binary format_version does not match metadata.", code="invalid_cell_pack", status_code=422)
    expected_frame_type = ARTIFACT_TYPE_PART if body.artifact_type == "part" else ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("Cell pack binary artifact_type does not match metadata.", code="invalid_cell_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Cell pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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
            raise DomainError("Valid part_no (< part_count) is required for cell pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"cell_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("Cell pack index pack_id does not match metadata.", code="invalid_cell_pack", status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError("Cell pack index version label does not match resolved catalog version.", code="invalid_cell_pack", status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError("Cell pack index design_stage does not match resolved eco_num stage.", code="invalid_cell_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("Cell pack index part count does not match metadata.", code="invalid_cell_pack", status_code=422)
        view_name = f"cell_pack:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before cell pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind="placement",
                pack_prefix="cell_pack",
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
                title=f"Cell pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
                filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="placement",
            pack_prefix="cell_pack",
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code="cell_pack_incomplete",
            label="Cell pack",
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="placement",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
            title=f"Cell pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
        )

        # Activate index: archive superseded cell_pack artifacts (protecting reused parts) and prune archived rows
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
            artifact_kind="placement",
            pack_prefix="cell_pack",
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        cell_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "cell_count": parsed_index.totals.cell_count,
            "ff_count": parsed_index.totals.ff_count,
            "lat_count": parsed_index.totals.lat_count,
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
            "hier_depth": parsed_index.hier_depth,
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["cell_pack"] = cell_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_cell_pack=True,
            cell_pack_cell_count=int(cell_pack_summary["cell_count"]),
            cell_pack_total_bytes=int(cell_pack_summary["total_bytes"]),
        )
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
            "cell_pack": cell_pack_summary,
        }


def ingest_floorplan_cell_name_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCellNamePackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPNAME` v1 part or index artifact, activating atomically on index arrival."""
    if not is_cell_name_pack_enabled():
        raise DomainError("Floorplan cell name pack ingestion is disabled.", code="cell_name_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _ = unpack_cell_name_frame(raw_bytes)
    expected_frame_type = CELL_NAME_ARTIFACT_TYPE_PART if body.artifact_type == "part" else CELL_NAME_ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("Cell name pack binary artifact_type does not match metadata.", code="invalid_cell_name_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Cell name pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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
            raise DomainError("Valid part_no (< part_count) is required for cell name pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"cell_name_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_cell_name_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("Cell name pack index pack_id does not match metadata.", code="invalid_cell_name_pack", status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError("Cell name pack index version label does not match resolved catalog version.", code="invalid_cell_name_pack", status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError("Cell name pack index design_stage does not match resolved eco_num stage.", code="invalid_cell_name_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("Cell name pack index part count does not match metadata.", code="invalid_cell_name_pack", status_code=422)
        view_name = f"cell_name_pack:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before cell name pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind="placement",
                pack_prefix="cell_name_pack",
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
                title=f"Cell name pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
                filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="placement",
            pack_prefix="cell_name_pack",
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code="cell_name_pack_incomplete",
            label="Cell name pack",
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="placement",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
            title=f"Cell name pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="placement",
            pack_prefix="cell_name_pack",
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        cell_name_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "cell_count": parsed_index.totals.cell_count,
            "ff_count": parsed_index.totals.ff_count,
            "lat_count": parsed_index.totals.lat_count,
            "std_count": parsed_index.totals.std_count,
            "parent_count": parsed_index.totals.parent_count,
            "block_count": parsed_index.totals.block_count,
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["cell_name_pack"] = cell_name_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_cell_name_pack=True,
            cell_ff_count=int(cell_name_pack_summary["ff_count"]),
            cell_lat_count=int(cell_name_pack_summary["lat_count"]),
            cell_name_pack_total_bytes=int(cell_name_pack_summary["total_bytes"]),
        )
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
            "cell_name_pack": cell_name_pack_summary,
        }


def ingest_floorplan_pin_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanPinPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPPIN1` v1 part or index artifact, activating atomically on index arrival."""
    if not is_pin_pack_enabled():
        raise DomainError("Floorplan pin pack ingestion is disabled.", code="pin_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _ = unpack_pin_frame(raw_bytes)
    expected_frame_type = PIN_ARTIFACT_TYPE_PART if body.artifact_type == "part" else PIN_ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("Pin pack binary artifact_type does not match metadata.", code="invalid_pin_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Pin pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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
            raise DomainError("Valid part_no (< part_count) is required for pin pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"pin_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_pin_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("Pin pack index pack_id does not match metadata.", code="invalid_pin_pack", status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError("Pin pack index version label does not match resolved catalog version.", code="invalid_pin_pack", status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError("Pin pack index design_stage does not match resolved eco_num stage.", code="invalid_pin_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("Pin pack index part count does not match metadata.", code="invalid_pin_pack", status_code=422)
        view_name = f"pin_pack:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before pin pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind="placement",
                pack_prefix="pin_pack",
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
                title=f"Pin pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
                filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="placement",
            pack_prefix="pin_pack",
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code="pin_pack_incomplete",
            label="Pin pack",
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="placement",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="placement", view_name=view_name,
            title=f"Pin pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="placement",
            pack_prefix="pin_pack",
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        pin_pack_summary = {
            "pack_id": body.pack_id,
            "cell_pack_id": parsed_index.cell_pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "pin_layers": list(parsed_index.pin_layers),
            "template_count": parsed_index.totals.template_count,
            "pin_count": parsed_index.totals.pin_count,
            "rect_count": parsed_index.totals.rect_count,
            "poly_count": parsed_index.totals.poly_count,
            "std_cell_count": parsed_index.totals.std_cell_count,
            "mapped_cell_count": parsed_index.totals.mapped_cell_count,
            "macro_count": parsed_index.totals.macro_count,
            "mapped_macro_count": parsed_index.totals.mapped_macro_count,
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["pin_pack"] = pin_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_pin_pack=True,
            pin_pack_template_count=int(pin_pack_summary["template_count"]),
            pin_pack_total_bytes=int(pin_pack_summary["total_bytes"]),
        )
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
            "pin_pack": pin_pack_summary,
        }


def ingest_floorplan_cts_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCtsPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPCTS1` v1 part or index artifact, activating atomically on index arrival."""
    if not is_cts_pack_enabled():
        raise DomainError("Floorplan CTS pack ingestion is disabled.", code="cts_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _ = unpack_cts_frame(raw_bytes)
    expected_frame_type = CTS_ARTIFACT_TYPE_PART if body.artifact_type == "part" else CTS_ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("CTS pack binary artifact_type does not match metadata.", code="invalid_cts_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("CTS pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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
            raise DomainError("Valid part_no (< part_count) is required for CTS pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"cts_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_cts_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("CTS pack index pack_id does not match metadata.", code="invalid_cts_pack", status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError("CTS pack index version label does not match resolved catalog version.", code="invalid_cts_pack", status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError("CTS pack index design_stage does not match resolved eco_num stage.", code="invalid_cts_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("CTS pack index part count does not match metadata.", code="invalid_cts_pack", status_code=422)
        view_name = f"cts_pack:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before CTS pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind="clock_tree",
                pack_prefix="cts_pack",
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind="clock_tree", view_name=view_name,
                title=f"CTS pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
                filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="clock_tree",
            pack_prefix="cts_pack",
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code="cts_pack_incomplete",
            label="CTS pack",
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="clock_tree",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="clock_tree", view_name=view_name,
            title=f"CTS pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="clock_tree",
            pack_prefix="cts_pack",
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        cts_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "source_tool": parsed_index.source_tool,
            "routing_mode": parsed_index.routing_mode,
            "corner": parsed_index.corner,
            "clock_count": parsed_index.totals.clock_count,
            "bound_count": parsed_index.totals.bound_count,
            "node_count": parsed_index.totals.node_count,
            "sink_count": parsed_index.totals.sink_count,
            "route_seg_count": parsed_index.totals.route_seg_count,
            "max_depth": parsed_index.totals.max_depth,
            "global_worst_skew_ps": parsed_index.totals.global_worst_skew_ps,
            "out_of_bound_sinks": parsed_index.totals.out_of_bound_sinks,
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["cts_pack"] = cts_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_cts_pack=True,
            cts_clock_count=int(cts_pack_summary["clock_count"]),
            cts_node_count=int(cts_pack_summary["node_count"]),
            cts_sink_count=int(cts_pack_summary["sink_count"]),
            cts_max_depth=int(cts_pack_summary["max_depth"]),
            cts_worst_skew_ps=cts_pack_summary["global_worst_skew_ps"],
            cts_out_of_bound_sinks=int(cts_pack_summary["out_of_bound_sinks"]),
            cts_routing_mode=cts_pack_summary["routing_mode"],
        )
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
            "cts_pack": cts_pack_summary,
        }


def ingest_floorplan_routing_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanRoutingPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPRTG1` v1 part or index artifact, activating atomically on index arrival."""
    if not is_routing_pack_enabled():
        raise DomainError("Floorplan routing pack ingestion is disabled.", code="routing_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _ = unpack_routing_frame(raw_bytes)
    expected_frame_type = ROUTING_ARTIFACT_TYPE_PART if body.artifact_type == "part" else ROUTING_ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("Routing pack binary artifact_type does not match metadata.", code="invalid_routing_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Routing pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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
            raise DomainError("Valid part_no (< part_count) is required for routing pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"routing_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_routing_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("Routing pack index pack_id does not match metadata.", code="invalid_routing_pack", status_code=422)
        if parsed_index.fp_ver != fp_ver_tag:
            raise DomainError("Routing pack index version label does not match resolved catalog version.", code="invalid_routing_pack", status_code=422)
        if (parsed_index.design_stage or "") != stage_db:
            raise DomainError("Routing pack index design_stage does not match resolved eco_num stage.", code="invalid_routing_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("Routing pack index part count does not match metadata.", code="invalid_routing_pack", status_code=422)
        view_name = f"routing_pack:{body.pack_id}:index"

    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": body.artifact_type,
        "part_no": body.part_no,
        "part_count": body.part_count,
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before routing pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            reused = _find_reusable_pack_part(
                conn,
                schema,
                use_temp=use_temp,
                native_project_id=scope["native_project_id"],
                native_block_id=scope["native_block_id"],
                version_tag=version_tag,
                stage_db=stage_db,
                artifact_kind="routing",
                pack_prefix="routing_pack",
                digest_bytes=digest_bytes,
                sha256_hex=actual_sha,
                byte_length=len(raw_bytes),
                preferred_pack_id=body.pack_id,
                actor=actor,
            )
            art = reused if reused is not None else _insert_pack_artifact_row(
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind="routing", view_name=view_name,
                title=f"Routing density pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
                filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="routing",
            pack_prefix="routing_pack",
            pack_id=body.pack_id,
            index_parts=parsed_index.parts,
            incomplete_code="routing_pack_incomplete",
            label="Routing pack",
        )
        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="routing",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="routing", view_name=view_name,
            title=f"Routing density pack {body.artifact_type} ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            artifact_kind="routing",
            pack_prefix="routing_pack",
            keep_pack_id=body.pack_id,
            keep_ids=keep_ids,
            actor=actor,
        )

        routing_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "parts": [
                {
                    "part_no": pref.part_no,
                    "artifact_id": str(part_by_no[pref.part_no]["id"]),
                    "byte_length": pref.byte_length,
                }
                for pref in parsed_index.parts
            ],
            "source_tool": parsed_index.source_tool,
            "metric_kind": parsed_index.metric_kind,
            "grid_cols": parsed_index.grid_cols,
            "grid_rows": parsed_index.grid_rows,
            "bin_um_w": parsed_index.bin_um_w,
            "bin_um_h": parsed_index.bin_um_h,
            "layer_count": parsed_index.totals.layer_count,
            "metal_layer_count": parsed_index.totals.metal_layer_count,
            "total_segments": parsed_index.totals.total_segments,
            "peak_pct": parsed_index.totals.peak_pct,
            "mean_pct": parsed_index.totals.mean_pct,
            "p95_pct": parsed_index.totals.p95_pct,
            "hotspot_bins": parsed_index.totals.hotspot_bins,
            "overflow_bins": parsed_index.totals.overflow_bins,
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["routing_pack"] = routing_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_routing_pack=True,
            routing_peak_pct=int(routing_pack_summary["peak_pct"]),
            routing_mean_pct=float(routing_pack_summary["mean_pct"]),
            routing_hotspot_bins=int(routing_pack_summary["hotspot_bins"]),
            routing_overflow_bins=int(routing_pack_summary["overflow_bins"]),
        )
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
            "routing_pack": routing_pack_summary,
        }


def check_missing_floorplan_cas_chunks(
    db: Any,
    settings: Any,
    body: FloorplanCasMissingInput,
) -> dict[str, Any]:
    """Step 1 of 2-step CAS chunk upload: return which SHA-256 chunks are absent for `(project, block, pack_family)`."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)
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
    unique_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if s and len(s.strip()) == 64))
    with db.connect() as conn:
        backend, existing = find_existing_cas_chunks(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            sha256_hexes=unique_shas,
        )
    missing = [h for h in unique_shas if h not in existing]
    return {
        "backend": backend,
        "pack_family": body.pack_family,
        "total": len(unique_shas),
        "existing_count": len(existing),
        "missing_count": len(missing),
        "existing_sha256s": sorted(existing),
        "missing_sha256s": missing,
    }


def ingest_floorplan_cas_chunks_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCasBatchInput,
    actor: str,
) -> dict[str, Any]:
    """Step 2 of 2-step CAS chunk upload: validate & store a `DAFPBAT1` batch of missing chunks idempotently."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)
    reject_raw_def_or_lef(raw_bytes, filename)
    entries = unpack_cas_chunk_batch(raw_bytes)
    write_items: list[CasChunkWriteItem] = []
    for sha_hex, chunk_payload in entries:
        codec_code = 2
        if body.pack_family == "net_route":
            _, atype, codec_code, _ = unpack_net_route_frame(chunk_payload)
            if atype != NET_ROUTE_ARTIFACT_TYPE_CHUNK:
                raise DomainError(
                    "CAS net_route batch entry is not a DAFPNET1 chunk artifact.",
                    code="invalid_net_route_pack",
                    status_code=422,
                )
        write_items.append(
            CasChunkWriteItem(
                sha256_hex=sha_hex,
                chunk_bytes=chunk_payload,
                codec=codec_code,
                raw_byte_length=len(chunk_payload),
            )
        )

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
    with db.connect() as conn:
        res = put_cas_chunks_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            area_project_id=scope["area_project_id"],
            pack_family=body.pack_family,
            items=write_items,
            actor=actor,
        )
    return {
        "pack_family": body.pack_family,
        "chunk_count": len(write_items),
        **res,
    }


def ingest_floorplan_net_route_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanNetRoutePackInput,
    actor: str,
) -> dict[str, Any]:
    """Step 3: Validate and commit a `DAFPNET1` v1 index manifest after verifying all referenced CAS chunks exist."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _, _ = unpack_net_route_frame(raw_bytes)
    if frame_type != NET_ROUTE_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected DAFPNET1 index artifact.", code="invalid_net_route_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Net-route pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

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

    parsed_index = decode_net_route_index_artifact(raw_bytes)
    if parsed_index.pack_id != body.pack_id:
        raise DomainError("Net-route pack index pack_id does not match metadata.", code="invalid_net_route_pack", status_code=422)
    if parsed_index.fp_ver != fp_ver_tag:
        raise DomainError("Net-route pack index version label does not match resolved catalog version.", code="invalid_net_route_pack", status_code=422)
    if (parsed_index.design_stage or "") != stage_db:
        raise DomainError("Net-route pack index design_stage does not match resolved eco_num stage.", code="invalid_net_route_pack", status_code=422)
    if len(parsed_index.chunks) != body.chunk_count:
        raise DomainError("Net-route pack index chunk_count does not match metadata.", code="invalid_net_route_pack", status_code=422)

    view_name = f"net_route_pack:{body.pack_id}:index"
    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "artifact_type": "index",
        "chunk_count": len(parsed_index.chunks),
        "format_version": body.format_version,
        "sha256": actual_sha,
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before net-route pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        chunk_shas = [c.sha256 for c in parsed_index.chunks]
        cas_backend, existing_chunks = find_existing_cas_chunks(
            conn,
            schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family="net_route",
            sha256_hexes=chunk_shas,
        )
        missing_shas = [h for h in chunk_shas if h not in existing_chunks]
        if missing_shas:
            raise DomainError(
                f"Net-route pack is missing {len(missing_shas)} CAS chunk(s); upload missing chunks via /chunks/batch first.",
                code="net_route_pack_incomplete",
                status_code=409,
            )

        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="routing",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind="routing", view_name=view_name,
            title=f"Net route pack index ({fp_ver_tag})", metadata=art_meta,
            filename=filename, raw_bytes=raw_bytes, actor=actor,
        )

        # Archive superseded net_route_pack index rows for THIS version/stage (CAS chunks stay shared & GC-managed)
        prune_res = _archive_and_prune_superseded_packs(
            conn,
            schema,
            table_exists=table_exists,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="routing",
            pack_prefix="net_route_pack",
            keep_pack_id=body.pack_id,
            keep_ids=[art["id"]],
            actor=actor,
        )

        t = parsed_index.totals
        net_route_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "cas_backend": cas_backend,
            "source_tool": parsed_index.source_tool,
            "includes_clock_nets": parsed_index.includes_clock_nets,
            "metal_layers": parsed_index.metal_layers,
            "ndr_rule_count": len(parsed_index.ndr_rules),
            "chunk_count": t.chunk_count,
            "net_count": t.net_count,
            "segment_count": t.segment_count,
            "via_total_count": t.via_total_count,
            "via_exception_count": t.via_exception_count,
            "ndr_net_count": t.ndr_net_count,
            "taper_exception_count": t.taper_exception_count,
            "compressed_chunk_bytes": t.compressed_chunk_bytes,
            "uncompressed_chunk_bytes": t.uncompressed_chunk_bytes,
            "index_bytes": len(raw_bytes),
            "total_bytes": len(raw_bytes) + t.compressed_chunk_bytes,
            "total_wirelength_um": t.total_wirelength_um,
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["net_route_pack"] = net_route_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_net_route_pack=True,
            net_route_net_count=int(t.net_count),
            net_route_segment_count=int(t.segment_count),
            net_route_chunk_count=int(t.chunk_count),
        )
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
            "cas_backend": cas_backend,
            "artifact_type": "index",
            "activated": True,
            "deduplicated": art["deduplicated"],
            "pruned_count": prune_res["pruned_count"],
            "pruned_bytes": prune_res["pruned_bytes"],
            "net_route_pack": net_route_pack_summary,
        }


def _collect_referenced_fp_artifact_ids(conn: Any, schema: str) -> list[UUID]:
    """Collect every artifact UUID currently referenced by any non-archived `fp_version` record."""
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if not (tr_exists and tr_exists["ok"]):
        return []
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='fp_version' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    seen: set[UUID] = set()
    out: list[UUID] = []

    def _add(raw_id: Any) -> None:
        if not raw_id:
            return
        try:
            uid = UUID(str(raw_id))
        except (ValueError, TypeError):
            return
        if uid not in seen:
            seen.add(uid)
            out.append(uid)

    for row in rows:
        payload = row.get("payload") or {}
        if not isinstance(payload, dict):
            continue
        _add(payload.get("master_artifact_id"))
        for pack_key in ("cell_pack", "cell_name_pack", "pin_pack", "cts_pack", "routing_pack", "net_route_pack"):
            pk = payload.get(pack_key)
            if not isinstance(pk, dict):
                continue
            _add(pk.get("index_artifact_id"))
            for part in pk.get("parts") or ():
                if isinstance(part, dict):
                    _add(part.get("artifact_id"))
    return out


def _collect_referenced_cas_chunk_keys(conn: Any, schema: str) -> set[tuple[str, str, str, str]]:
    """Collect every `(project_id, block_id, pack_family, sha256_hex)` referenced by active `fp_version` manifests."""
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if not (tr_exists and tr_exists["ok"]):
        return set()
    art_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_design_artifact",),
    ).fetchone()
    has_art = bool(art_exists and art_exists["ok"])
    art_tbl = sql.Identifier(schema, "di_design_artifact") if has_art else None

    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='fp_version' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    referenced: set[tuple[str, str, str, str]] = set()
    for row in rows:
        payload = row.get("payload") or {}
        if not isinstance(payload, dict):
            continue
        nrp = payload.get("net_route_pack")
        if not isinstance(nrp, dict) or not nrp.get("index_artifact_id"):
            continue
        pid = str(payload.get("native_project_id") or "")
        bid = str(payload.get("native_block_id") or "")
        if not pid or not bid:
            continue
        try:
            idx_uid = UUID(str(nrp["index_artifact_id"]))
        except (ValueError, TypeError):
            continue
        idx_bytes: bytes | None = None
        if has_art and art_tbl is not None:
            arow = conn.execute(
                sql.SQL("SELECT artifact_bytes FROM {} WHERE id=%s").format(art_tbl),
                (idx_uid,),
            ).fetchone()
            if arow and arow.get("artifact_bytes"):
                idx_bytes = bytes(arow["artifact_bytes"])
        if idx_bytes is None and is_temp_fallback_enabled():
            trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
            if trow and trow.get("artifact_bytes"):
                idx_bytes = bytes(trow["artifact_bytes"])
        if idx_bytes is None:
            continue
        try:
            idx = decode_net_route_index_artifact(idx_bytes)
        except Exception:
            continue
        for ck in idx.chunks:
            referenced.add((pid, bid, "net_route", ck.sha256))
    return referenced


def prune_archived_floorplan_artifacts(
    conn: Any,
    schema: str,
    *,
    keep_archived: int = 0,
    include_vector_master: bool = True,
    prune_cas_chunks: bool = True,
    cas_grace_seconds: int = 3600,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Prune unreferenced `state='archived'` floorplan packs and (optionally) unreferenced CAS chunks."""
    if keep_archived < 0:
        raise ValueError("keep_archived must be >= 0")

    referenced_ids = _collect_referenced_fp_artifact_ids(conn, schema)
    summary: dict[str, Any] = {
        "dry_run": bool(dry_run),
        "keep_archived": int(keep_archived),
        "include_vector_master": bool(include_vector_master),
        "referenced_protected": len(referenced_ids),
        "di_design_artifact": {"rows": 0, "bytes": 0},
        "fp_artifact_tmp": {"rows": 0, "bytes": 0},
        "cas_chunks": {"rows": 0, "bytes": 0},
        "total_rows": 0,
        "total_bytes": 0,
    }

    def _family_case(view_expr: str, kind_expr: str) -> str:
        cases = [
            f"WHEN {view_expr} LIKE 'cell_pack:%%' OR {view_expr} LIKE '%%:cell_pack:%%' THEN 'cell_pack'",
            f"WHEN {view_expr} LIKE 'cell_name_pack:%%' OR {view_expr} LIKE '%%:cell_name_pack:%%' THEN 'cell_name_pack'",
            f"WHEN {view_expr} LIKE 'pin_pack:%%' OR {view_expr} LIKE '%%:pin_pack:%%' THEN 'pin_pack'",
            f"WHEN {view_expr} LIKE 'cts_pack:%%' OR {view_expr} LIKE '%%:cts_pack:%%' THEN 'cts_pack'",
            f"WHEN {view_expr} LIKE 'routing_pack:%%' OR {view_expr} LIKE '%%:routing_pack:%%' THEN 'routing_pack'",
            f"WHEN {view_expr} LIKE 'net_route_pack:%%' OR {view_expr} LIKE '%%:net_route_pack:%%' THEN 'net_route_pack'",
        ]
        if include_vector_master:
            cases.append(
                f"WHEN {kind_expr} = 'floorplan' AND ({view_expr} = 'vector_master' OR {view_expr} LIKE '%%:vector_master') THEN 'vector_master'"
            )
        return "CASE " + " ".join(cases) + " ELSE NULL END"

    # 1. di_design_artifact
    art_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_design_artifact",),
    ).fetchone()
    if art_exists and art_exists["ok"]:
        art_tbl = sql.Identifier(schema, "di_design_artifact")
        family_sql = _family_case("view_name", "artifact_kind")
        ref_clause = "AND NOT (id = ANY(%s))" if referenced_ids else ""
        ref_params: tuple[Any, ...] = (referenced_ids,) if referenced_ids else ()
        if keep_archived == 0:
            cte = (
                "WITH doomed AS ("
                f"  SELECT id, byte_length FROM {{}} "
                f"  WHERE state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                ") "
            )
            params = ref_params
        else:
            cte = (
                "WITH eligible AS ("
                f"  SELECT id, project_id, block_id, COALESCE(version_id,'') AS ver_key, "
                f"         COALESCE(design_stage,'') AS stage_key, artifact_kind, "
                f"         ({family_sql}) AS family, "
                f"         COALESCE(NULLIF(metadata->>'pack_id', ''), id::text) AS pack_key, "
                f"         (metadata->>'artifact_type') AS artifact_type, "
                f"         byte_length, created_at, updated_at "
                f"  FROM {{}} "
                f"  WHERE state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                "), grouped AS ("
                "  SELECT project_id, block_id, ver_key, stage_key, artifact_kind, family, pack_key, "
                "         ROW_NUMBER() OVER ("
                "           PARTITION BY project_id, block_id, ver_key, stage_key, artifact_kind, family "
                "           ORDER BY MAX(CASE WHEN artifact_type='index' THEN updated_at END) DESC NULLS LAST, "
                "                    MAX(updated_at) DESC, MAX(created_at) DESC, pack_key DESC"
                "         ) AS rn "
                "  FROM eligible "
                "  GROUP BY 1, 2, 3, 4, 5, 6, 7"
                "), doomed AS ("
                "  SELECT e.id, e.byte_length "
                "  FROM eligible e JOIN grouped g "
                "    ON e.project_id=g.project_id AND e.block_id=g.block_id AND e.ver_key=g.ver_key "
                "   AND e.stage_key=g.stage_key AND e.artifact_kind=g.artifact_kind "
                "   AND e.family=g.family AND e.pack_key=g.pack_key "
                "  WHERE g.rn > %s"
                ") "
            )
            params = ref_params + (keep_archived,)

        if dry_run:
            row = conn.execute(
                sql.SQL(cte + "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS bytes FROM doomed").format(art_tbl),
                params,
            ).fetchone()
            summary["di_design_artifact"] = {"rows": int(row["cnt"] or 0), "bytes": int(row["bytes"] or 0)}
        else:
            rows = conn.execute(
                sql.SQL(cte + "DELETE FROM {} a USING doomed d WHERE a.id = d.id RETURNING a.byte_length").format(art_tbl, art_tbl),
                params,
            ).fetchall()
            summary["di_design_artifact"] = {
                "rows": len(rows),
                "bytes": sum(int(r["byte_length"] or 0) for r in rows),
            }

    # 2. fp_artifact_tmp (legacy/fallback rows if any exist)
    tr_exists = conn.execute(
        "SELECT to_regclass(%s) IS NOT NULL AS ok",
        (f"{schema}.di_area_power_tracking_record",),
    ).fetchone()
    if tr_exists and tr_exists["ok"] and is_temp_fallback_enabled():
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        family_sql = _family_case("COALESCE(payload->>'view_name','')", "COALESCE(payload->>'artifact_kind','')")
        ref_clause = "AND NOT (id = ANY(%s))" if referenced_ids else ""
        base_tmp_params: tuple[Any, ...] = (TEMP_RECORD_TYPE,) + ((referenced_ids,) if referenced_ids else ())
        if keep_archived == 0:
            cte = (
                "WITH doomed AS ("
                f"  SELECT id, COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length FROM {{}} "
                f"  WHERE record_type=%s AND state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                ") "
            )
            params = base_tmp_params
        else:
            cte = (
                "WITH eligible AS ("
                f"  SELECT id, COALESCE(payload->>'native_project_id','') AS project_id, "
                f"         COALESCE(payload->>'native_block_id','') AS block_id, "
                f"         COALESCE(payload->>'version_id','') AS ver_key, "
                f"         COALESCE(payload->>'design_stage','') AS stage_key, "
                f"         COALESCE(payload->>'artifact_kind','') AS artifact_kind, "
                f"         ({family_sql}) AS family, "
                f"         COALESCE(NULLIF(payload->'metadata'->>'pack_id', ''), id::text) AS pack_key, "
                f"         (payload->'metadata'->>'artifact_type') AS artifact_type, "
                f"         COALESCE((payload->>'byte_length')::bigint, 0) AS byte_length, "
                f"         created_at, updated_at "
                f"  FROM {{}} "
                f"  WHERE record_type=%s AND state='archived' AND ({family_sql}) IS NOT NULL {ref_clause}"
                "), grouped AS ("
                "  SELECT project_id, block_id, ver_key, stage_key, artifact_kind, family, pack_key, "
                "         ROW_NUMBER() OVER ("
                "           PARTITION BY project_id, block_id, ver_key, stage_key, artifact_kind, family "
                "           ORDER BY MAX(CASE WHEN artifact_type='index' THEN updated_at END) DESC NULLS LAST, "
                "                    MAX(updated_at) DESC, MAX(created_at) DESC, pack_key DESC"
                "         ) AS rn "
                "  FROM eligible "
                "  GROUP BY 1, 2, 3, 4, 5, 6, 7"
                "), doomed AS ("
                "  SELECT e.id, e.byte_length "
                "  FROM eligible e JOIN grouped g "
                "    ON e.project_id=g.project_id AND e.block_id=g.block_id AND e.ver_key=g.ver_key "
                "   AND e.stage_key=g.stage_key AND e.artifact_kind=g.artifact_kind "
                "   AND e.family=g.family AND e.pack_key=g.pack_key "
                "  WHERE g.rn > %s"
                ") "
            )
            params = base_tmp_params + (keep_archived,)

        if dry_run:
            row = conn.execute(
                sql.SQL(cte + "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS bytes FROM doomed").format(tr_tbl),
                params,
            ).fetchone()
            summary["fp_artifact_tmp"] = {"rows": int(row["cnt"] or 0), "bytes": int(row["bytes"] or 0)}
        else:
            try:
                with conn.transaction():
                    rows = conn.execute(
                        sql.SQL(
                            cte
                            + "DELETE FROM {} a USING doomed d WHERE a.id = d.id "
                            + "RETURNING COALESCE((a.payload->>'byte_length')::bigint, 0) AS byte_length"
                        ).format(tr_tbl, tr_tbl),
                        params,
                    ).fetchall()
                summary["fp_artifact_tmp"] = {
                    "rows": len(rows),
                    "bytes": sum(int(r["byte_length"] or 0) for r in rows),
                }
            except (psycopg.errors.InsufficientPrivilege, psycopg.errors.ForeignKeyViolation) as exc:
                LOG.warning("Skipped pruning fp_artifact_tmp during global prune: %s", type(exc).__name__)

    if prune_cas_chunks:
        referenced_cas = _collect_referenced_cas_chunk_keys(conn, schema)
        cas_res = prune_unreferenced_cas_chunks(
            conn,
            schema,
            referenced_keys=referenced_cas,
            grace_seconds=cas_grace_seconds,
            dry_run=dry_run,
        )
        summary["cas_chunks"] = {
            "rows": int(cas_res["total_rows"]),
            "bytes": int(cas_res["total_bytes"]),
            "detail": cas_res,
        }

    summary["total_rows"] = (
        summary["di_design_artifact"]["rows"]
        + summary["fp_artifact_tmp"]["rows"]
        + summary["cas_chunks"]["rows"]
    )
    summary["total_bytes"] = (
        summary["di_design_artifact"]["bytes"]
        + summary["fp_artifact_tmp"]["bytes"]
        + summary["cas_chunks"]["bytes"]
    )
    return summary


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Floorplan artifact storage maintenance.")
    parser.add_argument(
        "--prune-archived",
        action="store_true",
        help="Inspect (or with --apply, physically delete) unreferenced archived floorplan packs.",
    )
    parser.add_argument(
        "--keep-archived",
        type=int,
        default=None,
        help="Archived generations to keep per version/stage/pack kind (default: FLOORPLAN_PACK_KEEP_ARCHIVED or 0).",
    )
    parser.add_argument(
        "--no-vector-master",
        action="store_true",
        help="Do not include archived vector_master SVGs; prune only cell/cts/routing packs.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Execute physical DELETE (without this flag, runs read-only dry-run).",
    )
    args = parser.parse_args(argv)
    if not args.prune_archived:
        parser.error("Specify --prune-archived.")
    keep = args.keep_archived
    if keep is None:
        env_keep = get_pack_keep_archived()
        keep = 0 if env_keep is None else env_keep
    if keep < 0:
        parser.error("--keep-archived must be >= 0.")

    from common.area_power.config import Settings
    from common.area_power.db import Database

    settings = Settings.from_env()
    db = Database(settings)
    with db.connect() as conn:
        result = prune_archived_floorplan_artifacts(
            conn,
            settings.db_schema,
            keep_archived=keep,
            include_vector_master=not args.no_vector_master,
            dry_run=not args.apply,
        )
    print(dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
