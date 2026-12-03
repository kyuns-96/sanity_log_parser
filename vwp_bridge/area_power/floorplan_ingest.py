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

from hashlib import sha256
import os
from typing import Any, Literal
from uuid import UUID, uuid4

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
    CELL_NAME_ARTIFACT_TYPE_INDEX,
    CELL_NAME_ARTIFACT_TYPE_PART,
    CELL_NAME_PACK_FORMAT_VERSION,
    CELL_PACK_FORMAT_VERSION,
    CTS_ARTIFACT_TYPE_INDEX,
    CTS_ARTIFACT_TYPE_PART,
    CTS_PACK_FORMAT_VERSION,
    FloorplanScene,
    ROUTING_ARTIFACT_TYPE_INDEX,
    ROUTING_ARTIFACT_TYPE_PART,
    ROUTING_PACK_FORMAT_VERSION,
    decode_cell_name_index_artifact,
    decode_cts_index_artifact,
    decode_index_artifact,
    decode_routing_index_artifact,
    reject_raw_def_or_lef,
    render_scene_png,
    unpack_cell_name_frame,
    unpack_cts_frame,
    unpack_frame_ex,
    unpack_routing_frame,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    should_write_temp_fallback,
    temp_archive_previous_cell_name_packs,
    temp_archive_previous_cell_packs,
    temp_archive_previous_cts_packs,
    temp_archive_previous_routing_packs,
    temp_insert_artifact,
    temp_list_cell_name_pack_parts,
    temp_list_cell_pack_parts,
    temp_list_cts_pack_parts,
    temp_list_routing_pack_parts,
)
from .catalog import register_version, resolve_catalog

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
        return {"id": existing["id"], "deduplicated": True, "byte_length": existing["byte_length"]}

    # Archive superseded vector_master for the same version + step + view_name when re-uploading an updated scene
    if is_vector_master_view_name(view_name, stage_val) and artifact_kind == "floorplan":
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                "WHERE project_id=%s AND block_id=%s AND version_id=%s "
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
        existing_cts = (existing_fp["payload"] or {}).get("cts_pack") if (existing_fp and art["deduplicated"]) else None
        existing_rtg = (existing_fp["payload"] or {}).get("routing_pack") if (existing_fp and art["deduplicated"]) else None
        step_kpi = compute_scene_step_kpi(scene_payload, cell_pack=existing_cp, cts_pack=existing_cts)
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
            "cts_pack": existing_cts,
            "routing_pack": existing_rtg,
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

    actual_sha = sha256(raw_bytes).hexdigest()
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

        part_by_no: dict[int, dict[str, Any]] = {}
        if parsed_index is not None:
            if not use_temp:
                tbl = sql.Identifier(schema, "di_design_artifact")
                prows = conn.execute(
                    sql.SQL(
                        "SELECT id, sha256, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                        "AND COALESCE(design_stage,'')=%s AND artifact_kind='placement' AND state='active' "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
                ).fetchall()
                for pr in prows:
                    pm = pr["metadata"] or {}
                    pno = int(pm.get("part_no", -1))
                    part_by_no[pno] = {
                        "id": pr["id"],
                        "part_no": pno,
                        "sha256_hex": bytes(pr["sha256"]).hex(),
                        "byte_length": int(pr["byte_length"]),
                    }
            else:
                for pr in temp_list_cell_pack_parts(
                    conn,
                    schema,
                    native_project_id=scope["native_project_id"],
                    native_block_id=scope["native_block_id"],
                    version_tag=version_tag,
                    pack_id=body.pack_id,
                    design_stage=stage_db,
                ):
                    part_by_no[pr["part_no"]] = pr

            for pref in parsed_index.parts:
                stored = part_by_no.get(pref.part_no)
                if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
                    raise DomainError(
                        f"Cell pack part {pref.part_no} is missing or does not match index checksum.",
                        code="cell_pack_incomplete",
                        status_code=409,
                    )

        art = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=version_tag,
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
            artifact_kind="placement",
            view_name=view_name,
            title=f"Cell pack {body.artifact_type} ({fp_ver_tag})",
            caption="",
            metadata=art_meta,
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )

        if parsed_index is None:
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

        # Activate index: archive superseded cell_pack artifacts for THIS catalog version only
        if table_exists and not use_temp:
            tbl = sql.Identifier(schema, "di_design_artifact")
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND COALESCE(design_stage,'')=%s AND artifact_kind='placement' AND state='active' "
                    "AND (view_name LIKE 'cell_pack:%%' OR view_name LIKE '%%:cell_pack:%%') "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
            )
        temp_archive_previous_cell_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
            design_stage=stage_db,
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

    actual_sha = sha256(raw_bytes).hexdigest()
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

        part_by_no: dict[int, dict[str, Any]] = {}
        if parsed_index is not None:
            if not use_temp:
                tbl = sql.Identifier(schema, "di_design_artifact")
                prows = conn.execute(
                    sql.SQL(
                        "SELECT id, sha256, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                        "AND COALESCE(design_stage,'')=%s AND artifact_kind='placement' AND state='active' "
                        "AND (view_name LIKE 'cell_name_pack:%%' OR view_name LIKE '%%:cell_name_pack:%%') "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
                ).fetchall()
                for pr in prows:
                    pm = pr["metadata"] or {}
                    pno = int(pm.get("part_no", -1))
                    part_by_no[pno] = {
                        "id": pr["id"],
                        "part_no": pno,
                        "sha256_hex": bytes(pr["sha256"]).hex(),
                        "byte_length": int(pr["byte_length"]),
                    }
            else:
                for pr in temp_list_cell_name_pack_parts(
                    conn,
                    schema,
                    native_project_id=scope["native_project_id"],
                    native_block_id=scope["native_block_id"],
                    version_tag=version_tag,
                    pack_id=body.pack_id,
                    design_stage=stage_db,
                ):
                    part_by_no[pr["part_no"]] = pr

            for pref in parsed_index.parts:
                stored = part_by_no.get(pref.part_no)
                if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
                    raise DomainError(
                        f"Cell name pack part {pref.part_no} is missing or does not match index checksum.",
                        code="cell_name_pack_incomplete",
                        status_code=409,
                    )

        art = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=version_tag,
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
            artifact_kind="placement",
            view_name=view_name,
            title=f"Cell name pack {body.artifact_type} ({fp_ver_tag})",
            caption="",
            metadata=art_meta,
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )

        if parsed_index is None:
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

        if table_exists and not use_temp:
            tbl = sql.Identifier(schema, "di_design_artifact")
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND COALESCE(design_stage,'')=%s AND artifact_kind='placement' AND state='active' "
                    "AND (view_name LIKE 'cell_name_pack:%%' OR view_name LIKE '%%:cell_name_pack:%%') "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
            )
        temp_archive_previous_cell_name_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
            design_stage=stage_db,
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
            "cell_name_pack": cell_name_pack_summary,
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

    actual_sha = sha256(raw_bytes).hexdigest()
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

        part_by_no: dict[int, dict[str, Any]] = {}
        if parsed_index is not None:
            if not use_temp:
                tbl = sql.Identifier(schema, "di_design_artifact")
                prows = conn.execute(
                    sql.SQL(
                        "SELECT id, sha256, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                        "AND COALESCE(design_stage,'')=%s AND artifact_kind='clock_tree' AND state='active' "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
                ).fetchall()
                for pr in prows:
                    pm = pr["metadata"] or {}
                    pno = int(pm.get("part_no", -1))
                    part_by_no[pno] = {
                        "id": pr["id"],
                        "part_no": pno,
                        "sha256_hex": bytes(pr["sha256"]).hex(),
                        "byte_length": int(pr["byte_length"]),
                    }
            else:
                for pr in temp_list_cts_pack_parts(
                    conn,
                    schema,
                    native_project_id=scope["native_project_id"],
                    native_block_id=scope["native_block_id"],
                    version_tag=version_tag,
                    pack_id=body.pack_id,
                    design_stage=stage_db,
                ):
                    part_by_no[pr["part_no"]] = pr

            for pref in parsed_index.parts:
                stored = part_by_no.get(pref.part_no)
                if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
                    raise DomainError(
                        f"CTS pack part {pref.part_no} is missing or does not match index checksum.",
                        code="cts_pack_incomplete",
                        status_code=409,
                    )

        art = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=version_tag,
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
            artifact_kind="clock_tree",
            view_name=view_name,
            title=f"CTS pack {body.artifact_type} ({fp_ver_tag})",
            caption="",
            metadata=art_meta,
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )

        if parsed_index is None:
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

        if table_exists and not use_temp:
            tbl = sql.Identifier(schema, "di_design_artifact")
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND COALESCE(design_stage,'')=%s AND artifact_kind='clock_tree' AND state='active' "
                    "AND (view_name LIKE 'cts_pack:%%' OR view_name LIKE '%%:cts_pack:%%') "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
            )
        temp_archive_previous_cts_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
            design_stage=stage_db,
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

    actual_sha = sha256(raw_bytes).hexdigest()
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

        part_by_no: dict[int, dict[str, Any]] = {}
        if parsed_index is not None:
            if not use_temp:
                tbl = sql.Identifier(schema, "di_design_artifact")
                prows = conn.execute(
                    sql.SQL(
                        "SELECT id, sha256, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                        "AND COALESCE(design_stage,'')=%s AND artifact_kind='routing' AND state='active' "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
                ).fetchall()
                for pr in prows:
                    pm = pr["metadata"] or {}
                    pno = int(pm.get("part_no", -1))
                    part_by_no[pno] = {
                        "id": pr["id"],
                        "part_no": pno,
                        "sha256_hex": bytes(pr["sha256"]).hex(),
                        "byte_length": int(pr["byte_length"]),
                    }
            else:
                for pr in temp_list_routing_pack_parts(
                    conn,
                    schema,
                    native_project_id=scope["native_project_id"],
                    native_block_id=scope["native_block_id"],
                    version_tag=version_tag,
                    pack_id=body.pack_id,
                    design_stage=stage_db,
                ):
                    part_by_no[pr["part_no"]] = pr

            for pref in parsed_index.parts:
                stored = part_by_no.get(pref.part_no)
                if not stored or stored["sha256_hex"] != pref.sha256 or stored["byte_length"] != pref.byte_length:
                    raise DomainError(
                        f"Routing pack part {pref.part_no} is missing or does not match index checksum.",
                        code="routing_pack_incomplete",
                        status_code=409,
                    )

        art = insert_design_artifact_row(
            conn,
            schema,
            artifact_id=uuid4(),
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=fp_ver_tag,
            version_id=version_tag,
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
            artifact_kind="routing",
            view_name=view_name,
            title=f"Routing density pack {body.artifact_type} ({fp_ver_tag})",
            caption="",
            metadata=art_meta,
            original_filename=filename,
            mime_type="application/octet-stream",
            width_px=None,
            height_px=None,
            artifact_bytes=raw_bytes,
            thumbnail_bytes=None,
            uploaded_by=actor,
        )

        if parsed_index is None:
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

        if table_exists and not use_temp:
            tbl = sql.Identifier(schema, "di_design_artifact")
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND COALESCE(design_stage,'')=%s AND artifact_kind='routing' AND state='active' "
                    "AND (view_name LIKE 'routing_pack:%%' OR view_name LIKE '%%:routing_pack:%%') "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, stage_db, body.pack_id),
            )
        temp_archive_previous_routing_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
            design_stage=stage_db,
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
            "routing_pack": routing_pack_summary,
        }
