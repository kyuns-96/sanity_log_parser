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
from dataclasses import dataclass
import gzip
from hashlib import sha256
import io
import logging
import os
import zlib
from typing import Any, Callable, Literal, Sequence
from uuid import UUID, uuid4

import psycopg
from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.errors import DomainError
from common.area_power.jsonutil import digest, dumps
from common.design_steps import (
    compute_scene_step_kpi,
    format_catalog_fp_ver,
    format_version_label,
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
    NET_ROUTE_ARTIFACT_TYPE_DIGEST,
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE,
    NET_ROUTE_MAX_OVERLAY_DEPTH,
    NET_ROUTE_PACK_FORMAT_VERSION,
    PIN_ARTIFACT_TYPE_INDEX,
    PIN_ARTIFACT_TYPE_PART,
    PIN_PACK_FORMAT_VERSION,
    PMK_ARTIFACT_TYPE_INDEX,
    PMK_ARTIFACT_TYPE_PART,
    PMK_PACK_FORMAT_VERSION,
    ROUTING_ARTIFACT_TYPE_INDEX,
    ROUTING_ARTIFACT_TYPE_PART,
    ROUTING_PACK_FORMAT_VERSION,
    SCAN_ARTIFACT_TYPE_INDEX,
    SCAN_ARTIFACT_TYPE_PART,
    SCAN_PACK_FORMAT_VERSION,
    decode_cell_name_index_artifact,
    decode_cts_index_artifact,
    decode_index_artifact,
    decode_net_route_index_artifact,
    decode_net_route_tombstone_artifact,
    decode_pin_index_artifact,
    decode_pmk_index_artifact,
    decode_routing_index_artifact,
    decode_scan_index_artifact,
    find_cas_artifact_parts,
    find_existing_cas_chunks,
    pack_cas_chunk_batch,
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
    unpack_pmk_frame,
    unpack_routing_frame,
    unpack_scan_frame,
    validate_net_route_digest_artifact,
)
from common.floorplan.cas_chunk_store import read_cas_chunk_bytes, read_raw_cas_l0_chunks
from common.floorplan.cas_delta import (
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    apply_reverse_deltas_batch,
    expand_transitive_delta_references,
    inspect_cas_delta_header,
    is_cas_delta_bytes,
    plan_index_reverse_delta,
    plan_reverse_deltas,
    resolve_cas_artifact_bytes,
)
from common.circuit.netlist_pack import decode_netlist_index
from common.circuit.sdc_parser import decode_sdc_index
from common.circuit.storage_keys import CAS_SENTINEL as CIRCUIT_CAS_SENTINEL, NETLIST_INDEX_VIEW, SDC_INDEX_VIEW, cas_view_name as circuit_cas_view_name
from common.area_power.atlas_bindings import (
    active_area_catalog_rows,
    resolve_area_only_project_and_block,
)
from common.floorplan.temp_artifact_fallback import (  # [TEMP_ARTIFACT_FALLBACK]
    TEMP_RECORD_TYPE,
    is_temp_fallback_enabled,
    should_write_temp_fallback,
    temp_archive_previous_packs,
    temp_find_reusable_pack_part,
    temp_get_artifact,
    temp_list_pack_parts,
)
from common.floorplan.artifact_store import (
    get_pack_keep_archived,
    insert_design_artifact_row,
    resolve_floorplan_scope,
)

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


def _env_flag_enabled(env_name: str) -> bool:
    raw = os.environ.get(env_name, "1").strip().lower()
    return raw not in ("0", "false", "off", "no", "disabled")


class _StandardPackInputBase(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    artifact_type: Literal["part", "index"]
    part_no: int | None = Field(default=None, ge=0, le=65_535)
    part_count: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class FloorplanCellPackInput(_StandardPackInputBase):
    format_version: Literal[1, 2, 3] = CELL_PACK_FORMAT_VERSION


def is_cell_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CELL_PACK")


class FloorplanCellNamePackInput(_StandardPackInputBase):
    format_version: Literal[1] = CELL_NAME_PACK_FORMAT_VERSION


def is_cell_name_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CELL_NAME_PACK")


class FloorplanPinPackInput(_StandardPackInputBase):
    format_version: Literal[1] = PIN_PACK_FORMAT_VERSION


def is_pin_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_PIN_PACK")


class FloorplanPmkPackInput(_StandardPackInputBase):
    format_version: Literal[1] = PMK_PACK_FORMAT_VERSION


def is_pmk_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_PMK_PACK")


class FloorplanCtsPackInput(_StandardPackInputBase):
    format_version: Literal[1] = CTS_PACK_FORMAT_VERSION


def is_cts_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_CTS_PACK")


class FloorplanRoutingPackInput(_StandardPackInputBase):
    format_version: Literal[1, 2] = ROUTING_PACK_FORMAT_VERSION


def is_routing_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_ROUTING_PACK")


class FloorplanScanPackInput(_StandardPackInputBase):
    format_version: Literal[1] = SCAN_PACK_FORMAT_VERSION


def is_scan_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_SCAN_PACK")


_FloorplanCasPackFamily = Literal[
    "net_route",
    "cell_pack",
    "cell_name_pack",
    "pin_pack",
    "pmk_pack",
    "cts_pack",
    "routing_pack",
    "scan_pack",
]


class FloorplanCasMissingInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    sha256s: list[str] = Field(default_factory=list, max_length=100_000)
    want_reverse_plan: bool = False
    checkpoint_stride: int = Field(default=CAS_REVERSE_DELTA_DEFAULT_STRIDE, ge=2, le=32)
    part_sketches: dict[str, list[str]] | None = None
    part_sizes: dict[str, int] | None = None
    want_index_plan: bool = False
    index_sha256: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")
    want_net_route_seed: bool = False


class FloorplanCasBatchInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    skip_server_delta: bool = False
    part_sketches: dict[str, list[str]] | None = None
    part_chain_lens: dict[str, int] | None = None


class FloorplanNetRoutePackInput(_VersionScopeBase):
    pack_id: str = Field(min_length=1, max_length=80)
    chunk_count: int = Field(ge=0, le=100_000)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    format_version: Literal[1] = NET_ROUTE_PACK_FORMAT_VERSION
    digest_shas: list[str] = Field(default_factory=list, max_length=64)
    rev_chain_len: int = Field(default=0, ge=0, le=64)


class FloorplanNetRouteAnchorsInput(_VersionScopeBase):
    includes_clock_nets: bool = False
    max_depth: int = Field(default=NET_ROUTE_MAX_OVERLAY_DEPTH, ge=1, le=8)


class FloorplanCasFetchInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    purpose: Literal["digest", "reverse_delta"] = "digest"
    sha256s: list[str] = Field(default_factory=list, max_length=128)
    artifact_ids: list[str] = Field(default_factory=list, max_length=16)


class FloorplanCasReverseDeltaInput(_VersionScopeBase):
    pack_family: _FloorplanCasPackFamily = "net_route"
    freeze_shas: list[str] = Field(default_factory=list, max_length=4096)
    index_links: list[dict[str, str]] = Field(default_factory=list, max_length=16)
    freeze_index_ids: list[str] = Field(default_factory=list, max_length=16)


def is_net_route_pack_enabled() -> bool:
    return _env_flag_enabled("FLOORPLAN_NET_ROUTE_PACK")


def _version_record_dedupe_key(area_project_id: UUID, area_block_id: UUID, area_version_id: UUID) -> bytes:
    return digest(["fp_ver_scope", str(area_project_id), str(area_block_id), str(area_version_id)])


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
        existing_cp = (existing_fp["payload"] or {}).get("cell_pack") if (existing_fp and art["deduplicated"]) else None
        existing_cnp = (existing_fp["payload"] or {}).get("cell_name_pack") if (existing_fp and art["deduplicated"]) else None
        existing_pp = (existing_fp["payload"] or {}).get("pin_pack") if (existing_fp and art["deduplicated"]) else None
        existing_pmk = (existing_fp["payload"] or {}).get("pmk_pack") if (existing_fp and art["deduplicated"]) else None
        existing_cts = (existing_fp["payload"] or {}).get("cts_pack") if (existing_fp and art["deduplicated"]) else None
        existing_rtg = (existing_fp["payload"] or {}).get("routing_pack") if (existing_fp and art["deduplicated"]) else None
        existing_scan = (existing_fp["payload"] or {}).get("scan_pack") if (existing_fp and art["deduplicated"]) else None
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
    """Resolve every part referenced by `index_parts` from active rows (preferring `pack_id`, else SHA-matched reuse)."""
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
            # Transfer reused version-local part ownership (never mutate cross-version __cas__ rows).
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
        use_temp = should_write_temp_fallback(table_exists)  # [TEMP_ARTIFACT_FALLBACK]

        if parsed_index is None:
            # Persist standard pack parts in cross-version CAS so identical parts across ECOs are stored once.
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
                conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
                tool_name=body.tool_name, artifact_kind=spec.artifact_kind, view_name=view_name,
                title=title, metadata=art_meta, filename=filename, raw_bytes=raw_bytes, actor=actor,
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
            conn, schema, scope=scope, fp_ver_tag=fp_ver_tag, version_tag=version_tag, stage=stage,
            tool_name=body.tool_name, artifact_kind=spec.artifact_kind, view_name=view_name,
            title=title, metadata=art_meta, filename=filename, raw_bytes=raw_bytes, actor=actor,
        )

        # Activate index: archive superseded pack artifacts (protecting reused parts) and prune archived rows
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


