"""Master Floorplan SVG + Scene (`vector_master`) and auxiliary attachment ingestion."""
from __future__ import annotations

import gzip
import io
from typing import Any
from uuid import uuid4
import zlib

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.design_steps import (
    compute_scene_step_kpi,
    format_catalog_fp_ver,
    format_version_label,
)
from common.floorplan import reject_raw_def_or_lef, render_scene_png
from common.floorplan.artifact_store import insert_design_artifact_row, resolve_floorplan_scope
from .floorplan_ingest_schemas import (
    ALLOWED_ARTIFACT_KINDS,
    ALLOWED_MIMES,
    MAX_ARTIFACT_BYTES,
    FloorplanAttachmentInput,
    FloorplanIngestInput,
    _version_record_dedupe_key,
)


def _validate_and_compress_svg(svg_bytes: bytes, filename: str) -> tuple[bytes, bytes, bool]:
    """Accept raw or gzipped SVG XML, validate safety & header, and store gzip-compressed bytes."""
    if not svg_bytes or len(svg_bytes) > MAX_ARTIFACT_BYTES:
        raise DomainError("Floorplan SVG size must be between 1 byte and 16 MiB.", code="file_too_large", status_code=413)
    if svg_bytes.startswith(b"\x1f\x8b"):
        parts: list[bytes] = []
        total = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(svg_bytes), mode="rb") as gz:
                while True:
                    chunk = gz.read(min(65536, MAX_ARTIFACT_BYTES - total + 1))
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_ARTIFACT_BYTES:
                        raise DomainError("Decompressed SVG exceeds the 16 MiB artifact limit.", code="file_too_large", status_code=413)
                    parts.append(chunk)
        except DomainError:
            raise
        except (OSError, EOFError, zlib.error) as exc:
            raise DomainError("Invalid gzipped SVG stream.", code="invalid_svg", status_code=422) from exc
        raw_svg = b"".join(parts)
        stored = svg_bytes
        is_gzip = True
    else:
        raw_svg = svg_bytes
        gz = gzip.compress(raw_svg, compresslevel=6, mtime=0)
        if len(gz) < len(raw_svg):
            stored = gz
            is_gzip = True
        else:
            stored = raw_svg
            is_gzip = False
    reject_raw_def_or_lef(raw_svg, filename)
    if not raw_svg.lstrip().startswith((b"<svg", b"<?xml")):
        raise DomainError("Master floorplan artifact must be valid SVG XML.", code="invalid_svg", status_code=422)
    return raw_svg, stored, is_gzip


def ingest_floorplan(
    db: Any,
    settings: Any,
    svg_bytes: bytes,
    filename: str,
    body: FloorplanIngestInput,
    actor: str,
) -> dict[str, Any]:
    raw_svg, stored_svg_bytes, svg_is_gzip = _validate_and_compress_svg(svg_bytes, filename)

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
        **({"svg_content_encoding": "gzip", "svg_uncompressed_bytes": len(raw_svg)} if svg_is_gzip else {}),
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
            artifact_bytes=stored_svg_bytes,
            thumbnail_bytes=thumb_png,
            uploaded_by=actor,
        )
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        existing_payload = (existing_fp["payload"] or {}) if (existing_fp and art["deduplicated"]) else {}
        existing_cp = existing_payload.get("cell_pack")
        existing_cnp = existing_payload.get("cell_name_pack")
        existing_pp = existing_payload.get("pin_pack")
        existing_pmk = existing_payload.get("pmk_pack")
        existing_cts = existing_payload.get("cts_pack")
        existing_rtg = existing_payload.get("routing_pack")
        existing_scan = existing_payload.get("scan_pack")
        existing_nrp = existing_payload.get("net_route_pack")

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
        if isinstance(existing_pmk, dict):
            step_kpi.update(
                has_pmk_pack=True,
                pmk_cell_count=int(existing_pmk.get("cell_count") or 0),
                pmk_pack_total_bytes=int(existing_pmk.get("total_bytes") or 0),
            )
        if isinstance(existing_rtg, dict):
            step_kpi.update(
                has_routing_pack=True,
                routing_peak_pct=int(existing_rtg.get("peak_pct") or 0),
                routing_mean_pct=float(existing_rtg.get("mean_pct") or 0.0),
                routing_hotspot_bins=int(existing_rtg.get("hotspot_bins") or 0),
                routing_overflow_bins=int(existing_rtg.get("overflow_bins") or 0),
            )
        if isinstance(existing_scan, dict):
            step_kpi.update(
                has_scan_pack=True,
                scan_occ_count=int(existing_scan.get("occ_count") or 0),
                scan_occ_cluster_count=int(existing_scan.get("occ_cluster_count") or 0),
                scan_chain_count=int(existing_scan.get("chain_count") or 0),
                scan_cross_macro_hops=int(existing_scan.get("total_cross_macro_hops") or 0),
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
            "pmk_pack": existing_pmk,
            "cts_pack": existing_cts,
            "routing_pack": existing_rtg,
            "scan_pack": existing_scan,
            "net_route_pack": existing_nrp,
            "step_kpi": step_kpi,
        }
        if existing_fp is not None:
            saved_fp = db.update_record(
                conn,
                existing_fp["id"],
                actor,
                version_id=scope["area_version_id"],
                upload_id=scope["area_upload_id"],
                payload=rec_payload,
            )
        else:
            saved_fp = db.insert_record(
                conn,
                "fp_version",
                rec_payload,
                actor,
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
    if body.artifact_kind not in ALLOWED_ARTIFACT_KINDS:
        raise DomainError("Unsupported artifact_kind.", code="invalid_kind", status_code=422)
    if body.mime_type not in ALLOWED_MIMES:
        raise DomainError("Unsupported mime_type.", code="invalid_mime", status_code=422)
    att_extra_meta: dict[str, Any] = {}
    stored_img_bytes = img_bytes
    if body.mime_type == "image/svg+xml":
        raw_svg, stored_img_bytes, svg_is_gzip = _validate_and_compress_svg(img_bytes, filename)
        if svg_is_gzip:
            att_extra_meta = {"svg_content_encoding": "gzip", "svg_uncompressed_bytes": len(raw_svg)}
    else:
        reject_raw_def_or_lef(img_bytes, filename)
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
                **att_extra_meta,
            },
            original_filename=filename,
            mime_type=body.mime_type,
            width_px=None,
            height_px=None,
            artifact_bytes=stored_img_bytes,
            thumbnail_bytes=None,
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
