"""VWP-bridge Floorplan ingestion into di_design_artifact + di_area_power_tracking_record.

Strictly blocks raw DEF/LEF files and persists only validated SVG/image artifacts + FloorplanScene metadata.
"""
from __future__ import annotations

from hashlib import sha256
import os
from typing import Any, Literal
from uuid import UUID, uuid4

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.atlas_bindings import (
    active_area_catalog_rows,
    resolve_area_only_project_and_block,
    resolve_bound_area_project_and_block,
    resolve_oa_project_and_block,
)
from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import digest, dumps
from common.floorplan import (
    ARTIFACT_TYPE_INDEX,
    ARTIFACT_TYPE_PART,
    CELL_PACK_FORMAT_VERSION,
    CTS_ARTIFACT_TYPE_INDEX,
    CTS_ARTIFACT_TYPE_PART,
    CTS_PACK_FORMAT_VERSION,
    FloorplanScene,
    decode_cts_index_artifact,
    decode_index_artifact,
    reject_raw_def_or_lef,
    render_scene_png,
    unpack_cts_frame,
    unpack_frame,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    should_write_temp_fallback,
    temp_archive_previous_cell_packs,
    temp_archive_previous_cts_packs,
    temp_insert_artifact,
    temp_list_cell_pack_parts,
    temp_list_cts_pack_parts,
)
from common.sanity_common import ReviewError
from common.sanity_config import load_environment
from common.sanity_db import Database as HostDatabase
from .catalog import resolve_catalog

ALLOWED_ARTIFACT_KINDS = (
    "floorplan", "placement", "congestion", "clock_tree", "routing",
    "power_map", "ir_drop", "timing_map", "density_map", "drc_map", "screenshot", "other",
)
ALLOWED_MIMES = ("image/svg+xml", "image/png", "image/webp", "image/jpeg", "application/pdf")
MAX_ARTIFACT_BYTES = 16 * 1024 * 1024


class FloorplanIngestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    fp_ver: str = Field(min_length=1, max_length=120)
    prev_fp_ver: str | None = Field(default=None, max_length=120)
    scope_kind: str = Field(default="subblock", pattern="^(top|subblock)$")
    title: str = Field(default="", max_length=240)
    net_ver: str | None = Field(default=None, max_length=120)
    revision: str | None = Field(default=None, max_length=200)
    layout: str | None = Field(default=None, pattern="^(PRE|POST)$")
    eco_num: str | None = Field(default=None, max_length=120)
    scene: FloorplanScene


class FloorplanAttachmentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    fp_ver: str = Field(min_length=1, max_length=120)
    artifact_kind: str = Field(default="screenshot")
    view_name: str = Field(min_length=1, max_length=120)
    mime_type: str = Field(default="image/png")
    title: str = Field(default="", max_length=240)
    caption: str = Field(default="", max_length=1000)
    net_ver: str | None = Field(default=None, max_length=120)
    revision: str | None = Field(default=None, max_length=200)
    layout: str | None = Field(default=None, pattern="^(PRE|POST)$")
    eco_num: str | None = Field(default=None, max_length=120)


class FloorplanCellPackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    fp_ver: str = Field(min_length=1, max_length=120)
    net_ver: str | None = Field(default=None, max_length=120)
    revision: str | None = Field(default=None, max_length=200)
    layout: str | None = Field(default=None, pattern="^(PRE|POST)$")
    eco_num: str | None = Field(default=None, max_length=120)
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = CELL_PACK_FORMAT_VERSION


def is_cell_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_CELL_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class FloorplanCtsPackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=200)
    block: str = Field(min_length=1, max_length=200)
    fp_ver: str = Field(min_length=1, max_length=120)
    net_ver: str | None = Field(default=None, max_length=120)
    revision: str | None = Field(default=None, max_length=200)
    layout: str | None = Field(default=None, pattern="^(PRE|POST)$")
    eco_num: str | None = Field(default=None, max_length=120)
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = CTS_PACK_FORMAT_VERSION