def _cell_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "ff_count": parsed_index.totals.ff_count,
        "lat_count": parsed_index.totals.lat_count,
        "hier_depth": parsed_index.hier_depth,
    }
    kpi = {
        "has_cell_pack": True,
        "cell_pack_cell_count": int(extra["cell_count"]),
        "cell_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def _cell_name_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "ff_count": parsed_index.totals.ff_count,
        "lat_count": parsed_index.totals.lat_count,
        "std_count": parsed_index.totals.std_count,
        "parent_count": parsed_index.totals.parent_count,
        "block_count": parsed_index.totals.block_count,
    }
    kpi = {
        "has_cell_name_pack": True,
        "cell_ff_count": int(extra["ff_count"]),
        "cell_lat_count": int(extra["lat_count"]),
        "cell_name_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def _pin_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "cell_pack_id": parsed_index.cell_pack_id,
        "pin_layers": list(parsed_index.pin_layers),
        "template_count": parsed_index.totals.template_count,
        "pin_count": parsed_index.totals.pin_count,
        "rect_count": parsed_index.totals.rect_count,
        "poly_count": parsed_index.totals.poly_count,
        "std_cell_count": parsed_index.totals.std_cell_count,
        "mapped_cell_count": parsed_index.totals.mapped_cell_count,
        "macro_count": parsed_index.totals.macro_count,
        "mapped_macro_count": parsed_index.totals.mapped_macro_count,
    }
    kpi = {
        "has_pin_pack": True,
        "pin_pack_template_count": int(extra["template_count"]),
        "pin_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def _pmk_pack_extra_and_kpi(parsed_index: Any, base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    type_counts = {ts.kind: int(ts.count) for ts in parsed_index.type_summaries}
    extra = {
        "cell_count": parsed_index.totals.cell_count,
        "area_um2": parsed_index.totals.area_um2,
        "block_count": len(parsed_index.blocks),
        "type_counts": type_counts,
        "type_summaries": [ts.model_dump(mode="python") for ts in parsed_index.type_summaries],
    }
    kpi = {
        "has_pmk_pack": True,
        "pmk_cell_count": int(extra["cell_count"]),
        "pmk_pack_total_bytes": int(base["total_bytes"]),
    }
    return extra, kpi


def _cts_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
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
    }
    kpi = {
        "has_cts_pack": True,
        "cts_clock_count": int(extra["clock_count"]),
        "cts_node_count": int(extra["node_count"]),
        "cts_sink_count": int(extra["sink_count"]),
        "cts_max_depth": int(extra["max_depth"]),
        "cts_worst_skew_ps": extra["global_worst_skew_ps"],
        "cts_out_of_bound_sinks": int(extra["out_of_bound_sinks"]),
        "cts_routing_mode": extra["routing_mode"],
    }
    return extra, kpi


def _routing_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    extra = {
        "source_tool": parsed_index.source_tool,
        "metric_kind": parsed_index.metric_kind,
        "grid_cols": parsed_index.grid_cols,
        "grid_rows": parsed_index.grid_rows,
        "bin_um_w": parsed_index.bin_um_w,
        "bin_um_h": parsed_index.bin_um_h,
        **({"tile_size": parsed_index.tile_size, "overview_cols": parsed_index.overview_cols, "overview_rows": parsed_index.overview_rows, "tile_count": len(parsed_index.tiles)} if parsed_index.format_version == 2 else {}),
        "layer_count": parsed_index.totals.layer_count,
        "metal_layer_count": parsed_index.totals.metal_layer_count,
        "total_segments": parsed_index.totals.total_segments,
        "peak_pct": parsed_index.totals.peak_pct,
        "mean_pct": parsed_index.totals.mean_pct,
        "p95_pct": parsed_index.totals.p95_pct,
        "hotspot_bins": parsed_index.totals.hotspot_bins,
        "overflow_bins": parsed_index.totals.overflow_bins,
    }
    kpi = {
        "has_routing_pack": True,
        "routing_peak_pct": int(extra["peak_pct"]),
        "routing_mean_pct": float(extra["mean_pct"]),
        "routing_hotspot_bins": int(extra["hotspot_bins"]),
        "routing_overflow_bins": int(extra["overflow_bins"]),
    }
    return extra, kpi


def _scan_pack_extra_and_kpi(parsed_index: Any, _base: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    t = parsed_index.totals
    extra = {
        "source_tool": parsed_index.source_tool,
        "has_scan_def": bool(parsed_index.has_scan_def),
        "occ_count": int(t.occ_count),
        "occ_cluster_count": int(t.occ_cluster_count),
        "occ_clustered_count": int(t.occ_clustered_count),
        "edt_count": int(t.edt_count),
        "wbr_count": int(t.wbr_count),
        "lockup_count": int(t.lockup_count),
        "chain_count": int(t.chain_count),
        "partition_count": int(t.partition_count),
        "total_scan_ffs": int(t.total_scan_ffs),
        "total_scan_bits": int(t.total_scan_bits),
        "total_wirelength_um": float(t.total_wirelength_um),
        "mean_detour_ratio": float(t.mean_detour_ratio),
        "total_long_hops": int(t.total_long_hops),
        "total_cross_macro_hops": int(t.total_cross_macro_hops),
        "imbalance_pct": float(t.imbalance_pct),
    }
    kpi = {
        "has_scan_pack": True,
        "scan_occ_count": int(t.occ_count),
        "scan_occ_cluster_count": int(t.occ_cluster_count),
        "scan_chain_count": int(t.chain_count),
        "scan_cross_macro_hops": int(t.total_cross_macro_hops),
    }
    return extra, kpi


_CELL_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_cell_pack_enabled(),
    disabled_code="cell_pack_disabled",
    unpack_frame=lambda b: unpack_frame_ex(b),
    part_frame_type=ARTIFACT_TYPE_PART,
    index_frame_type=ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_index_artifact(b),
    pack_prefix="cell_pack",
    artifact_kind="placement",
    label="Cell pack",
    label_lower="cell pack",
    title_prefix="Cell pack",
    invalid_code="invalid_cell_pack",
    incomplete_code="cell_pack_incomplete",
    payload_key="cell_pack",
    build_extra_summary_and_kpi=_cell_pack_extra_and_kpi,
    check_frame_version=True,
)
_CELL_NAME_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_cell_name_pack_enabled(),
    disabled_code="cell_name_pack_disabled",
    unpack_frame=lambda b: unpack_cell_name_frame(b),
    part_frame_type=CELL_NAME_ARTIFACT_TYPE_PART,
    index_frame_type=CELL_NAME_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_cell_name_index_artifact(b),
    pack_prefix="cell_name_pack",
    artifact_kind="placement",
    label="Cell name pack",
    label_lower="cell name pack",
    title_prefix="Cell name pack",
    invalid_code="invalid_cell_name_pack",
    incomplete_code="cell_name_pack_incomplete",
    payload_key="cell_name_pack",
    build_extra_summary_and_kpi=_cell_name_pack_extra_and_kpi,
)
_PIN_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_pin_pack_enabled(),
    disabled_code="pin_pack_disabled",
    unpack_frame=lambda b: unpack_pin_frame(b),
    part_frame_type=PIN_ARTIFACT_TYPE_PART,
    index_frame_type=PIN_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_pin_index_artifact(b),
    pack_prefix="pin_pack",
    artifact_kind="placement",
    label="Pin pack",
    label_lower="pin pack",
    title_prefix="Pin pack",
    invalid_code="invalid_pin_pack",
    incomplete_code="pin_pack_incomplete",
    payload_key="pin_pack",
    build_extra_summary_and_kpi=_pin_pack_extra_and_kpi,
)
_PMK_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_pmk_pack_enabled(),
    disabled_code="pmk_pack_disabled",
    unpack_frame=lambda b: unpack_pmk_frame(b),
    part_frame_type=PMK_ARTIFACT_TYPE_PART,
    index_frame_type=PMK_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_pmk_index_artifact(b),
    pack_prefix="pmk_pack",
    artifact_kind="placement",
    label="PMK pack",
    label_lower="PMK pack",
    title_prefix="PMK cell pack",
    invalid_code="invalid_pmk_pack",
    incomplete_code="pmk_pack_incomplete",
    payload_key="pmk_pack",
    build_extra_summary_and_kpi=_pmk_pack_extra_and_kpi,
)
_CTS_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_cts_pack_enabled(),
    disabled_code="cts_pack_disabled",
    unpack_frame=lambda b: unpack_cts_frame(b),
    part_frame_type=CTS_ARTIFACT_TYPE_PART,
    index_frame_type=CTS_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_cts_index_artifact(b),
    pack_prefix="cts_pack",
    artifact_kind="clock_tree",
    label="CTS pack",
    label_lower="CTS pack",
    title_prefix="CTS pack",
    invalid_code="invalid_cts_pack",
    incomplete_code="cts_pack_incomplete",
    payload_key="cts_pack",
    build_extra_summary_and_kpi=_cts_pack_extra_and_kpi,
)
_ROUTING_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_routing_pack_enabled(),
    disabled_code="routing_pack_disabled",
    unpack_frame=lambda b: unpack_routing_frame(b),
    part_frame_type=ROUTING_ARTIFACT_TYPE_PART,
    index_frame_type=ROUTING_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_routing_index_artifact(b),
    pack_prefix="routing_pack",
    artifact_kind="routing",
    label="Routing pack",
    label_lower="routing pack",
    title_prefix="Routing density pack",
    invalid_code="invalid_routing_pack",
    incomplete_code="routing_pack_incomplete",
    payload_key="routing_pack",
    build_extra_summary_and_kpi=_routing_pack_extra_and_kpi,
    check_frame_version=True,
)
_SCAN_PACK_SPEC = _StandardPackIngestSpec(
    is_enabled=lambda: is_scan_pack_enabled(),
    disabled_code="scan_pack_disabled",
    unpack_frame=lambda b: unpack_scan_frame(b),
    part_frame_type=SCAN_ARTIFACT_TYPE_PART,
    index_frame_type=SCAN_ARTIFACT_TYPE_INDEX,
    decode_index=lambda b: decode_scan_index_artifact(b),
    pack_prefix="scan_pack",
    artifact_kind="placement",
    label="Scan pack",
    label_lower="scan pack",
    title_prefix="Scan review pack",
    invalid_code="invalid_scan_pack",
    incomplete_code="scan_pack_incomplete",
    payload_key="scan_pack",
    build_extra_summary_and_kpi=_scan_pack_extra_and_kpi,
)