def is_cts_pack_enabled() -> bool:
    raw = os.environ.get("FLOORPLAN_CTS_PACK", "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


def _oa_db_configured() -> bool:
    try:
        env = load_environment()
    except ReviewError:
        return False
    return bool(env.get("SANITY_OA_DSN") or env.get("SANITY_DB_HOST"))


def resolve_floorplan_scope(
    db: Any,
    *,
    project: str,
    block: str,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
) -> dict[str, Any]:
    """Resolve native OA project/block keys + Area/Power UUIDs + optional latest Area CSV upload."""
    area_projects, area_blocks, _ = active_area_catalog_rows(db)
    if _oa_db_configured():
        try:
            with HostDatabase("oa") as host_db, host_db.transaction(readonly=True):
                ws_proj, ws_blk = resolve_oa_project_and_block(host_db, project, block)
                native_pid, native_bid = ws_proj["workspace_key"], ws_blk["workspace_key"]
            area_proj, area_blk = resolve_bound_area_project_and_block(
                area_projects, area_blocks, native_pid=native_pid, native_bid=native_bid,
                project_label=project, block_label=block,
            )
        except ReviewError as exc:
            raise ConfigurationError("Host OA catalog could not be queried.") from exc
    else:
        area_proj, area_blk = resolve_area_only_project_and_block(area_projects, area_blocks, project=project, block=block)
        native_pid = str((area_proj.get("payload") or {}).get("sanity_project_id") or area_proj["id"])
        native_bid = str((area_blk.get("payload") or {}).get("sanity_block_id") or area_blk["id"])

    area_version_id: UUID | None = None
    area_upload_id: UUID | None = None
    if net_ver:
        try:
            cat = resolve_catalog(
                db, project=project, block=block, net_ver=net_ver,
                revision=revision, layout=layout, eco_num=eco_num,
            )
            if cat.get("version_id"):
                area_version_id = UUID(str(cat["version_id"]))
        except DomainError:
            area_version_id = None

    with db.connect() as conn:
        filters: dict[str, Any] = {"project_id": area_proj["id"], "block_id": area_blk["id"], "state": "ready", "limit": 20}
        if area_version_id:
            filters["version_id"] = area_version_id
        ups = db.uploads(conn, **filters)
        if ups:
            area_upload_id = ups[0]["id"]
            if area_version_id is None:
                area_version_id = ups[0]["version_id"]

    return {
        "native_project_id": native_pid,
        "native_block_id": native_bid,
        "area_project_id": area_proj["id"],
        "area_block_id": area_blk["id"],
        "area_version_id": area_version_id,
        "area_upload_id": area_upload_id,
    }


def insert_design_artifact_row(
    conn: Any,
    schema: str,
    *,
    artifact_id: UUID,
    project_id: str,
    block_id: str,
    fp_ver: str,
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
    version_tag = f"fp:{fp_ver}"
    tbl = sql.Identifier(schema, "di_design_artifact")

    # Check existing active duplicate on (project_id, block_id, version_id, artifact_kind, view_name, sha256)
    existing = conn.execute(
        sql.SQL(
            "SELECT id, sha256, byte_length, created_at FROM {} "
            "WHERE project_id=%s AND block_id=%s AND COALESCE(version_id,'')=%s "
            "AND artifact_kind=%s AND COALESCE(view_name,'')=%s AND sha256=%s AND state='active' LIMIT 1"
        ).format(tbl),
        (project_id, block_id, version_tag, artifact_kind, view_name, digest_bytes),
    ).fetchone()
    if existing:
        return {"id": existing["id"], "deduplicated": True, "byte_length": existing["byte_length"]}

    # Archive superseded vector_master for the same fp_ver + view_name when re-uploading an updated scene
    if view_name == "vector_master" and artifact_kind == "floorplan":
        conn.execute(
            sql.SQL(
                "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                "WHERE project_id=%s AND block_id=%s AND version_id=%s AND artifact_kind='floorplan' "
                "AND view_name='vector_master' AND state='active'"
            ).format(tbl),
            (project_id, block_id, version_tag),
        )

    conn.execute(
        sql.SQL(
            "INSERT INTO {} ("
            "id, project_id, block_id, version_id, net_ver, revision, eco_num, layout, "
            "area_project_id, area_block_id, area_version_id, area_snapshot_id, area_upload_id, "
            "artifact_kind, view_name, title, caption, tags, metadata, "
            "original_filename, mime_type, width_px, height_px, sha256, byte_length, "
            "artifact_bytes, thumbnail_bytes, state, uploaded_by"
            ") VALUES ("
            "%s, %s, %s, %s, %s, %s, %s, %s, "
            "%s, %s, %s, NULL, %s, "
            "%s, %s, %s, %s, '[]'::jsonb, %s::jsonb, "
            "%s, %s, %s, %s, %s, %s, "
            "%s, %s, 'active', %s"
            ")"
        ).format(tbl),
        (
            artifact_id, project_id, block_id, version_tag, net_ver, revision, eco_num, layout,
            area_project_id, area_block_id, area_version_id, area_upload_id,
            artifact_kind, view_name, title or None, caption or None, dumps(metadata),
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
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
    )
    thumb_png = render_scene_png(body.scene, mode="overview", max_dim=360)
    if len(thumb_png) > 262144:
        thumb_png = None  # type: ignore[assignment]

    artifact_id = uuid4()
    fp_key = digest(["fp_version", str(scope["area_project_id"]), str(scope["area_block_id"]), body.fp_ver])
    scene_payload = body.scene.model_dump(mode="python")

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        art = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=artifact_id,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=body.fp_ver,
            net_ver=body.net_ver,
            revision=body.revision,
            eco_num=body.eco_num,
            layout=body.layout,
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind="floorplan",
            view_name="vector_master",
            title=body.title or f"{body.scene.design_name} ({body.fp_ver})",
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
        existing_cts = (existing_fp["payload"] or {}).get("cts_pack") if (existing_fp and art["deduplicated"]) else None
        rec_payload = {
            "fp_ver": body.fp_ver,
            "prev_fp_ver": body.prev_fp_ver,
            "scope_kind": body.scope_kind,
            "title": body.title or f"{body.scene.design_name} · {body.fp_ver}",
            "design_name": body.scene.design_name,
            "native_project_id": scope["native_project_id"],
            "native_block_id": scope["native_block_id"],
            "master_artifact_id": str(art["id"]),
            "linked_net_ver": body.net_ver,
            "linked_revision": body.revision,
            "linked_layout": body.layout,
            "linked_eco_num": body.eco_num,
            "linked_area_version_id": str(scope["area_version_id"]) if scope["area_version_id"] else None,
            "linked_area_upload_id": str(scope["area_upload_id"]) if scope["area_upload_id"] else None,
            "stats": body.scene.stats,
            "bist_summary": [b.model_dump(mode="python") for b in body.scene.bist_summary],
            "cell_pack": existing_cp,
            "cts_pack": existing_cts,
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
        "fp_ver": body.fp_ver,
        "artifact_id": art["id"],
        "deduplicated": art["deduplicated"],
        "linked_area_upload_id": scope["area_upload_id"],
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
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
    )
    artifact_id = uuid4()
    with db.connect() as conn:
        art = insert_design_artifact_row(
            conn,
            settings.db_schema,
            artifact_id=artifact_id,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            fp_ver=body.fp_ver,
            net_ver=body.net_ver,
            revision=body.revision,
            eco_num=body.eco_num,
            layout=body.layout,
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind=body.artifact_kind,
            view_name=body.view_name,
            title=body.title or body.view_name,
            caption=body.caption,
            metadata={"fp_ver": body.fp_ver},
            original_filename=filename,
            mime_type=body.mime_type,
            width_px=None,
            height_px=None,
            artifact_bytes=img_bytes,
            thumbnail_bytes=img_bytes if (body.mime_type in ("image/png", "image/webp", "image/jpeg") and len(img_bytes) <= 262144) else None,
            uploaded_by=actor,
        )
    return {"artifact_id": art["id"], "fp_ver": body.fp_ver, "view_name": body.view_name, "deduplicated": art["deduplicated"]}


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
    frame_type, _ = unpack_frame(raw_bytes)
    expected_frame_type = ARTIFACT_TYPE_PART if body.artifact_type == "part" else ARTIFACT_TYPE_INDEX
    if frame_type != expected_frame_type:
        raise DomainError("Cell pack binary artifact_type does not match metadata.", code="invalid_cell_pack", status_code=422)

    actual_sha = sha256(raw_bytes).hexdigest()
    if actual_sha != body.sha256:
        raise DomainError("Cell pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

    parsed_index = None
    if body.artifact_type == "part":
        if body.part_no is None or body.part_no >= body.part_count:
            raise DomainError("Valid part_no (< part_count) is required for cell pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"cell_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("Cell pack index pack_id does not match metadata.", code="invalid_cell_pack", status_code=422)
        if parsed_index.fp_ver != body.fp_ver:
            raise DomainError("Cell pack index fp_ver does not match metadata.", code="invalid_cell_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("Cell pack index part count does not match metadata.", code="invalid_cell_pack", status_code=422)
        view_name = f"cell_pack:{body.pack_id}:index"

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
    )
    fp_key = digest(["fp_version", str(scope["area_project_id"]), str(scope["area_block_id"]), body.fp_ver])
    version_tag = f"fp:{body.fp_ver}"
    art_meta = {
        "fp_ver": body.fp_ver,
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
                "Master floorplan version must be uploaded before cell pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        part_by_no: dict[int, dict[str, Any]] = {}
        if parsed_index is not None:
            # Verify every referenced data part is already stored as active with matching SHA-256 and byte_length
            if not use_temp:
                tbl = sql.Identifier(schema, "di_design_artifact")
                prows = conn.execute(
                    sql.SQL(
                        "SELECT id, sha256, byte_length, metadata FROM {} "
                        "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                        "AND artifact_kind='placement' AND state='active' "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, body.pack_id),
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
                # [TEMP_ARTIFACT_FALLBACK]
                for pr in temp_list_cell_pack_parts(
                    conn,
                    schema,
                    native_project_id=scope["native_project_id"],
                    native_block_id=scope["native_block_id"],
                    version_tag=version_tag,
                    pack_id=body.pack_id,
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
            fp_ver=body.fp_ver,
            net_ver=body.net_ver,
            revision=body.revision,
            eco_num=body.eco_num,
            layout=body.layout,
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind="placement",
            view_name=view_name,
            title=f"Cell pack {body.artifact_type} ({body.fp_ver})",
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
                "artifact_type": "part",
                "part_no": body.part_no,
                "deduplicated": art["deduplicated"],
                "byte_length": art["byte_length"],
            }

        # Activate index: archive superseded cell_pack:* artifacts for this fp_ver and attach summary to fp_version
        if table_exists and not use_temp:
            tbl = sql.Identifier(schema, "di_design_artifact")
            conn.execute(
                sql.SQL(
                    "UPDATE {} SET state='archived', updated_at=CURRENT_TIMESTAMP "
                    "WHERE project_id=%s AND block_id=%s AND version_id=%s "
                    "AND artifact_kind='placement' AND state='active' "
                    "AND view_name LIKE 'cell_pack:%%' "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, body.pack_id),
            )
        # [TEMP_ARTIFACT_FALLBACK] Also archive any older fallback cell pack rows for this fp_ver
        temp_archive_previous_cell_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
        )

        cell_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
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
            "total_bytes": len(raw_bytes) + sum(pref.byte_length for pref in parsed_index.parts),
            "hier_depth": parsed_index.hier_depth,
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["cell_pack"] = cell_pack_summary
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
            "fp_ver": body.fp_ver,
            "artifact_id": art["id"],
            "pack_id": body.pack_id,
            "artifact_type": "index",
            "activated": True,
            "cell_pack": cell_pack_summary,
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

    parsed_index = None
    if body.artifact_type == "part":
        if body.part_no is None or body.part_no >= body.part_count:
            raise DomainError("Valid part_no (< part_count) is required for CTS pack part uploads.", code="invalid_metadata", status_code=422)
        view_name = f"cts_pack:{body.pack_id}:part:{body.part_no:04d}"
    else:
        parsed_index = decode_cts_index_artifact(raw_bytes)
        if parsed_index.pack_id != body.pack_id:
            raise DomainError("CTS pack index pack_id does not match metadata.", code="invalid_cts_pack", status_code=422)
        if parsed_index.fp_ver != body.fp_ver:
            raise DomainError("CTS pack index fp_ver does not match metadata.", code="invalid_cts_pack", status_code=422)
        if len(parsed_index.parts) != body.part_count:
            raise DomainError("CTS pack index part count does not match metadata.", code="invalid_cts_pack", status_code=422)
        view_name = f"cts_pack:{body.pack_id}:index"

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
    )
    fp_key = digest(["fp_version", str(scope["area_project_id"]), str(scope["area_block_id"]), body.fp_ver])
    version_tag = f"fp:{body.fp_ver}"
    art_meta = {
        "fp_ver": body.fp_ver,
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
                "Master floorplan version must be uploaded before CTS pack artifacts.",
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
                        "AND artifact_kind='clock_tree' AND state='active' "
                        "AND metadata->>'pack_id'=%s AND metadata->>'artifact_type'='part'"
                    ).format(tbl),
                    (scope["native_project_id"], scope["native_block_id"], version_tag, body.pack_id),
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
            fp_ver=body.fp_ver,
            net_ver=body.net_ver,
            revision=body.revision,
            eco_num=body.eco_num,
            layout=body.layout,
            area_project_id=scope["area_project_id"],
            area_block_id=scope["area_block_id"],
            area_version_id=scope["area_version_id"],
            area_upload_id=scope["area_upload_id"],
            artifact_kind="clock_tree",
            view_name=view_name,
            title=f"CTS pack {body.artifact_type} ({body.fp_ver})",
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
                    "AND artifact_kind='clock_tree' AND state='active' "
                    "AND view_name LIKE 'cts_pack:%%' "
                    "AND COALESCE(metadata->>'pack_id', '') <> %s"
                ).format(tbl),
                (scope["native_project_id"], scope["native_block_id"], version_tag, body.pack_id),
            )
        temp_archive_previous_cts_packs(
            conn,
            schema,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            keep_pack_id=body.pack_id,
            actor=actor,
        )

        cts_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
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
            "fp_ver": body.fp_ver,
            "artifact_id": art["id"],
            "pack_id": body.pack_id,
            "artifact_type": "index",
            "activated": True,
            "cts_pack": cts_pack_summary,
        }