def ingest_floorplan_cell_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCellPackInput,
    actor: str,
) -> dict[str, Any]:
    return _ingest_standard_floorplan_pack(_CELL_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_cell_name_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCellNamePackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPNAME` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_CELL_NAME_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_pin_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanPinPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPPIN1` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_PIN_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_pmk_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanPmkPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPPMK1` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_PMK_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_cts_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCtsPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPCTS1` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_CTS_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_routing_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanRoutingPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPRTG1` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_ROUTING_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


def ingest_floorplan_scan_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanScanPackInput,
    actor: str,
) -> dict[str, Any]:
    """Validate and persist one `DAFPSCAN` v1 part or index artifact, activating atomically on index arrival."""
    return _ingest_standard_floorplan_pack(_SCAN_PACK_SPEC, db, settings, raw_bytes, filename, body, actor)


_STANDARD_PACK_SPECS_BY_FAMILY: dict[str, _StandardPackIngestSpec] = {
    "cell_pack": _CELL_PACK_SPEC,
    "cell_name_pack": _CELL_NAME_PACK_SPEC,
    "pin_pack": _PIN_PACK_SPEC,
    "pmk_pack": _PMK_PACK_SPEC,
    "cts_pack": _CTS_PACK_SPEC,
    "routing_pack": _ROUTING_PACK_SPEC,
    "scan_pack": _SCAN_PACK_SPEC,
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


def _find_prev_floorplan_pack_targets(
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    native_project_id: str,
    native_block_id: str,
    net_ver: str | None,
    revision: str | None,
    cur_eco: str | None,
    pack_family: str,
    want_index_plan: bool = False,
    want_net_route_seed: bool = False,
) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Return `(preferred_target_shas, prev_index_info, ckpt_index_info, net_route_seed)` from same-revision ECO history.

    Eliminates `LIMIT 300` blindness even for 4,000+ part packs by reading exact part references of the previous
    active ECO in the same `(project, block, net_ver, revision)`.
    """
    payload_key = "net_route_pack" if pack_family == "net_route" else pack_family
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()

    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, payload FROM {} "
            "WHERE record_type='fp_version' AND state='active' "
            "AND project_id=%s AND block_id=%s "
            "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 80"
        ).format(tr_tbl),
        (area_project_id, area_block_id),
    ).fetchall()

    art_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    has_art = bool(art_exists_row and art_exists_row["ok"])
    art_tbl = sql.Identifier(schema, "di_design_artifact") if has_art else None

    preferred_shas: list[str] = []
    net_route_seed: dict[str, Any] | None = None
    candidate_index_ids: list[UUID] = []

    for r in rows:
        p = r.get("payload") or {}
        if not isinstance(p, dict):
            continue
        if nv_norm and str(p.get("net_ver") or "").strip() != nv_norm:
            continue
        if rev_norm and str(p.get("revision") or "").strip() != rev_norm:
            continue
        row_eco = str(p.get("eco_num") or p.get("design_stage") or "").strip().lower()
        if cur_eco_norm and row_eco == cur_eco_norm:
            continue
        pk = p.get(payload_key)
        if not isinstance(pk, dict):
            continue

        raw_idx_id = pk.get("index_artifact_id")
        if raw_idx_id:
            try:
                candidate_index_ids.append(UUID(str(raw_idx_id)))
            except (ValueError, TypeError):
                pass

        # Extract exact part SHAs from the most recent previous ECO only
        if not preferred_shas:
            if pack_family == "net_route":
                if raw_idx_id and has_art and art_tbl is not None:
                    try:
                        idx_uid = UUID(str(raw_idx_id))
                        arow = conn.execute(
                            sql.SQL("SELECT id, metadata, artifact_bytes FROM {} WHERE id=%s AND state='active'").format(art_tbl),
                            (idx_uid,),
                        ).fetchone()
                        if arow and arow.get("artifact_bytes"):
                            idx_b = bytes(arow["artifact_bytes"])
                            if is_cas_delta_bytes(idx_b):
                                idx_b = resolve_cas_artifact_bytes(
                                    conn,
                                    schema,
                                    raw_bytes=idx_b,
                                    metadata=arow.get("metadata") if isinstance(arow.get("metadata"), dict) else None,
                                    artifact_id=arow["id"],
                                    project_id=native_project_id,
                                    block_id=native_block_id,
                                    pack_family="net_route",
                                )
                            parsed_nr = decode_net_route_index_artifact(idx_b)
                            preferred_shas = [ck.sha256 for ck in parsed_nr.chunks]
                            if want_net_route_seed:
                                net_route_seed = {
                                    "via_masters": list(parsed_nr.via_masters),
                                    "taper_widths_um": list(parsed_nr.taper_widths_um),
                                    "ndr_names": [rule.name for rule in parsed_nr.ndr_rules],
                                }
                    except Exception:
                        pass
            else:
                parts_list = pk.get("parts") or ()
                direct_shas: list[str] = []
                need_ids: list[UUID] = []
                for part in parts_list:
                    if not isinstance(part, dict):
                        continue
                    sh = str(part.get("sha256") or "").lower()
                    if len(sh) == 64:
                        direct_shas.append(sh)
                    elif part.get("artifact_id"):
                        try:
                            need_ids.append(UUID(str(part["artifact_id"])))
                        except (ValueError, TypeError):
                            pass
                if direct_shas:
                    preferred_shas = direct_shas
                elif need_ids and has_art and art_tbl is not None:
                    prows = conn.execute(
                        sql.SQL(
                            "SELECT COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha "
                            "FROM {} WHERE id = ANY(%s) AND state='active'"
                        ).format(art_tbl),
                        (need_ids,),
                    ).fetchall()
                    preferred_shas = [
                        str(pr["logical_sha"]).lower()
                        for pr in prows
                        if pr.get("logical_sha") and len(str(pr["logical_sha"])) == 64
                    ]
        if preferred_shas and not want_index_plan:
            break

    prev_index_info: dict[str, Any] | None = None
    ckpt_index_info: dict[str, Any] | None = None
    if want_index_plan and candidate_index_ids and has_art and art_tbl is not None:
        uniq_ids = list(dict.fromkeys(candidate_index_ids))
        irows = conn.execute(
            sql.SQL(
                "SELECT id, encode(sha256, 'hex') AS sha_hex, byte_length, metadata FROM {} "
                "WHERE id = ANY(%s) AND state='active' "
                "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
            ).format(art_tbl),
            (uniq_ids,),
        ).fetchall()
        by_uid = {r["id"]: r for r in irows}
        for uid in uniq_ids:
            ir = by_uid.get(uid)
            if ir is None:
                continue
            m = ir.get("metadata") if isinstance(ir.get("metadata"), dict) else {}
            info = {
                "id": str(ir["id"]),
                "sha256": str(m.get("sha256") or ir.get("sha_hex") or "").lower(),
                "byte_length": int(m.get("logical_byte_length") or ir.get("byte_length") or 0),
                "rev_chain_len": max(0, int(m.get("rev_chain_len") or 0)),
                "rev_checkpoint": bool(m.get("rev_checkpoint", False)),
            }
            if info["rev_checkpoint"]:
                if ckpt_index_info is None:
                    ckpt_index_info = info
            elif prev_index_info is None:
                prev_index_info = info
            if prev_index_info is not None and ckpt_index_info is not None:
                break

    return preferred_shas, prev_index_info, ckpt_index_info, net_route_seed


def check_missing_floorplan_cas_chunks(
    db: Any,
    settings: Any,
    body: FloorplanCasMissingInput,
) -> dict[str, Any]:
    """Step 1 of CAS chunk upload: return missing SHAs plus optional lightweight VWP reverse-delta & index plan."""
    _require_cas_pack_family_enabled(body.pack_family)
    try:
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
        area_pid = scope["area_project_id"]
        area_bid = scope["area_block_id"]
        native_pid = scope["native_project_id"]
        native_bid = scope["native_block_id"]
        net_ver = scope["net_ver"]
        revision = scope["revision"]
        eco_num = scope["eco_num"]
    except DomainError:
        if not body.want_net_route_seed:
            raise
        resolved = _resolve_project_block_for_overlay(db, body)
        if resolved is None:
            return {
                "backend": "design_artifact",
                "pack_family": body.pack_family,
                "total": 0,
                "existing_count": 0,
                "missing_count": 0,
                "existing_sha256s": [],
                "missing_sha256s": [],
                "net_route_seed": None,
            }
        area_pid, area_bid, native_pid, native_bid, net_ver, revision, eco_num = resolved

    unique_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if s and len(s.strip()) == 64))
    reverse_plan: dict[str, Any] | None = None
    index_plan: dict[str, Any] | None = None
    net_route_seed: dict[str, Any] | None = None
    with db.connect() as conn:
        backend, existing = find_existing_cas_chunks(
            conn,
            settings.db_schema,
            project_id=native_pid,
            block_id=native_bid,
            pack_family=body.pack_family,
            sha256_hexes=unique_shas,
        )
        missing = [h for h in unique_shas if h not in existing]
        if body.want_reverse_plan or body.want_index_plan or body.want_net_route_seed:
            pref_shas, prev_idx, ckpt_idx, nr_seed = _find_prev_floorplan_pack_targets(
                conn,
                settings.db_schema,
                area_project_id=area_pid,
                area_block_id=area_bid,
                native_project_id=native_pid,
                native_block_id=native_bid,
                net_ver=net_ver,
                revision=revision,
                cur_eco=eco_num,
                pack_family=body.pack_family,
                want_index_plan=body.want_index_plan,
                want_net_route_seed=body.want_net_route_seed,
            )
            net_route_seed = nr_seed
            if body.want_reverse_plan:
                tbl_ok = conn.execute(
                    "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
                ).fetchone()
                use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
                reverse_plan = plan_reverse_deltas(
                    conn,
                    settings.db_schema,
                    project_id=native_pid,
                    block_id=native_bid,
                    pack_family=body.pack_family,
                    all_requested_shas=unique_shas,
                    missing_shas=missing,
                    part_sketches=body.part_sketches,
                    part_sizes=body.part_sizes,
                    preferred_target_shas=pref_shas,
                    artifact_kind="routing",
                    use_temp_fallback=use_fb,
                    checkpoint_stride=body.checkpoint_stride,
                )
            if body.want_index_plan:
                index_plan = plan_index_reverse_delta(
                    prev_index=prev_idx,
                    ckpt_index=ckpt_idx,
                    new_index_sha=body.index_sha256,
                    checkpoint_stride=body.checkpoint_stride,
                )

    out: dict[str, Any] = {
        "backend": backend,
        "pack_family": body.pack_family,
        "total": len(unique_shas),
        "existing_count": len(existing),
        "missing_count": len(missing),
        "existing_sha256s": sorted(existing),
        "missing_sha256s": missing,
    }
    if reverse_plan is not None:
        out["reverse_plan"] = reverse_plan
    if index_plan is not None:
        out["index_plan"] = index_plan
    if body.want_net_route_seed:
        out["net_route_seed"] = net_route_seed
    return out


def ingest_floorplan_cas_chunks_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCasBatchInput,
    actor: str,
) -> dict[str, Any]:
    """Step 2 of CAS chunk upload: validate & store a `DAFPBAT1` batch of missing chunks idempotently."""
    _require_cas_pack_family_enabled(body.pack_family)
    reject_raw_def_or_lef(raw_bytes, filename)
    entries = unpack_cas_chunk_batch(raw_bytes)
    write_items: list[CasChunkWriteItem] = []
    extra_meta_by_sha: dict[str, dict[str, Any]] = {}
    std_spec = _STANDARD_PACK_SPECS_BY_FAMILY.get(body.pack_family)
    for sha_hex, chunk_payload in entries:
        codec_code = 1
        if body.pack_family == "net_route":
            _, atype, codec_code, _ = unpack_net_route_frame(chunk_payload)
            if atype == NET_ROUTE_ARTIFACT_TYPE_CHUNK:
                pass
            elif atype == NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE:
                decode_net_route_tombstone_artifact(chunk_payload)
                extra_meta_by_sha[sha_hex] = {"artifact_type": "tombstone"}
            elif atype == NET_ROUTE_ARTIFACT_TYPE_DIGEST:
                validate_net_route_digest_artifact(chunk_payload)
                extra_meta_by_sha[sha_hex] = {"artifact_type": "digest"}
            else:
                raise DomainError(
                    "CAS net_route batch entry is not a valid DAFPNET1 chunk/tombstone/digest artifact.",
                    code="invalid_net_route_pack",
                    status_code=422,
                )
        elif std_spec is not None:
            reject_raw_def_or_lef(chunk_payload, filename)
            _, frame_type, _ = std_spec.unpack_frame(chunk_payload)
            if frame_type != std_spec.part_frame_type:
                raise DomainError(
                    f"CAS {body.pack_family} batch entry is not a valid {std_spec.label_lower} part artifact.",
                    code=std_spec.invalid_code,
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
            skip_server_delta=bool(body.skip_server_delta),
            part_sketches=body.part_sketches,
            part_chain_lens=body.part_chain_lens,
            extra_meta_by_sha=extra_meta_by_sha or None,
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
        "pack_family": "net_route",
        "artifact_type": "index",
        "chunk_count": len(parsed_index.chunks),
        "format_version": body.format_version,
        "sha256": actual_sha,
        "logical_byte_length": len(raw_bytes),
        "delta_depth": 0,
        "rev_chain_len": max(0, int(body.rev_chain_len or 0)),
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
        clean_digest_shas = list(
            dict.fromkeys(s.strip().lower() for s in (body.digest_shas or []) if isinstance(s, str) and len(s.strip()) == 64)
        )
        required_shas: list[str] = list(chunk_shas)
        if parsed_index.overlay is not None:
            required_shas.append(parsed_index.overlay.parent_index_sha256)
            required_shas.append(parsed_index.overlay.base_index_sha256)
            if parsed_index.overlay.tombstone_sha256:
                required_shas.append(parsed_index.overlay.tombstone_sha256)
        required_shas.extend(clean_digest_shas)
        required_unique = list(dict.fromkeys(required_shas))
        cas_backend, existing_chunks = find_existing_cas_chunks(
            conn,
            schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family="net_route",
            sha256_hexes=required_unique,
        )
        missing_shas = [h for h in required_unique if h not in existing_chunks]
        if missing_shas:
            raise DomainError(
                f"Net-route pack is missing {len(missing_shas)} CAS artifact(s); upload missing chunks/tombstones/digests via /chunks/batch first.",
                code="net_route_pack_incomplete",
                status_code=409,
            )

        # Idempotently mirror this immutable index frame into CAS ONLY when overlay mode is active
        # (unified reverse-delta mode does not need duplicate CAS index mirroring).
        if parsed_index.overlay is not None or clean_digest_shas:
            put_cas_chunks_batch(
                conn,
                schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                area_project_id=scope["area_project_id"],
                pack_family="net_route",
                items=[
                    CasChunkWriteItem(
                        sha256_hex=actual_sha,
                        chunk_bytes=raw_bytes,
                        codec=1,
                        raw_byte_length=len(raw_bytes),
                    )
                ],
                actor=actor,
                skip_server_delta=True,
                extra_meta_by_sha={actual_sha: {"artifact_type": "index"}},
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
        ov = parsed_index.overlay
        ov_depth = int(ov.depth) if ov is not None else 0
        tomb_bytes_len = int(ov.tombstone_byte_length) if ov is not None else 0
        own_net_cnt = int(ov.own_net_count) if ov is not None else int(t.net_count)
        net_route_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "index_sha256": actual_sha,
            "cas_backend": cas_backend,
            "source_tool": parsed_index.source_tool,
            "includes_clock_nets": parsed_index.includes_clock_nets,
            "die_bbox_um": list(parsed_index.die_bbox_um),
            "dbu_per_micron": float(parsed_index.dbu_per_micron),
            "metal_layers": parsed_index.metal_layers,
            "ndr_rule_count": len(parsed_index.ndr_rules),
            "chunk_count": t.chunk_count,
            "net_count": t.net_count,
            "own_net_count": own_net_cnt,
            "segment_count": t.segment_count,
            "via_total_count": t.via_total_count,
            "via_exception_count": t.via_exception_count,
            "ndr_net_count": t.ndr_net_count,
            "taper_exception_count": t.taper_exception_count,
            "compressed_chunk_bytes": t.compressed_chunk_bytes,
            "uncompressed_chunk_bytes": t.uncompressed_chunk_bytes,
            "tombstone_bytes": tomb_bytes_len,
            "index_bytes": len(raw_bytes),
            "total_bytes": len(raw_bytes) + t.compressed_chunk_bytes + tomb_bytes_len,
            "total_wirelength_um": t.total_wirelength_um,
            "overlay_depth": ov_depth,
            "parent_index_sha256": ov.parent_index_sha256 if ov is not None else None,
            "base_index_sha256": ov.base_index_sha256 if ov is not None else actual_sha,
            "tombstone_sha256": ov.tombstone_sha256 if ov is not None else None,
            "ancestor_layer_net_counts": list(ov.ancestor_layer_net_counts) if ov is not None else [],
            "parent_fp_ver": ov.parent_fp_ver if ov is not None else None,
            "digest_shas": clean_digest_shas,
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

        # Rolling anchor digest retention: keep active digest_shas on at most 1 latest anchor per depth
        # within this (project, block, net_ver, revision, includes_clock_nets); older superseded digests
        # are detached so Mark-and-Sweep GC reclaims them while keeping all chunks/tombstones/indices intact.
        if clean_digest_shas:
            _trim_superseded_net_route_digests(
                db,
                conn,
                schema,
                area_project_id=scope["area_project_id"],
                area_block_id=scope["area_block_id"],
                keep_fp_id=existing_fp["id"],
                net_ver=scope["net_ver"],
                revision=scope["revision"],
                includes_clock_nets=bool(parsed_index.includes_clock_nets),
                new_depth=ov_depth,
                actor=actor,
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


def _trim_superseded_net_route_digests(
    db: Any,
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    keep_fp_id: UUID,
    net_ver: str | None,
    revision: str | None,
    includes_clock_nets: bool,
    new_depth: int,
    actor: str,
) -> None:
    """Detach superseded `digest_shas` on older anchor fp_versions in the same revision (rolling GC)."""
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, version_id, upload_id, payload FROM {} "
            "WHERE record_type='fp_version' AND state='active' "
            "AND project_id=%s AND block_id=%s AND id <> %s"
        ).format(tr_tbl),
        (area_project_id, area_block_id, keep_fp_id),
    ).fetchall()
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    for r in rows:
        p = r.get("payload") or {}
        if not isinstance(p, dict):
            continue
        if (str(p.get("net_ver") or "").strip() != nv_norm) or (str(p.get("revision") or "").strip() != rev_norm):
            continue
        nrp = p.get("net_route_pack")
        if not isinstance(nrp, dict):
            continue
        dshas = nrp.get("digest_shas")
        if not dshas:
            continue
        if bool(nrp.get("includes_clock_nets", False)) != bool(includes_clock_nets):
            continue
        old_depth = int(nrp.get("overlay_depth") or 0)
        # New L0 base supersedes all older anchors in this revision; otherwise supersede same-or-deeper anchors
        if new_depth == 0 or old_depth >= new_depth:
            new_nrp = dict(nrp)
            new_nrp["digest_shas"] = []
            new_p = dict(p)
            new_p["net_route_pack"] = new_nrp
            db.update_record(
                conn,
                r["id"],
                actor,
                version_id=r["version_id"],
                upload_id=r["upload_id"],
                payload=new_p,
            )


def _resolve_project_block_for_overlay(
    db: Any,
    body: _VersionScopeBase,
) -> tuple[UUID, UUID, str, str, str | None, str | None, str | None] | None:
    """Resolve `(area_project_id, area_block_id, native_pid, native_bid, net_ver, revision, eco_num)`
    even before a brand-new ECO version is registered in the catalog."""
    try:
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
        return (
            scope["area_project_id"],
            scope["area_block_id"],
            scope["native_project_id"],
            scope["native_block_id"],
            scope["net_ver"],
            scope["revision"],
            scope["eco_num"],
        )
    except DomainError:
        pass
    try:
        area_projects, area_blocks, _ = active_area_catalog_rows(db)
        ap, ab = resolve_area_only_project_and_block(
            area_projects, area_blocks, project=body.project, block=body.block
        )
        ap_id = UUID(str(ap["id"]))
        ab_id = UUID(str(ab["id"]))
        native_pid = str((ap.get("payload") or {}).get("sanity_project_id") or ap_id)
        native_bid = str((ab.get("payload") or {}).get("sanity_block_id") or ab_id)
        return (ap_id, ab_id, native_pid, native_bid, body.net_ver, body.revision, body.eco_num)
    except DomainError:
        return None


def list_floorplan_net_route_anchors(
    db: Any,
    settings: Any,
    body: FloorplanNetRouteAnchorsInput,
) -> dict[str, Any]:
    """Return active overlay anchor candidates (with rolling `digest_shas`) for the same revision."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)
    resolved = _resolve_project_block_for_overlay(db, body)
    if resolved is None:
        return {"anchors": [], "max_depth": int(body.max_depth)}
    area_pid, area_bid, native_pid, native_bid, net_ver, revision, cur_eco = resolved
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()
    schema = settings.db_schema
    anchors_by_depth: dict[int, tuple[Any, dict[str, Any]]] = {}

    with db.connect() as conn:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, updated_at, created_at, payload FROM {} "
                "WHERE record_type='fp_version' AND state='active' "
                "AND project_id=%s AND block_id=%s "
                "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 200"
            ).format(tr_tbl),
            (area_pid, area_bid),
        ).fetchall()

        # Verify digest + index CAS existence in one batch before advertising anchors
        raw_cands: list[tuple[int, int, dict[str, Any]]] = []
        all_check_shas: list[str] = []
        for rank_rev, row in enumerate(rows):
            p = row.get("payload") or {}
            if not isinstance(p, dict):
                continue
            if nv_norm and str(p.get("net_ver") or "").strip() != nv_norm:
                continue
            if rev_norm and str(p.get("revision") or "").strip() != rev_norm:
                continue
            row_eco = str(p.get("eco_num") or p.get("design_stage") or "").strip().lower()
            if cur_eco_norm and row_eco == cur_eco_norm:
                continue
            nrp = p.get("net_route_pack")
            if not isinstance(nrp, dict):
                continue
            dshas = [str(s).lower() for s in (nrp.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
            idx_sha = str(nrp.get("index_sha256") or "").lower()
            base_sha = str(nrp.get("base_index_sha256") or idx_sha).lower()
            if not dshas or len(idx_sha) != 64 or len(base_sha) != 64:
                continue
            if bool(nrp.get("includes_clock_nets", False)) != bool(body.includes_clock_nets):
                continue
            adepth = int(nrp.get("overlay_depth") or 0)
            if adepth < 0 or adepth >= int(body.max_depth):
                continue
            if adepth in anchors_by_depth:
                continue
            anc_counts = list(nrp.get("ancestor_layer_net_counts") or [])
            if len(anc_counts) != adepth:
                continue
            own_cnt = int(nrp.get("own_net_count") if nrp.get("own_net_count") is not None else nrp.get("net_count", 0))
            cand = {
                "fp_ver": str(p.get("fp_ver") or ""),
                "eco_num": p.get("eco_num"),
                "pack_id": str(nrp.get("pack_id") or ""),
                "index_sha256": idx_sha,
                "base_index_sha256": base_sha,
                "depth": adepth,
                "ancestor_layer_net_counts": [int(x) for x in anc_counts],
                "own_net_count": own_cnt,
                "effective_net_count": int(nrp.get("net_count") or own_cnt),
                "includes_clock_nets": bool(nrp.get("includes_clock_nets", False)),
                "die_bbox_um": nrp.get("die_bbox_um"),
                "dbu_per_micron": nrp.get("dbu_per_micron"),
                "digest_shas": dshas,
                "order_rank": 10_000 - rank_rev,
            }
            anchors_by_depth[adepth] = (row, cand)
            raw_cands.append((adepth, rank_rev, cand))
            all_check_shas.append(idx_sha)
            all_check_shas.extend(dshas)

        valid_anchors: list[dict[str, Any]] = []
        if raw_cands:
            _, existing_shas = find_existing_cas_chunks(
                conn,
                schema,
                project_id=native_pid,
                block_id=native_bid,
                pack_family="net_route",
                sha256_hexes=all_check_shas,
            )
            for _, _, cand in sorted(raw_cands, key=lambda x: (x[0], -x[1]), reverse=True):
                if cand["index_sha256"] in existing_shas and all(s in existing_shas for s in cand["digest_shas"]):
                    valid_anchors.append(cand)

    return {
        "project": body.project,
        "block": body.block,
        "net_ver": net_ver,
        "revision": revision,
        "max_depth": int(body.max_depth),
        "anchors": valid_anchors,
    }


def fetch_floorplan_cas_digest_batch(
    db: Any,
    settings: Any,
    body: FloorplanCasFetchInput,
) -> bytes:
    """Serve either legacy `NETD` digest shards (`purpose='digest'`) OR raw L0 targets for VWP Reverse Delta (`purpose='reverse_delta'`)."""
    _require_cas_pack_family_enabled(body.pack_family)
    resolved = _resolve_project_block_for_overlay(db, body)
    if resolved is None:
        raise DomainError("Project/block scope not found for CAS fetch.", code="scope_not_found", status_code=404)
    _, _, native_pid, native_bid, _, _, _ = resolved
    req_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if isinstance(s, str) and len(s.strip()) == 64))
    req_aids: list[UUID] = []
    for raw_aid in body.artifact_ids or ():
        try:
            req_aids.append(UUID(str(raw_aid)))
        except (ValueError, TypeError):
            pass

    if body.purpose == "reverse_delta":
        if not req_shas and not req_aids:
            raise DomainError("At least one valid SHA-256 or artifact_id is required.", code="invalid_request", status_code=422)
        entries: list[tuple[str, bytes]] = []
        seen_shas: set[str] = set()
        with db.connect() as conn:
            if req_shas:
                found = read_raw_cas_l0_chunks(
                    conn,
                    settings.db_schema,
                    project_id=native_pid,
                    block_id=native_bid,
                    pack_family=body.pack_family,
                    sha256_hexes=req_shas,
                )
                for sh in req_shas:
                    raw = found.get(sh)
                    if raw is not None and sh not in seen_shas:
                        seen_shas.add(sh)
                        entries.append((sh, raw))
            if req_aids:
                tbl_ok = conn.execute(
                    "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
                ).fetchone()
                if tbl_ok and tbl_ok["ok"]:
                    tbl = sql.Identifier(settings.db_schema, "di_design_artifact")
                    irows = conn.execute(
                        sql.SQL(
                            "SELECT encode(sha256, 'hex') AS sha_hex, artifact_bytes FROM {} "
                            "WHERE id = ANY(%s) AND project_id=%s AND block_id=%s AND state='active' "
                            "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                        ).format(tbl),
                        (req_aids, native_pid, native_bid),
                    ).fetchall()
                    for ir in irows:
                        raw = bytes(ir["artifact_bytes"]) if ir.get("artifact_bytes") is not None else b""
                        sh = str(ir.get("sha_hex") or "").lower()
                        if raw and len(sh) == 64 and not is_cas_delta_bytes(raw) and sh not in seen_shas:
                            seen_shas.add(sh)
                            entries.append((sh, raw))
        return pack_cas_chunk_batch(entries)

    # Legacy `purpose == "digest"` path (strictly `DAFPNET1` type=4 NETD digest shards)
    if body.pack_family != "net_route":
        raise DomainError("Digest fetch is only supported for net_route.", code="invalid_request", status_code=422)
    if not req_shas:
        raise DomainError("At least one valid SHA-256 is required.", code="invalid_request", status_code=422)

    with db.connect() as conn:
        found = read_cas_chunk_bytes(
            conn,
            settings.db_schema,
            project_id=native_pid,
            block_id=native_bid,
            pack_family=body.pack_family,
            sha256_hexes=req_shas,
        )

    entries = []
    for sh in req_shas:
        raw = found.get(sh)
        if raw is None:
            raise DomainError(f"Requested digest shard {sh[:12]} not found.", code="digest_not_found", status_code=404)
        _, atype, _, _ = unpack_net_route_frame(raw)
        if atype != NET_ROUTE_ARTIFACT_TYPE_DIGEST:
            raise DomainError("CAS fetch endpoint serves NETD digest artifacts only.", code="forbidden_artifact_type", status_code=403)
        entries.append((sh, raw))
    return pack_cas_chunk_batch(entries)


def ingest_floorplan_reverse_deltas_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCasReverseDeltaInput,
    actor: str,
) -> dict[str, Any]:
    """Commit VWP-computed `DAFPDLT1` reverse deltas onto active L0 targets with ZERO bridge decompression/XDelta CPU."""
    _require_cas_pack_family_enabled(body.pack_family)
    reject_raw_def_or_lef(raw_bytes, filename)
    unpacked = unpack_cas_chunk_batch(raw_bytes)
    by_phys_sha: dict[str, bytes] = {psh.lower(): dbytes for psh, dbytes in unpacked}

    # Index links take explicit `(target_artifact_id, base_artifact_id, delta_sha256)` entries;
    # remaining batch entries are CAS part reverse deltas keyed by their DAFPDLT1 header `orig_sha`.
    consumed_phys: set[str] = set()
    index_entries: list[tuple[UUID, UUID, bytes]] = []
    for lk in body.index_links or ():
        if not isinstance(lk, dict):
            continue
        try:
            t_uid = UUID(str(lk.get("target_artifact_id") or ""))
            b_uid = UUID(str(lk.get("base_artifact_id") or ""))
        except (ValueError, TypeError):
            continue
        d_sha = str(lk.get("delta_sha256") or "").lower()
        dbytes = by_phys_sha.get(d_sha)
        if dbytes is not None and is_cas_delta_bytes(dbytes):
            consumed_phys.add(d_sha)
            index_entries.append((t_uid, b_uid, dbytes))

    part_entries: list[tuple[str, bytes]] = []
    for psh, dbytes in unpacked:
        if psh.lower() in consumed_phys or not is_cas_delta_bytes(dbytes):
            continue
        _, _, orig_sha = inspect_cas_delta_header(dbytes)
        part_entries.append((orig_sha, dbytes))

    freeze_idx_uids: list[UUID] = []
    for raw_fid in body.freeze_index_ids or ():
        try:
            freeze_idx_uids.append(UUID(str(raw_fid)))
        except (ValueError, TypeError):
            pass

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
        tbl_ok = conn.execute(
            "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
        ).fetchone()
        use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
        res = apply_reverse_deltas_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            delta_entries=part_entries,
            freeze_shas=body.freeze_shas,
            index_delta_entries=index_entries,
            freeze_index_ids=freeze_idx_uids,
            artifact_kind="routing",
            use_temp_fallback=use_fb,
            actor=actor,
        )
    return {"pack_family": body.pack_family, **res}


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
        for pack_key in ("cell_pack", "cell_name_pack", "pin_pack", "pmk_pack", "cts_pack", "routing_pack", "scan_pack", "net_route_pack"):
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
    visited_nr_indices: set[tuple[str, str, str]] = set()
    for row in rows:
        payload = row.get("payload") or {}
        if not isinstance(payload, dict):
            continue
        pid = str(payload.get("native_project_id") or "")
        bid = str(payload.get("native_block_id") or "")
        if not pid or not bid:
            continue

        def _load_idx_bytes(idx_id_raw: Any, pfamily: str | None = None) -> bytes | None:
            try:
                idx_uid = UUID(str(idx_id_raw))
            except (ValueError, TypeError):
                return None
            if has_art and art_tbl is not None:
                arow = conn.execute(
                    sql.SQL("SELECT id, metadata, artifact_bytes FROM {} WHERE id=%s").format(art_tbl),
                    (idx_uid,),
                ).fetchone()
                if arow and arow.get("artifact_bytes"):
                    raw_idx = bytes(arow["artifact_bytes"])
                    if is_cas_delta_bytes(raw_idx):
                        raw_idx = resolve_cas_artifact_bytes(
                            conn,
                            schema,
                            raw_bytes=raw_idx,
                            metadata=arow.get("metadata") if isinstance(arow.get("metadata"), dict) else None,
                            artifact_id=arow["id"],
                            project_id=pid,
                            block_id=bid,
                            pack_family=pfamily,
                        )
                    return raw_idx
            if is_temp_fallback_enabled():
                trow = temp_get_artifact(conn, schema, idx_uid, include_bytes=True)
                if trow and trow.get("artifact_bytes"):
                    raw_idx = bytes(trow["artifact_bytes"])
                    if is_cas_delta_bytes(raw_idx):
                        raw_idx = resolve_cas_artifact_bytes(
                            conn,
                            schema,
                            raw_bytes=raw_idx,
                            metadata=trow.get("metadata") if isinstance(trow.get("metadata"), dict) else None,
                            artifact_id=idx_uid,
                            project_id=pid,
                            block_id=bid,
                            pack_family=pfamily,
                        )
                    return raw_idx
            return None

        nrp = payload.get("net_route_pack")
        if isinstance(nrp, dict) and nrp.get("index_artifact_id"):
            for dsha in nrp.get("digest_shas") or ():
                if isinstance(dsha, str) and len(dsha) == 64:
                    referenced.add((pid, bid, "net_route", dsha.lower()))
            idx_bytes = _load_idx_bytes(nrp["index_artifact_id"])
            if idx_bytes is not None:
                try:
                    cur_idx_sha = sha256(idx_bytes).hexdigest()
                    referenced.add((pid, bid, "net_route", cur_idx_sha))
                    cur_idx: Any = decode_net_route_index_artifact(idx_bytes)
                    hops = 0
                    while cur_idx is not None and hops <= 16:
                        hops += 1
                        for ck in cur_idx.chunks:
                            referenced.add((pid, bid, "net_route", ck.sha256))
                        ov = getattr(cur_idx, "overlay", None)
                        if ov is None:
                            break
                        if ov.tombstone_sha256:
                            referenced.add((pid, bid, "net_route", ov.tombstone_sha256))
                        referenced.add((pid, bid, "net_route", ov.base_index_sha256))
                        p_sha = ov.parent_index_sha256
                        referenced.add((pid, bid, "net_route", p_sha))
                        p_key = (pid, bid, p_sha)
                        if p_key in visited_nr_indices:
                            break
                        visited_nr_indices.add(p_key)
                        p_map = read_cas_chunk_bytes(
                            conn, schema, project_id=pid, block_id=bid, pack_family="net_route", sha256_hexes=[p_sha]
                        )
                        p_raw = p_map.get(p_sha)
                        if p_raw is None:
                            break
                        cur_idx = decode_net_route_index_artifact(p_raw)
                except Exception:
                    pass

        for pfamily, pspec in _STANDARD_PACK_SPECS_BY_FAMILY.items():
            pinfo = payload.get(pspec.payload_key)
            if not isinstance(pinfo, dict) or not pinfo.get("index_artifact_id"):
                continue
            idx_bytes = _load_idx_bytes(pinfo["index_artifact_id"])
            if idx_bytes is None:
                continue
            try:
                pidx = pspec.decode_index(idx_bytes)
                for pref in pidx.parts:
                    referenced.add((pid, bid, pfamily, pref.sha256))
            except Exception:
                pass

    # Protect active DATIM2 `timing_pack` CAS chunks referenced by active `tm_summary` records
    tm_rows = conn.execute(
        sql.SQL("SELECT payload FROM {} WHERE record_type='tm_summary' AND state <> 'archived'").format(tr_tbl)
    ).fetchall()
    for trow in tm_rows:
        tpayload = trow.get("payload") or {}
        if not isinstance(tpayload, dict):
            continue
        tpid = str(tpayload.get("native_project_id") or "")
        tbid = str(tpayload.get("native_block_id") or "")
        tpk = tpayload.get("timing_pack")
        if not tpid or not tbid or not isinstance(tpk, dict):
            continue
        for pref in tpk.get("parts") or ():
            if isinstance(pref, dict) and pref.get("sha256"):
                referenced.add((tpid, tbid, "timing_pack", str(pref["sha256"]).lower()))

    # Protect active `netlist_pack` (with transitive overlay chains + digests) and `sdc_pack` CAS chunks
    if has_art and art_tbl is not None:
        c_rows = conn.execute(
            sql.SQL(
                "SELECT id, project_id, block_id, view_name, sha256, metadata, artifact_bytes FROM {} "
                "WHERE artifact_kind='other' AND state <> 'archived' "
                "AND (view_name = %s OR view_name LIKE %s)"
            ).format(art_tbl),
            (NETLIST_INDEX_VIEW, f"{SDC_INDEX_VIEW}%"),
        ).fetchall()
        visited_nl_indices: set[tuple[str, str, str]] = set()
        for crow in c_rows:
            cpid = str(crow.get("project_id") or "")
            cbid = str(crow.get("block_id") or "")
            cvn = str(crow.get("view_name") or "")
            cbytes = crow.get("artifact_bytes")
            cmeta = crow.get("metadata") or {}
            if not cpid or not cbid or not cbytes:
                continue
            raw_b = bytes(cbytes)
            if is_cas_delta_bytes(raw_b):
                try:
                    raw_b = resolve_cas_artifact_bytes(
                        conn,
                        schema,
                        raw_bytes=raw_b,
                        metadata=cmeta if isinstance(cmeta, dict) else None,
                        artifact_id=crow["id"],
                        project_id=cpid,
                        block_id=cbid,
                        pack_family="netlist_pack" if cvn == NETLIST_INDEX_VIEW else "sdc_pack",
                        artifact_kind="other",
                    )
                except Exception:
                    continue
            if cvn == NETLIST_INDEX_VIEW:
                for dsha in (cmeta.get("digest_shas") or () if isinstance(cmeta, dict) else ()):
                    if isinstance(dsha, str) and len(dsha) == 64:
                        referenced.add((cpid, cbid, "netlist_pack", dsha.lower()))
                try:
                    cur_sha = sha256(raw_b).hexdigest()
                    referenced.add((cpid, cbid, "netlist_pack", cur_sha))
                    cur_nl: Any = decode_netlist_index(raw_b)
                    for _ in range(16):
                        for pref in cur_nl.parts:
                            referenced.add((cpid, cbid, "netlist_pack", pref.sha256))
                        ov_nl = getattr(cur_nl, "overlay", None)
                        if ov_nl is None:
                            break
                        if ov_nl.tombstone_sha256:
                            referenced.add((cpid, cbid, "netlist_pack", ov_nl.tombstone_sha256))
                        referenced.add((cpid, cbid, "netlist_pack", ov_nl.base_index_sha256))
                        psha = ov_nl.parent_index_sha256
                        referenced.add((cpid, cbid, "netlist_pack", psha))
                        pkey = (cpid, cbid, psha)
                        if pkey in visited_nl_indices:
                            break
                        visited_nl_indices.add(pkey)
                        prow = conn.execute(
                            sql.SQL(
                                "SELECT artifact_bytes FROM {} WHERE project_id=%s AND block_id=%s "
                                "AND COALESCE(version_id,'')=%s AND COALESCE(design_stage,'')=%s "
                                "AND artifact_kind='other' AND view_name=%s AND state='active' LIMIT 1"
                            ).format(art_tbl),
                            (cpid, cbid, CIRCUIT_CAS_SENTINEL, CIRCUIT_CAS_SENTINEL, circuit_cas_view_name("netlist_pack", psha)),
                        ).fetchone()
                        if not prow or not prow.get("artifact_bytes"):
                            break
                        cur_nl = decode_netlist_index(bytes(prow["artifact_bytes"]))
                except Exception:
                    pass
            elif cvn.startswith(SDC_INDEX_VIEW):
                try:
                    sidx = decode_sdc_index(raw_b)
                    for pref in sidx.parts:
                        referenced.add((cpid, cbid, "sdc_pack", pref.sha256))
                except Exception:
                    pass

    # Transitively protect every DAFPDLT1 delta base artifact across all 9 delta-enabled pack families
    expand_transitive_delta_references(
        conn,
        schema,
        referenced_ids=set(),
        referenced_cas_keys=referenced,
    )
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

    referenced_id_set = set(_collect_referenced_fp_artifact_ids(conn, schema))
    expand_transitive_delta_references(
        conn,
        schema,
        referenced_ids=referenced_id_set,
        referenced_cas_keys=set(),
    )
    referenced_ids = list(referenced_id_set)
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
            f"WHEN {view_expr} LIKE 'pmk_pack:%%' OR {view_expr} LIKE '%%:pmk_pack:%%' THEN 'pmk_pack'",
            f"WHEN {view_expr} LIKE 'cts_pack:%%' OR {view_expr} LIKE '%%:cts_pack:%%' THEN 'cts_pack'",
            f"WHEN {view_expr} LIKE 'routing_pack:%%' OR {view_expr} LIKE '%%:routing_pack:%%' THEN 'routing_pack'",
            f"WHEN {view_expr} LIKE 'scan_pack:%%' OR {view_expr} LIKE '%%:scan_pack:%%' THEN 'scan_pack'",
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
