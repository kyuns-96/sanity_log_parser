"""Extract Floorplan SVG + Scene + Cell/CTS/Routing packs locally from DEF/LEF on VWP and upload via VWP-bridge.

SECURITY & DB BOUNDARY:
- Raw DEF/LEF files are parsed strictly locally on VWP and NEVER transmitted over HTTP or stored in PostgreSQL.
- Uses the exact same Design Atlas catalog identity (`--project`, `--block`, `--net-ver`, `--revision`,
  `--layout`, `--eco-num`) as Area/Power & Sanity, with no separate `--step` axis.
  Pass PnR stages (`syn`, `place`, `cts`, `psyn`, `route`, `route_opt`, `chip_finish`) and
  post-`chip_finish` ECOs (`eco00`..`eco99` or any company `eco_num`) directly in `--eco-num`.

Single-step example:
  python -m vwp.floorplan \\
    --project PROJ --block BLK \\
    --net-ver NET_04 --revision rev2 --layout POST --eco-num cts --register-version \\
    --tool fc \\
    --def block.def.gz --lef macros.lef \\
    --url https://vwp-bridge.internal:8081

Split LSF (parse/build) -> Login node (upload) example:
  # 1) On LSF compute node (no bridge network required):
  python -m vwp.floorplan \\
    --project PROJ --block BLK \\
    --net-ver NET_04 --revision rev2 --layout POST --eco-num route --register-version \\
    --tool fc \\
    --def block.def.gz --lef macros.lef \\
    --dry-run-dir ./fp_bundle

  # 2) On Login node (low CPU/RAM, bridge accessible):
  python -m vwp.floorplan \\
    --upload-dir ./fp_bundle \\
    --url https://vwp-bridge.internal:8081
"""
from __future__ import annotations

import argparse
import csv
from dataclasses import dataclass
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys
import time
from typing import Any, Callable, TypeVar
import zlib

import httpx

from common.area_power.jsonutil import dumps, loads
from common.design_steps import (
    call_with_supported_kwargs,
    format_catalog_fp_ver,
    normalize_eco_stage,
)
from common.circuit import (
    CellMetaLibrary,
    NETLIST_ARTIFACT_TYPE_DIGEST,
    NETLIST_ARTIFACT_TYPE_INDEX,
    NETLIST_ARTIFACT_TYPE_PART,
    NETLIST_ARTIFACT_TYPE_TOMBSTONE,
    NETLIST_MAX_OVERLAY_DEPTH,
    NetlistPackIndex,
    build_def_netlist_pack,
    build_netlist_pack,
    decode_netlist_index,
    extract_def_elaborated_netlist,
    pack_netlist_frame,
    unpack_netlist_frame,
)
from common.floorplan._pack_common import compress_zlib_deterministic
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan import (
    ARTIFACT_TYPE_INDEX,
    ARTIFACT_TYPE_PART,
    DEFAULT_INPUT_VIEW_NAME,
    BuiltCellNamePack,
    BuiltCellPack,
    BuiltCtsPack,
    BuiltNetRouteChunk,
    BuiltNetRoutePack,
    BuiltPinPack,
    BuiltPmkPack,
    BuiltRoutingPack,
    BuiltScanPack,
    CELL_NAME_ARTIFACT_TYPE_INDEX,
    CELL_NAME_ARTIFACT_TYPE_PART,
    CELL_NAME_PACK_FORMAT_VERSION,
    CELL_PACK_FORMAT_VERSION,
    CTS_ARTIFACT_TYPE_INDEX,
    CTS_ARTIFACT_TYPE_PART,
    CTS_PACK_FORMAT_VERSION,
    DEFAULT_ROUTING_GRID_SIZE,
    FloorplanScene,
    MAX_HIER_DEPTH,
    MAX_NET_ROUTE_BATCH_BYTES,
    MAX_ROUTING_GRID_SIZE,
    MIN_ROUTING_GRID_SIZE,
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
    TopBusResolver,
    TopBusResolverRegistry,
    apply_bist_map_to_scene,
    build_block_bus_instances,
    build_top_bus_links,
    describe_top_bus_resolver,
    decode_cell_name_index_artifact,
    decode_cts_index_artifact,
    decode_index_artifact,
    decode_net_route_index_artifact,
    decode_pin_index_artifact,
    decode_pmk_index_artifact,
    decode_routing_index_artifact,
    decode_scan_index_artifact,
    extract_and_build_cts_pack,
    extract_and_build_routing_pack,
    extract_and_build_scan_pack,
    extract_def_net_routes_and_routing_pack,
    format_via_filter_log,
    format_via_resolution_log,
    iter_top_def_nets,
    load_scan_map_file,
    pack_cas_chunk_batch,
    pack_cell_name_frame,
    pack_cts_frame,
    pack_frame,
    pack_net_route_frame,
    pack_pin_frame,
    pack_pmk_frame,
    pack_routing_frame,
    pack_scan_frame,
    parse_def_with_all_packs,
    parse_lef_macros,
    parse_lef_tech_routing_rules,
    parse_pdn_spec,
    encode_auto_placement_input_pack,
    synthesize_input_pack_from_scene,
    reject_raw_def_or_lef,
    render_scene_svg,
    unpack_cas_chunk_batch,
    unpack_cell_name_frame,
    unpack_cts_frame,
    unpack_frame,
    unpack_net_route_frame,
    unpack_pin_frame,
    unpack_pmk_frame,
    unpack_routing_frame,
    unpack_scan_frame,
)
from common.floorplan.vwp_reverse_delta import (
    DEFAULT_REVERSE_DELTA_STRIDE,
    VwpCasLocalCache,
    commit_index_reverse_delta,
    default_vwp_cas_cache_dir,
    upload_cas_with_reverse_delta,
)
from vwp.integration.corporate_floorplan import (
    CorporateBlockBusResolverNotConfigured,
    CorporateCellClassifierNotConfigured,
    CorporateClassifierNotConfigured,
    CorporateCtsExtractorNotConfigured,
    CorporateScanResolverNotConfigured,
    CorporateTopBusResolverNotConfigured,
    CorporateViaResolverNotConfigured,
    create_block_bus_resolver,
    create_cell_classifier,
    create_cts_extractor,
    create_macro_classifier,
    create_scan_resolver,
    create_top_bus_resolver,
    create_via_layer_resolver,
    extract_bist_groups,
)

BUNDLE_MANIFEST_FORMAT = "design-atlas.fp-bundle"
BUNDLE_MANIFEST_VERSION = 1
BUNDLE_MANIFEST_FILENAME = "manifest.json"
_EXTRA_IMAGE_MIMES = {
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
}


def _load_bist_map_file(path: Path) -> dict[str, dict[str, str | None] | str]:
    text = path.read_text(encoding="utf-8-sig")
    if path.suffix.lower() == ".json":
        raw = loads(text)
        if not isinstance(raw, dict):
            raise ValueError("JSON --bist-map must be an object mapping inst_path -> bist_group or {bist_group, controller}")
        return raw
    mapping: dict[str, dict[str, str | None] | str] = {}
    reader = csv.DictReader(text.splitlines())
    for row in reader:
        inst = (row.get("inst_name") or row.get("inst_path") or row.get("instance") or "").strip()
        grp = (row.get("bist_group") or row.get("group") or "").strip()
        ctrl = (row.get("controller") or row.get("bist_controller") or "").strip() or None
        if inst and grp:
            mapping[inst] = {"bist_group": grp, "controller": ctrl}
    return mapping


def _parse_extra_image_spec(spec: str) -> tuple[str, str, str, str, bytes]:
    parts = spec.split(":", 2)
    if len(parts) != 3:
        raise ValueError(f"Invalid --extra-image format (expected KIND:VIEW:PATH): {spec}")
    kind, view_name, raw_path = parts[0].strip(), parts[1].strip(), Path(parts[2].strip())
    if not kind or not view_name:
        raise ValueError(f"Invalid --extra-image KIND or VIEW: {spec}")
    if not raw_path.is_file():
        raise ValueError(f"--extra-image file not found: {raw_path}")
    img_bytes = raw_path.read_bytes()
    reject_raw_def_or_lef(img_bytes, raw_path.name)
    mime = _EXTRA_IMAGE_MIMES.get(raw_path.suffix.lower(), "image/png")
    return kind, view_name, mime, raw_path.name, img_bytes


def _safe_bundle_path(bundle_dir: Path, rel_path: str) -> Path:
    base = bundle_dir.resolve()
    target = (base / rel_path).resolve()
    if not target.is_relative_to(base):
        raise ValueError(f"Bundle path escapes bundle directory: {rel_path}")
    return target


def _write_pack_dir(target_dir: Path, ext: str, index_bytes: bytes, parts: list[tuple[int, bytes, str]]) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    for stale in target_dir.glob(f"part_*.{ext}"):
        stale.unlink(missing_ok=True)
    (target_dir / f"index.{ext}").write_bytes(index_bytes)
    for part_no, pbytes, _ in parts:
        (target_dir / f"part_{part_no:04d}.{ext}").write_bytes(pbytes)


def _cell_pack_summary(pack_dir: Path, pack: BuiltCellPack) -> dict[str, Any]:
    total_bytes = len(pack.index_bytes) + sum(len(pb) for _, pb, _ in pack.parts)
    cc = pack.index.totals.cell_count
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": total_bytes,
        "bytes_per_cell": round(total_bytes / cc, 2) if cc > 0 else 0.0,
        "cell_count": cc,
        "ff_count": pack.index.totals.ff_count,
        "lat_count": pack.index.totals.lat_count,
        "node_count": len(pack.index.nodes),
        "chunk_count": len(pack.index.chunks),
    }


def _cell_name_pack_summary(pack_dir: Path, pack: BuiltCellNamePack) -> dict[str, Any]:
    total_bytes = pack.total_bytes
    cc = pack.index.totals.cell_count
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "block_count": pack.index.totals.block_count,
        "parent_count": pack.index.totals.parent_count,
        "index_bytes": len(pack.index_bytes),
        "total_bytes": total_bytes,
        "bytes_per_cell": round(total_bytes / cc, 2) if cc > 0 else 0.0,
        "cell_count": cc,
        "ff_count": pack.index.totals.ff_count,
        "lat_count": pack.index.totals.lat_count,
        "std_count": pack.index.totals.std_count,
        "uncompressed_bytes": pack.index.totals.uncompressed_bytes,
    }


def _pin_pack_summary(pack_dir: Path, pack: BuiltPinPack) -> dict[str, Any]:
    total_bytes = pack.total_bytes
    t = pack.index.totals
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "cell_pack_id": pack.index.cell_pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": total_bytes,
        "pin_layers": pack.index.pin_layers,
        "coord_gcd_dbu": pack.index.coord_gcd_dbu,
        "totals": t.model_dump(mode="python"),
    }


def _pmk_pack_summary(pack_dir: Path, pack: BuiltPmkPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "format_version": pack.index.format_version,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "block_count": len(pack.index.blocks),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "type_summaries": [ts.model_dump(mode="python") for ts in pack.index.type_summaries],
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def _cts_pack_summary(pack_dir: Path, pack: BuiltCtsPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def _scan_pack_summary(pack_dir: Path, pack: BuiltScanPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "source_tool": pack.index.source_tool,
        "has_scan_def": pack.index.has_scan_def,
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def _routing_pack_summary(pack_dir: Path, pack: BuiltRoutingPack) -> dict[str, Any]:
    return {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "grid": f"{pack.index.grid_cols}x{pack.index.grid_rows}",
        "bin_um": [pack.index.bin_um_w, pack.index.bin_um_h],
        "part_count": len(pack.parts),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "layers": [
            {
                "name": l.name,
                "direction": l.direction,
                "pitch_um": l.pitch_um,
                "peak_pct": l.peak_pct,
                "mean_pct": l.mean_pct,
                "p95_pct": l.p95_pct,
                "hotspot_bins": l.hotspot_bins,
                "overflow_bins": l.overflow_bins,
                "compressed_bytes": l.length,
            }
            for l in pack.index.layers
        ],
        "totals": pack.index.totals.model_dump(mode="python"),
    }


def _write_net_route_pack_dir(target_dir: Path, pack: BuiltNetRoutePack) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    chunks_dir = target_dir / "chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "index.fpnet").write_bytes(pack.index_bytes)
    for ck in pack.chunks:
        cpath = chunks_dir / f"{ck.sha256}.fpnet"
        if not cpath.is_file():
            cpath.write_bytes(ck.framed_bytes)
    if pack.tombstone_sha256 and pack.tombstone_bytes:
        tpath = chunks_dir / f"{pack.tombstone_sha256}.fpnet"
        if not tpath.is_file():
            tpath.write_bytes(pack.tombstone_bytes)
    if pack.digest_shards:
        dig_dir = target_dir / "digests"
        dig_dir.mkdir(parents=True, exist_ok=True)
        dshas: list[str] = []
        for dsha, dbytes, _ in pack.digest_shards:
            dshas.append(dsha)
            dpath = dig_dir / f"{dsha}.fpnet"
            if not dpath.is_file():
                dpath.write_bytes(dbytes)
        ov = pack.index.overlay
        anchor_meta = {
            "fp_ver": pack.index.fp_ver,
            "pack_id": pack.index.pack_id,
            "index_sha256": pack.index_sha256,
            "base_index_sha256": ov.base_index_sha256 if ov is not None else pack.index_sha256,
            "depth": int(ov.depth) if ov is not None else 0,
            "ancestor_layer_net_counts": list(ov.ancestor_layer_net_counts) if ov is not None else [],
            "own_net_count": int(ov.own_net_count) if ov is not None else int(pack.index.totals.net_count),
            "includes_clock_nets": bool(pack.index.includes_clock_nets),
            "die_bbox_um": list(pack.index.die_bbox_um),
            "dbu_per_micron": float(pack.index.dbu_per_micron),
            "digest_shas": dshas,
        }
        (target_dir / "anchor_meta.json").write_text(json.dumps(anchor_meta, separators=(",", ":")), encoding="utf-8")


def _net_route_pack_summary(pack_dir: Path, pack: BuiltNetRoutePack) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "includes_clock_nets": pack.index.includes_clock_nets,
        "chunk_count": len(pack.chunks),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": pack.total_bytes,
        "metal_layers": pack.index.metal_layers,
        "ndr_rule_count": len(pack.index.ndr_rules),
        "totals": pack.index.totals.model_dump(mode="python"),
    }
    if pack.index.overlay is not None:
        summary["overlay"] = pack.index.overlay.model_dump(mode="python")
    if pack.overlay_stats is not None:
        summary["overlay_stats"] = dict(pack.overlay_stats)
    if pack.via_resolution_stats is not None:
        summary["via_resolution_stats"] = dict(pack.via_resolution_stats)
    if pack.via_filter_stats is not None:
        summary["via_filter_stats"] = dict(pack.via_filter_stats)
    return summary


def _load_net_route_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltNetRoutePack:
    idx_path = pack_dir / "index.fpnet"
    if not idx_path.is_file():
        raise ValueError(f"Net-route pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Net-route pack index SHA-256 mismatch: {idx_path}")
    index = decode_net_route_index_artifact(idx_bytes)
    chunks_dir = pack_dir / "chunks"
    chunks: list[BuiltNetRouteChunk] = []
    for cref in index.chunks:
        cpath = chunks_dir / f"{cref.sha256}.fpnet"
        if not cpath.is_file():
            cpath = pack_dir / f"{cref.sha256}.fpnet"
        if not cpath.is_file():
            raise ValueError(f"Net-route pack chunk {cref.chunk_no} ({cref.sha256[:12]}) not found in {pack_dir}")
        cbytes = cpath.read_bytes()
        reject_raw_def_or_lef(cbytes, cpath.name)
        _, atype, _, _ = unpack_net_route_frame(cbytes)
        if atype != NET_ROUTE_ARTIFACT_TYPE_CHUNK:
            raise ValueError(f"Net-route pack chunk {cref.chunk_no} has invalid frame type: {cpath}")
        csha = sha256(cbytes).hexdigest()
        if len(cbytes) != cref.byte_length or csha != cref.sha256:
            raise ValueError(f"Net-route pack chunk {cref.chunk_no} checksum/size mismatch: {cpath}")
        chunks.append(
            BuiltNetRouteChunk(
                chunk_no=cref.chunk_no,
                sha256=csha,
                framed_bytes=cbytes,
                raw_byte_length=cref.raw_byte_length,
                codec=cref.codec,
                net_count=cref.net_count,
                seg_count=cref.seg_count,
                via_exception_count=cref.via_exception_count,
                first_net=cref.first_net,
                last_net=cref.last_net,
                bbox_um=cref.bbox_um,
                layer_mask=cref.layer_mask,
                tile_mask=int(cref.tile_mask_hex, 16) if cref.tile_mask_hex else 0,
                tile_mask_16=int(cref.tile_mask_16_hex, 16) if cref.tile_mask_16_hex else 0,
                spatial_bucket=cref.spatial_bucket,
                net_bloom_b64=cref.net_bloom_b64,
                prefix_bloom_b64=cref.prefix_bloom_b64,
            )
        )
    tomb_sha: str | None = None
    tomb_bytes: bytes | None = None
    if index.overlay is not None and index.overlay.tombstone_sha256:
        tsha = index.overlay.tombstone_sha256
        tpath = chunks_dir / f"{tsha}.fpnet"
        if not tpath.is_file():
            tpath = pack_dir / f"{tsha}.fpnet"
        if not tpath.is_file():
            raise ValueError(f"Net-route overlay tombstone ({tsha[:12]}) not found in {pack_dir}")
        tbytes = tpath.read_bytes()
        reject_raw_def_or_lef(tbytes, tpath.name)
        _, ttype, _, _ = unpack_net_route_frame(tbytes)
        if ttype != NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE or sha256(tbytes).hexdigest() != tsha:
            raise ValueError(f"Net-route overlay tombstone checksum/frame invalid: {tpath}")
        tomb_sha = tsha
        tomb_bytes = tbytes
    digest_shards: list[tuple[str, bytes, int]] = []
    meta_path = pack_dir / "anchor_meta.json"
    dig_dir = pack_dir / "digests"
    if meta_path.is_file() and dig_dir.is_dir():
        try:
            ameta = json.loads(meta_path.read_text(encoding="utf-8"))
            for dsha in ameta.get("digest_shas") or ():
                dp = dig_dir / f"{dsha}.fpnet"
                if dp.is_file():
                    db = dp.read_bytes()
                    _, dtype, _, _ = unpack_net_route_frame(db)
                    if dtype == NET_ROUTE_ARTIFACT_TYPE_DIGEST and sha256(db).hexdigest() == dsha:
                        digest_shards.append((str(dsha), db, 0))
        except Exception:
            digest_shards = []
    return BuiltNetRoutePack(
        index=index,
        index_bytes=idx_bytes,
        index_sha256=idx_sha,
        chunks=chunks,
        tombstone_sha256=tomb_sha,
        tombstone_bytes=tomb_bytes,
        digest_shards=tuple(digest_shards),
    )


def _align_net_route_pack_identity(pack: BuiltNetRoutePack, *, fp_ver: str, design_stage: str | None) -> BuiltNetRoutePack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_INDEX, compress_zlib_deterministic(idx_json, 6), codec="zlib")
    return BuiltNetRoutePack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        chunks=pack.chunks,
        via_resolution_stats=pack.via_resolution_stats,
        via_filter_stats=pack.via_filter_stats,
        tombstone_sha256=pack.tombstone_sha256,
        tombstone_bytes=pack.tombstone_bytes,
        digest_shards=pack.digest_shards,
        overlay_stats=pack.overlay_stats,
    )


@dataclass(slots=True)
class _BuiltUnifiedNetlistPack:
    index: NetlistPackIndex
    index_bytes: bytes
    index_sha256: str
    part_frames: list[bytes]
    source_label: str = ""
    tombstone_sha256: str | None = None
    tombstone_bytes: bytes | None = None
    digest_shards: tuple[tuple[str, bytes, int], ...] = ()
    overlay_stats: dict[str, Any] | None = None


def _write_netlist_pack_dir(target_dir: Path, pack: _BuiltUnifiedNetlistPack) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    chunks_dir = target_dir / "chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "index.fpnetl").write_bytes(pack.index_bytes)
    for ref, frame in zip(pack.index.parts, pack.part_frames):
        cpath = chunks_dir / f"{ref.sha256}.fpnetl"
        if not cpath.is_file():
            cpath.write_bytes(frame)
    if pack.tombstone_sha256 and pack.tombstone_bytes:
        tdir = target_dir / "tombstones"
        tdir.mkdir(parents=True, exist_ok=True)
        tpath = tdir / f"{pack.tombstone_sha256}.fpnetl"
        if not tpath.is_file():
            tpath.write_bytes(pack.tombstone_bytes)
    if pack.digest_shards:
        ddir = target_dir / "digests"
        ddir.mkdir(parents=True, exist_ok=True)
        dshas: list[str] = []
        for dsha, dbytes, _ in pack.digest_shards:
            dpath = ddir / f"{dsha}.fpnetl"
            if not dpath.is_file():
                dpath.write_bytes(dbytes)
            dshas.append(dsha)
        ov = pack.index.overlay
        own_nets = int(ov.own_net_count) if ov is not None else sum(p.net_count for p in pack.index.parts if p.kind == "cdc_chunk")
        own_orphs = int(ov.own_orphan_count) if ov is not None else int(pack.index.own_orphan_count or 0)
        anc_meta = {
            "fp_ver": pack.index.design_stage or "",
            "pack_id": pack.index.pack_id,
            "index_sha256": pack.index_sha256,
            "base_index_sha256": ov.base_index_sha256 if ov is not None else pack.index_sha256,
            "depth": int(ov.depth) if ov is not None else 0,
            "ancestor_layer_net_counts": list(ov.ancestor_layer_net_counts) if ov is not None else [],
            "ancestor_layer_orphan_counts": list(ov.ancestor_layer_orphan_counts) if ov is not None else [],
            "own_net_count": own_nets,
            "own_orphan_count": own_orphs,
            "source_kind": pack.index.summary.source_kind,
            "has_coords": bool(pack.index.summary.has_coords),
            "die_bbox_um": list(pack.index.die_bbox_um) if pack.index.die_bbox_um is not None else None,
            "digest_shas": dshas,
        }
        (target_dir / "anchor_meta.json").write_text(dumps(anc_meta), encoding="utf-8")


def _netlist_pack_summary(pack_dir: Path, pack: _BuiltUnifiedNetlistPack) -> dict[str, Any]:
    out: dict[str, Any] = {
        "dir": str(pack_dir),
        "pack_id": pack.index.pack_id,
        "design_stage": pack.index.design_stage,
        "part_count": len(pack.part_frames),
        "index_bytes": len(pack.index_bytes),
        "total_bytes": len(pack.index_bytes)
        + sum(len(f) for f in pack.part_frames)
        + (len(pack.tombstone_bytes) if pack.tombstone_bytes else 0),
        "summary": pack.index.summary.model_dump(mode="python"),
    }
    if pack.index.overlay is not None:
        out["overlay"] = pack.index.overlay.model_dump(mode="python")
    if pack.overlay_stats:
        out["overlay_stats"] = dict(pack.overlay_stats)
    return out


def _load_netlist_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> _BuiltUnifiedNetlistPack:
    idx_path = pack_dir / "index.fpnetl"
    if not idx_path.is_file():
        idx_path = pack_dir / "netlist_index.bin"
    if not idx_path.is_file():
        raise ValueError(f"Netlist pack index not found: {pack_dir}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Netlist pack index SHA-256 mismatch: {idx_path}")
    index = decode_netlist_index(idx_bytes)
    chunks_dir = pack_dir / "chunks"
    part_frames: list[bytes] = []
    for pref in index.parts:
        cpath = chunks_dir / f"{pref.sha256}.fpnetl"
        if not cpath.is_file():
            cpath = pack_dir / f"{pref.sha256}.fpnetl"
        if not cpath.is_file():
            cpath = pack_dir / f"netlist_part_{pref.part_no:04d}.bin"
        if not cpath.is_file():
            raise ValueError(f"Netlist pack part {pref.part_no} ({pref.sha256[:12]}) not found in {pack_dir}")
        cbytes = cpath.read_bytes()
        reject_raw_def_or_lef(cbytes, cpath.name)
        _, atype, _ = unpack_netlist_frame(cbytes)
        if atype != NETLIST_ARTIFACT_TYPE_PART:
            raise ValueError(f"Netlist pack part {pref.part_no} has invalid frame type: {cpath}")
        if sha256(cbytes).hexdigest() != pref.sha256:
            raise ValueError(f"Netlist pack part {pref.part_no} checksum mismatch: {cpath}")
        part_frames.append(cbytes)
    tomb_sha: str | None = None
    tomb_bytes: bytes | None = None
    if index.overlay is not None and index.overlay.tombstone_sha256:
        tsha = index.overlay.tombstone_sha256
        tpath = pack_dir / "tombstones" / f"{tsha}.fpnetl"
        if not tpath.is_file():
            tpath = pack_dir / f"{tsha}.fpnetl"
        if not tpath.is_file():
            raise ValueError(f"Netlist pack tombstone {tsha[:12]} not found in {pack_dir}")
        tb = tpath.read_bytes()
        if sha256(tb).hexdigest() != tsha:
            raise ValueError(f"Netlist pack tombstone checksum mismatch: {tpath}")
        tomb_sha, tomb_bytes = tsha, tb
    digests_out: list[tuple[str, bytes, int]] = []
    anc_file = pack_dir / "anchor_meta.json"
    if anc_file.is_file():
        try:
            am = loads(anc_file.read_text(encoding="utf-8"))
            for dsha in am.get("digest_shas") or ():
                dp = pack_dir / "digests" / f"{dsha}.fpnetl"
                if dp.is_file():
                    db = dp.read_bytes()
                    if sha256(db).hexdigest() == dsha:
                        digests_out.append((str(dsha), db, 0))
        except Exception:
            pass
    return _BuiltUnifiedNetlistPack(
        index=index,
        index_bytes=idx_bytes,
        index_sha256=idx_sha,
        part_frames=part_frames,
        source_label=index.source_label,
        tombstone_sha256=tomb_sha,
        tombstone_bytes=tomb_bytes,
        digest_shards=tuple(digests_out),
    )


def _align_netlist_pack_identity(pack: _BuiltUnifiedNetlistPack, *, fp_ver: str, design_stage: str | None) -> _BuiltUnifiedNetlistPack:
    stage_s = design_stage or ""
    if (pack.index.design_stage or "") == stage_s:
        return pack
    new_index = pack.index.model_copy(update={"design_stage": stage_s})
    idx_body = compress_zlib_deterministic(new_index.model_dump_json().encode("utf-8"), 6)
    idx_frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_INDEX, idx_body)
    return _BuiltUnifiedNetlistPack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        part_frames=pack.part_frames,
        source_label=pack.source_label,
        tombstone_sha256=pack.tombstone_sha256,
        tombstone_bytes=pack.tombstone_bytes,
        digest_shards=pack.digest_shards,
        overlay_stats=pack.overlay_stats,
    )


_TPack = TypeVar("_TPack")


def _load_standard_pack_dir(
    pack_dir: Path,
    *,
    ext: str,
    label: str,
    decode_index: Callable[[bytes], Any],
    unpack_part_type: Callable[[bytes], int],
    part_type: int,
    pack_cls: Callable[..., _TPack],
    expected_index_sha: str | None = None,
) -> _TPack:
    idx_path = pack_dir / f"index.{ext}"
    if not idx_path.is_file():
        raise ValueError(f"{label} index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"{label} index SHA-256 mismatch: {idx_path}")
    index = decode_index(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.{ext}"
        if not p_path.is_file():
            raise ValueError(f"{label} part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        if unpack_part_type(pbytes) != part_type:
            raise ValueError(f"{label} part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"{label} part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return pack_cls(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _align_standard_pack_identity(
    pack: Any,
    *,
    fp_ver: str,
    design_stage: str | None,
    pack_index_frame: Callable[[bytes, Any], bytes],
    pack_cls: Callable[..., _TPack],
) -> _TPack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_index_frame(compress_zlib_deterministic(idx_json, 6), new_index)
    return pack_cls(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _upload_standard_pack(
    client: httpx.Client,
    base: str,
    common_identity: dict[str, Any],
    safe_file_stem: str,
    pack: Any,
    *,
    endpoint: str,
    ext: str,
    file_tag: str,
    format_version: int,
    pack_family: str | None = None,
    enable_reverse_delta: bool = True,
    checkpoint_stride: int = DEFAULT_REVERSE_DELTA_STRIDE,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
) -> int:
    common_meta = {
        **common_identity,
        "pack_id": pack.index.pack_id,
        "part_count": len(pack.parts),
        "format_version": format_version,
    }
    url = f"{base}/api/area-power/floorplans/{endpoint}"
    # Check cross-version CAS & perform VWP 16-worker Reverse Delta so unchanged parts skip upload and
    # changed parts offload all XDelta/zlib work to VWP (zero vwp-bridge CPU).
    total_parts = len(pack.parts)
    total_part_bytes = sum(len(pb) for _, pb, _ in pack.parts)
    reused_parts = 0
    uploaded_part_bytes = total_part_bytes
    parts_to_upload = list(pack.parts)
    rev_stats: dict[str, Any] | None = None
    index_plan: dict[str, Any] | None = None

    if pack_family and (parts_to_upload or enable_reverse_delta):
        try:
            cas_res = upload_cas_with_reverse_delta(
                client,
                f"{base}/api/area-power/floorplans",
                common_identity,
                pack_family=pack_family,
                items=[(part_sha, part_bytes) for _, part_bytes, part_sha in parts_to_upload],
                file_stem=f"{safe_file_stem}{file_tag}",
                include_pack_family=True,
                enable_reverse_delta=enable_reverse_delta,
                checkpoint_stride=checkpoint_stride,
                workers=workers,
                local_cache=local_cache,
                want_index_plan=enable_reverse_delta,
                index_sha256=pack.index_sha256,
            )
            if cas_res.get("ok"):
                reused_parts = int(cas_res.get("reused_parts") or 0)
                uploaded_part_bytes = int(cas_res.get("uploaded_bytes") or 0)
                rev_stats = cas_res.get("reverse_delta")
                index_plan = cas_res.get("index_plan")
                parts_to_upload = []
        except Exception:
            # Fall back to direct per-part upload against older servers.
            parts_to_upload = list(pack.parts)
            reused_parts = 0
            uploaded_part_bytes = total_part_bytes

    for part_no, part_bytes, part_sha in parts_to_upload:
        p_meta = {
            **common_meta,
            "artifact_type": "part",
            "part_no": part_no,
            "sha256": part_sha,
        }
        presp = client.post(
            url,
            data={"metadata": dumps(p_meta)},
            files={"file": (f"{safe_file_stem}{file_tag}_part_{part_no:04d}.{ext}", part_bytes, "application/octet-stream")},
        )
        if presp.status_code not in (200, 201):
            print(presp.text, file=sys.stderr)
            return 1
    idx_meta: dict[str, Any] = {
        **common_meta,
        "artifact_type": "index",
        "part_no": None,
        "sha256": pack.index_sha256,
    }
    if index_plan is not None:
        idx_meta["rev_chain_len"] = int(index_plan.get("next_chain_len") or 0)
    iresp = client.post(
        url,
        data={"metadata": dumps(idx_meta)},
        files={"file": (f"{safe_file_stem}{file_tag}_index.{ext}", pack.index_bytes, "application/octet-stream")},
    )
    if iresp.status_code not in (200, 201):
        print(iresp.text, file=sys.stderr)
        return 1
    try:
        out_payload = iresp.json()
        idx_rev_stats: dict[str, Any] | None = None
        if isinstance(out_payload, dict) and pack_family and enable_reverse_delta and index_plan is not None:
            new_idx_aid = str(out_payload.get("artifact_id") or "")
            if new_idx_aid:
                idx_rev_stats = commit_index_reverse_delta(
                    client,
                    f"{base}/api/area-power/floorplans",
                    common_identity,
                    pack_family=pack_family,
                    new_index_artifact_id=new_idx_aid,
                    new_index_bytes=pack.index_bytes,
                    new_index_sha256=pack.index_sha256,
                    index_plan=index_plan,
                    include_pack_family=True,
                    workers=workers,
                    local_cache=local_cache,
                )
        if isinstance(out_payload, dict) and total_parts > 0:
            saved_b = max(0, total_part_bytes - uploaded_part_bytes)
            dedup_out: dict[str, Any] = {
                "pack_family": pack_family,
                "total_parts": total_parts,
                "uploaded_parts": total_parts - reused_parts,
                "reused_parts": reused_parts,
                "total_part_bytes": total_part_bytes,
                "uploaded_part_bytes": uploaded_part_bytes,
                "saved_bytes": saved_b,
                "dedup_ratio_pct": round((saved_b / total_part_bytes) * 100.0, 1) if total_part_bytes > 0 else 0.0,
            }
            if rev_stats:
                dedup_out["reverse_delta"] = rev_stats
            if idx_rev_stats and (idx_rev_stats.get("flipped_indices") or idx_rev_stats.get("frozen_indices")):
                dedup_out["index_reverse_delta"] = idx_rev_stats
            out_payload["upload_dedup"] = dedup_out
            print(dumps(out_payload))
        else:
            print(iresp.text)
    except Exception:
        print(iresp.text)
    return 0


@dataclass(frozen=True, slots=True)
class _PackIoSpec:
    key: str
    ext: str
    load_dir: Callable[..., Any]
    align_identity: Callable[..., Any]


def _make_standard_pack_io_spec(
    *,
    key: str,
    ext: str,
    label: str,
    decode_index: Callable[[bytes], Any],
    unpack_part_type: Callable[[bytes], int],
    part_type: int,
    pack_index_frame: Callable[[bytes, Any], bytes],
    pack_cls: Callable[..., Any],
) -> _PackIoSpec:
    def _loader(pack_dir: Path, *, expected_index_sha: str | None = None) -> Any:
        return _load_standard_pack_dir(
            pack_dir,
            ext=ext,
            label=label,
            decode_index=decode_index,
            unpack_part_type=unpack_part_type,
            part_type=part_type,
            pack_cls=pack_cls,
            expected_index_sha=expected_index_sha,
        )

    def _aligner(pack: Any, *, fp_ver: str, design_stage: str | None) -> Any:
        return _align_standard_pack_identity(
            pack,
            fp_ver=fp_ver,
            design_stage=design_stage,
            pack_index_frame=pack_index_frame,
            pack_cls=pack_cls,
        )

    return _PackIoSpec(key=key, ext=ext, load_dir=_loader, align_identity=_aligner)


_PACK_IO_SPECS: tuple[_PackIoSpec, ...] = (
    _make_standard_pack_io_spec(
        key="cell_pack",
        ext="fpcell",
        label="Cell pack",
        decode_index=decode_index_artifact,
        unpack_part_type=lambda b: unpack_frame(b)[0],
        part_type=ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, idx: pack_frame(ARTIFACT_TYPE_INDEX, payload, format_version=idx.format_version),
        pack_cls=BuiltCellPack,
    ),
    _make_standard_pack_io_spec(
        key="cell_name_pack",
        ext="fpname",
        label="Cell name pack",
        decode_index=decode_cell_name_index_artifact,
        unpack_part_type=lambda b: unpack_cell_name_frame(b)[1],
        part_type=CELL_NAME_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, _idx: pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_INDEX, payload),
        pack_cls=BuiltCellNamePack,
    ),
    _make_standard_pack_io_spec(
        key="pin_pack",
        ext="fppin",
        label="Pin pack",
        decode_index=decode_pin_index_artifact,
        unpack_part_type=lambda b: unpack_pin_frame(b)[1],
        part_type=PIN_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, _idx: pack_pin_frame(PIN_ARTIFACT_TYPE_INDEX, payload),
        pack_cls=BuiltPinPack,
    ),
    _make_standard_pack_io_spec(
        key="pmk_pack",
        ext="fppmk",
        label="PMK pack",
        decode_index=decode_pmk_index_artifact,
        unpack_part_type=lambda b: unpack_pmk_frame(b)[1],
        part_type=PMK_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, _idx: pack_pmk_frame(PMK_ARTIFACT_TYPE_INDEX, payload),
        pack_cls=BuiltPmkPack,
    ),
    _make_standard_pack_io_spec(
        key="cts_pack",
        ext="fpcts",
        label="CTS pack",
        decode_index=decode_cts_index_artifact,
        unpack_part_type=lambda b: unpack_cts_frame(b)[1],
        part_type=CTS_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, _idx: pack_cts_frame(CTS_ARTIFACT_TYPE_INDEX, payload),
        pack_cls=BuiltCtsPack,
    ),
    _make_standard_pack_io_spec(
        key="routing_pack",
        ext="fprtg",
        label="Routing pack",
        decode_index=decode_routing_index_artifact,
        unpack_part_type=lambda b: unpack_routing_frame(b)[1],
        part_type=ROUTING_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, idx: pack_routing_frame(ROUTING_ARTIFACT_TYPE_INDEX, payload, format_version=idx.format_version),
        pack_cls=BuiltRoutingPack,
    ),
    _make_standard_pack_io_spec(
        key="scan_pack",
        ext="fpscan",
        label="Scan pack",
        decode_index=decode_scan_index_artifact,
        unpack_part_type=lambda b: unpack_scan_frame(b)[1],
        part_type=SCAN_ARTIFACT_TYPE_PART,
        pack_index_frame=lambda payload, _idx: pack_scan_frame(SCAN_ARTIFACT_TYPE_INDEX, payload),
        pack_cls=BuiltScanPack,
    ),
    _PackIoSpec(
        key="net_route_pack",
        ext="fpnet",
        load_dir=_load_net_route_pack_dir,
        align_identity=_align_net_route_pack_identity,
    ),
    _PackIoSpec(
        key="netlist_pack",
        ext="fpnetl",
        load_dir=_load_netlist_pack_dir,
        align_identity=_align_netlist_pack_identity,
    ),
)
_PACK_IO_BY_KEY: dict[str, _PackIoSpec] = {sp.key: sp for sp in _PACK_IO_SPECS}


def _load_bundle_dir(
    bundle_dir: Path,
    *,
    want_cell_pack: bool,
    want_cell_name_pack: bool,
    want_pin_pack: bool = True,
    want_pmk_pack: bool = True,
    want_cts_pack: bool,
    want_routing_pack: bool,
    want_scan_pack: bool = True,
    want_net_route_pack: bool = True,
    want_netlist_pack: bool = True,
) -> tuple[
    dict[str, Any],
    bytes | None,
    dict[str, Any] | None,
    BuiltCellPack | None,
    BuiltCellNamePack | None,
    BuiltPinPack | None,
    BuiltPmkPack | None,
    BuiltCtsPack | None,
    BuiltRoutingPack | None,
    BuiltScanPack | None,
    BuiltNetRoutePack | None,
    _BuiltUnifiedNetlistPack | None,
    list[tuple[str, str, str, str, bytes]],
]:
    """Load either a `--dry-run-dir` bundle (`manifest.json`) or raw `--dry-run-*` pack/SVG artifacts from `bundle_dir`."""
    if not bundle_dir.is_dir():
        raise ValueError(f"--upload-dir directory not found: {bundle_dir}")

    identity: dict[str, Any] = {}
    svg_bytes: bytes | None = None
    scene_dict: dict[str, Any] | None = None
    want_by_key = {
        "cell_pack": want_cell_pack,
        "cell_name_pack": want_cell_name_pack,
        "pin_pack": want_pin_pack,
        "pmk_pack": want_pmk_pack,
        "cts_pack": want_cts_pack,
        "routing_pack": want_routing_pack,
        "scan_pack": want_scan_pack,
        "net_route_pack": want_net_route_pack,
        "netlist_pack": want_netlist_pack,
    }
    loaded_packs: dict[str, Any] = {sp.key: None for sp in _PACK_IO_SPECS}
    attachments: list[tuple[str, str, str, str, bytes]] = []

    manifest_path = bundle_dir / BUNDLE_MANIFEST_FILENAME
    if manifest_path.is_file():
        manifest = loads(manifest_path.read_text(encoding="utf-8-sig"))
        if not isinstance(manifest, dict) or manifest.get("format") != BUNDLE_MANIFEST_FORMAT:
            raise ValueError(f"Invalid bundle manifest format: {manifest_path}")
        if manifest.get("format_version") != BUNDLE_MANIFEST_VERSION:
            raise ValueError(f"Unsupported bundle manifest format_version: {manifest.get('format_version')}")
        raw_id = manifest.get("identity")
        if isinstance(raw_id, dict):
            identity = dict(raw_id)

        master = manifest.get("master")
        if isinstance(master, dict):
            svg_rel = master.get("svg")
            scene_rel = master.get("scene")
            if isinstance(svg_rel, str) and isinstance(scene_rel, str):
                svg_p = _safe_bundle_path(bundle_dir, svg_rel)
                scene_p = _safe_bundle_path(bundle_dir, scene_rel)
                if not svg_p.is_file():
                    raise ValueError(f"Bundle SVG not found: {svg_p}")
                if not scene_p.is_file():
                    raise ValueError(f"Bundle scene JSON not found: {scene_p}")
                svg_bytes = svg_p.read_bytes()
                reject_raw_def_or_lef(svg_bytes, svg_p.name)
                if master.get("svg_sha256") and sha256(svg_bytes).hexdigest() != master["svg_sha256"]:
                    raise ValueError(f"Bundle SVG SHA-256 mismatch: {svg_p}")
                scene_raw = scene_p.read_bytes()
                reject_raw_def_or_lef(scene_raw, scene_p.name)
                if master.get("scene_sha256") and sha256(scene_raw).hexdigest() != master["scene_sha256"]:
                    raise ValueError(f"Bundle scene JSON SHA-256 mismatch: {scene_p}")
                scene_dict = FloorplanScene.model_validate(loads(scene_raw.decode("utf-8"))).model_dump(mode="python")

        for sp in _PACK_IO_SPECS:
            pmeta = manifest.get(sp.key)
            if want_by_key[sp.key] and isinstance(pmeta, dict) and isinstance(pmeta.get("dir"), str):
                loaded_packs[sp.key] = sp.load_dir(
                    _safe_bundle_path(bundle_dir, pmeta["dir"]),
                    expected_index_sha=pmeta.get("index_sha256"),
                )
        raw_atts = manifest.get("attachments")
        if isinstance(raw_atts, list):
            for att in raw_atts:
                if not isinstance(att, dict) or not isinstance(att.get("file"), str):
                    continue
                att_p = _safe_bundle_path(bundle_dir, att["file"])
                if not att_p.is_file():
                    raise ValueError(f"Bundle attachment not found: {att_p}")
                att_bytes = att_p.read_bytes()
                reject_raw_def_or_lef(att_bytes, att_p.name)
                if att.get("sha256") and sha256(att_bytes).hexdigest() != att["sha256"]:
                    raise ValueError(f"Bundle attachment SHA-256 mismatch: {att_p}")
                attachments.append((
                    str(att["artifact_kind"]),
                    str(att["view_name"]),
                    str(att.get("mime_type") or "image/png"),
                    str(att.get("original_filename") or att_p.name),
                    att_bytes,
                ))
        return (
            identity,
            svg_bytes,
            scene_dict,
            loaded_packs["cell_pack"],
            loaded_packs["cell_name_pack"],
            loaded_packs["pin_pack"],
            loaded_packs["pmk_pack"],
            loaded_packs["cts_pack"],
            loaded_packs["routing_pack"],
            loaded_packs["scan_pack"],
            loaded_packs["net_route_pack"],
            loaded_packs["netlist_pack"],
            attachments,
        )

    # No manifest.json: auto-detect raw `--dry-run-*` artifacts directly in `bundle_dir` or standard subdirs
    svg_p = bundle_dir / "overview.svg"
    scene_p = bundle_dir / "scene.json"
    if svg_p.is_file() and scene_p.is_file():
        svg_bytes = svg_p.read_bytes()
        reject_raw_def_or_lef(svg_bytes, svg_p.name)
        scene_raw = scene_p.read_bytes()
        reject_raw_def_or_lef(scene_raw, scene_p.name)
        scene_dict = FloorplanScene.model_validate(loads(scene_raw.decode("utf-8"))).model_dump(mode="python")

    for sp in _PACK_IO_SPECS:
        if not want_by_key[sp.key]:
            continue
        if (bundle_dir / f"index.{sp.ext}").is_file():
            loaded_packs[sp.key] = sp.load_dir(bundle_dir)
        elif (bundle_dir / sp.key / f"index.{sp.ext}").is_file():
            loaded_packs[sp.key] = sp.load_dir(bundle_dir / sp.key)

    return (
        identity,
        svg_bytes,
        scene_dict,
        loaded_packs["cell_pack"],
        loaded_packs["cell_name_pack"],
        loaded_packs["pin_pack"],
        loaded_packs["pmk_pack"],
        loaded_packs["cts_pack"],
        loaded_packs["routing_pack"],
        loaded_packs["scan_pack"],
        loaded_packs["net_route_pack"],
        loaded_packs["netlist_pack"],
        attachments,
    )


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="vwp-floorplan", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--project", help="Registered project name or native project ID (optional if loaded from --upload-dir manifest)")
    p.add_argument("--block", help="Registered block name or native block ID (optional if loaded from --upload-dir manifest)")
    p.add_argument("--tool", dest="tool_name", help="Optional EDA tool label (e.g. fc, icc2, innovus, dc)")
    p.add_argument("--net-ver", dest="net_ver", help="NET_VER for catalog lookup or version registration")
    p.add_argument("--revision", help="Revision for catalog lookup or version registration")
    p.add_argument("--layout", choices=("PRE", "POST"), help="PRE or POST layout stage (required when creating a new version)")
    p.add_argument(
        "--eco-num",
        "--eco",
        dest="eco_num",
        help="Stage/ECO_NUM (e.g. syn, place, cts, psyn, route, route_opt, chip_finish, eco00..eco99, or any company eco_num)",
    )
    p.add_argument("--source-namespace", dest="source_namespace", help="Optional source_namespace to narrow lookup or register")
    p.add_argument("--version", help="Optional registered native version ID or Area version name for read-only lookup")
    p.add_argument(
        "--register-version",
        dest="register_version",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Register (or reuse) net_ver + revision + eco_num under an already OA-registered & Area-bound project/block",
    )
    p.add_argument("--previous-version", dest="previous_version", help="Optional previous version ID lineage (with --register-version)")
    p.add_argument("--previous-net-ver", dest="previous_net_ver", help="Optional previous NET_VER lineage (with --register-version)")
    p.add_argument("--previous-revision", dest="previous_revision", help="Optional previous revision lineage (with --register-version)")
    p.add_argument("--previous-layout", dest="previous_layout", choices=("PRE", "POST"), help="Optional previous layout lineage (with --register-version)")
    p.add_argument("--previous-eco-num", "--previous-eco", dest="previous_eco_num", help="Optional previous ECO_NUM lineage (with --register-version)")
    p.add_argument("--previous-source-namespace", dest="previous_source_namespace", help="Optional previous source_namespace lineage (with --register-version)")
    p.add_argument("--scope-kind", choices=("top", "subblock"), default=None, help="top (Full-chip) or subblock (default: subblock)")
    p.add_argument("--title", default=None, help="Optional snapshot title")
    p.add_argument("--def", dest="def_path", type=Path, help="Local DEF or .def.gz path (parsed locally, NEVER uploaded)")
    p.add_argument("--lef", dest="lef_paths", nargs="*", type=Path, default=[], help="Local LEF or .lef.gz paths for macro sizes / routing rules (parsed locally, NEVER uploaded)")
    p.add_argument("--tech-lef", dest="tech_lef_paths", nargs="*", type=Path, default=[],
                   help="Optional Tech LEF(.gz) paths for exact metal LAYER WIDTH and NONDEFAULTRULE widths (takes precedence over --lef)")
    p.add_argument("--bist-map", dest="bist_map", type=Path, help="Optional JSON or CSV mapping SRAM instances to BIST groups")
    p.add_argument("--auto-bist", dest="auto_bist", action=argparse.BooleanOptionalAction, default=True,
                   help="Auto-detect Tessent MBIST groups (*_rtl_tessent_mbist_c<N>_controller_inst fanout -> SRAM) locally from DEF/LEF (default: enabled)")
    p.add_argument("--use-corporate-bist", action="store_true", help="Invoke vwp.integration.corporate_floorplan.extract_bist_groups")
    p.add_argument("--use-corporate-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_macro_classifier()")
    p.add_argument("--use-corporate-cell-classifier", action="store_true", help="Require vwp.integration.corporate_floorplan.create_cell_classifier()")
    p.add_argument("--extra-image", dest="extra_images", action="append", default=[], metavar="KIND:VIEW:PATH",
                   help="Optional auxiliary PNG/WebP/JPEG screenshot (e.g. congestion:routing_cong:./cong.png)")
    p.add_argument("--dry-run-dir", dest="dry_run_dir", type=Path,
                   help="Write complete anonymized upload bundle (manifest.json, overview.svg, scene.json, packs) into DIR and exit without HTTP upload (for LSF compute nodes)")
    p.add_argument("--upload-dir", dest="upload_dir", type=Path,
                   help="Upload pre-built anonymized bundle or --dry-run-* directory to VWP-bridge without DEF/LEF parsing (for login nodes)")
    p.add_argument("--upload-cell-pack", dest="upload_cell_pack", type=Path,
                   help="Upload pre-built cell pack directory (index.fpcell + part_*.fpcell) without DEF/LEF parsing")
    p.add_argument("--upload-cell-name-pack", dest="upload_cell_name_pack", type=Path,
                   help="Upload pre-built cell name pack directory (index.fpname + part_*.fpname) without DEF/LEF parsing")
    p.add_argument("--upload-pin-pack", dest="upload_pin_pack", type=Path,
                   help="Upload pre-built DAFPPIN1 pin pack directory (index.fppin + part_*.fppin) without DEF/LEF parsing")
    p.add_argument("--upload-pmk-pack", dest="upload_pmk_pack", type=Path,
                   help="Upload pre-built DAFPPMK1 PMK cell overlay pack directory (index.fppmk + part_*.fppmk) without DEF/LEF parsing")
    p.add_argument("--upload-cts-pack", dest="upload_cts_pack", type=Path,
                   help="Upload pre-built CTS pack directory (index.fpcts + part_*.fpcts) without DEF/LEF parsing")
    p.add_argument("--upload-routing-pack", dest="upload_routing_pack", type=Path,
                   help="Upload pre-built routing pack directory (index.fprtg + part_*.fprtg) without DEF/LEF parsing")
    p.add_argument("--upload-scan-pack", dest="upload_scan_pack", type=Path,
                   help="Upload pre-built DAFPSCAN scan review pack directory (index.fpscan + part_*.fpscan) without DEF/LEF parsing")
    p.add_argument("--upload-net-route-pack", dest="upload_net_route_pack", type=Path,
                   help="Upload pre-built DAFPNET1 net-route pack directory (index.fpnet + chunks/*.fpnet) via CAS chunk dedup")
    p.add_argument("--upload-netlist-pack", "--upload-connectivity-pack", dest="upload_netlist_pack", type=Path,
                   help="Upload pre-built unified DAFPNETL v2 netlist pack directory via CAS chunk dedup")
    p.add_argument("--dry-run-svg", dest="dry_run_svg", type=Path, help="Write extracted SVG locally and exit without HTTP upload")
    p.add_argument("--cell-pack", dest="cell_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload std-cell placement pack (default: enabled)")
    p.add_argument("--cell-name-pack", dest="cell_name_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload std-cell name/coord/FF-LAT-STD lookup pack (default: enabled)")
    p.add_argument("--pin-pack", dest="pin_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized DAFPPIN1 physical pin geometry + orient pack (default: enabled when LEF pins exist)")
    p.add_argument("--pmk-pack", dest="pmk_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload on-demand DAFPPMK1 PMK cell overlay pack (default: enabled when PMK cells exist)")
    p.add_argument("--cell-hier-depth", dest="cell_hier_depth", type=int, default=2,
                   help=f"Std-cell hierarchy node depth for cell pack (1..{MAX_HIER_DEPTH}, default: 2)")
    p.add_argument("--dry-run-cell-pack", dest="dry_run_cell_pack", type=Path,
                   help="Write extracted cell pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--dry-run-cell-name-pack", dest="dry_run_cell_name_pack", type=Path,
                   help="Write extracted cell name pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--dry-run-pin-pack", dest="dry_run_pin_pack", type=Path,
                   help="Write extracted DAFPPIN1 pin pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--dry-run-pmk-pack", dest="dry_run_pmk_pack", type=Path,
                   help="Write extracted DAFPPMK1 PMK pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--cts-pack", dest="cts_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized CTS clock tree pack (default: enabled when CTS data/USE CLOCK exists)")
    p.add_argument("--cts-dump", dest="cts_dump", type=Path,
                   help="Optional local CTS dump (JSON/TSV/.gz from ICC2/Fusion Compiler or Innovus CCOpt)")
    p.add_argument("--cts-bounds", dest="cts_bounds", type=Path,
                   help="Optional extra Floorplan bounds JSON/TSV(.gz) from ICC2 get_bounds / Innovus get_db regions")
    p.add_argument("--cts-routing", dest="cts_routing", choices=("full", "trunk", "none"), default="full",
                   help="Clock routing extraction level (default: full — Trunk + Branch + Leaf)")
    p.add_argument("--cts-clock-policy", dest="cts_clock_policy", choices=("auto", "sdc_strict", "include_inferred"), default="auto",
                   help="Clock extraction policy when SDC clock specs exist: auto (sdc_strict if specs exist, def_infer for DEF-only), "
                        "sdc_strict (never promote unmatched DEF ports or non-SDC macro/divider nets to clocks; keep physical diagnostics), "
                        "include_inferred (opt-in separate inferred_* clock tier with is_generated=False)")
    p.add_argument("--use-corporate-cts-extractor", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_cts_extractor()")
    p.add_argument("--dry-run-cts-pack", dest="dry_run_cts_pack", type=Path,
                   help="Write extracted CTS pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--routing-pack", dest="routing_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized routing density pack (v1 <=1024 or v2 tiled pyramid up to 4096)")
    p.add_argument("--routing-grid", dest="routing_grid", type=str, default="auto",
                   help=f"Routing density raster resolution ('auto' = adaptive <=2.5um/bin up to {MAX_ROUTING_GRID_SIZE}, or int {MIN_ROUTING_GRID_SIZE}..{MAX_ROUTING_GRID_SIZE}; default: auto)")
    p.add_argument("--routing-dump", dest="routing_dump", type=Path,
                   help="Optional local EDA congestion dump (JSON/TSV/.gz from ICC2/FC or Innovus)")
    p.add_argument("--dry-run-routing-pack", dest="dry_run_routing_pack", type=Path,
                   help="Write extracted routing density pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--scan-pack", dest="scan_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload DAFPSCAN OCC/DFT & Scan Chain review pack (default: enabled when Scan DEF / --scan-map / corporate resolver exists)")
    p.add_argument("--scan-def", dest="scan_def_paths", nargs="*", type=Path, default=[],
                   help="Optional standalone Scan DEF (.scandef / .scandef.gz / .def) paths containing SCANCHAINS")
    p.add_argument("--scan-map", dest="scan_map", type=Path,
                   help="Optional JSON mapping DFT/Scan elements (OCC/EDT/WBR/Lockup/SIB/PSE) and optional scan_defs")
    p.add_argument("--occ-cluster-threshold", dest="occ_cluster_threshold", type=float, default=None,
                   help="Optional OCC inter-cluster distance threshold in microns (default: max(20um, 5%% of die diagonal))")
    p.add_argument("--use-corporate-scan-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_scan_resolver()")
    p.add_argument("--dry-run-scan-pack", dest="dry_run_scan_pack", type=Path,
                   help="Write extracted DAFPSCAN scan pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--net-route-pack", dest="net_route_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload CDC-chunked DAFPNET1 data-route pack with cross-version CAS dedup (default: enabled)")
    p.add_argument("--net-route-include-clock", dest="net_route_include_clock", action="store_true", default=False,
                   help="Include USE CLOCK nets in DAFPNET1 (default: excluded since DAFPCTS1 stores clock routes)")
    p.add_argument("--net-route-codec", dest="net_route_codec", choices=("zlib", "lzma"), default="zlib",
                   help="DAFPNET1 chunk compression codec (default: zlib for ~15x faster OA decompression)")
    p.add_argument("--reverse-delta", dest="reverse_delta", action=argparse.BooleanOptionalAction, default=True,
                   help="Compute DAFPDLT1 Reverse Deltas in parallel on VWP for all packs + indices (default: enabled; keeps latest ECO depth=0 & vwp-bridge CPU ~0)")
    p.add_argument("--reverse-delta-stride", dest="reverse_delta_stride", type=int, default=DEFAULT_REVERSE_DELTA_STRIDE,
                   help=f"Skip-checkpoint stride for reverse delta chains (default: {DEFAULT_REVERSE_DELTA_STRIDE}; bounds worst-case old ECO depth)")
    p.add_argument("--cas-cache-dir", dest="cas_cache_dir", type=Path, default=None,
                   help="Optional local disk cache directory for L0 CAS chunks (defaults to ~/.cache/design_atlas/vwp_cas)")
    p.add_argument("--no-cas-cache", dest="no_cas_cache", action="store_true", default=False,
                   help="Disable local disk CAS chunk cache on VWP")
    p.add_argument("--net-route-overlay", dest="net_route_overlay", action=argparse.BooleanOptionalAction, default=False,
                   help="Legacy forward-overlay mode for net-route packs (default: disabled; unified --reverse-delta is used instead)")
    p.add_argument("--net-route-max-depth", dest="net_route_max_depth", type=int, default=NET_ROUTE_MAX_OVERLAY_DEPTH,
                   help=f"Maximum overlay chain depth when --net-route-overlay is enabled (default: {NET_ROUTE_MAX_OVERLAY_DEPTH})")
    p.add_argument("--net-route-base-dir", dest="net_route_base_dirs", action="append", type=Path, default=[],
                   help="Optional prior local dry-run net_route_pack directory (repeatable) for offline overlay chaining")
    p.add_argument("--use-corporate-via-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_via_layer_resolver()")
    p.add_argument("--use-corporate-top-bus-resolver", action="store_true",
                   help="Require corporate TOP bus resolver (create_default_top_bus_resolver / register_project_top_bus_resolvers / create_top_bus_resolver)")
    p.add_argument("--use-corporate-block-bus-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_block_bus_resolver() (sub-block bus instances)")
    p.add_argument("--dry-run-net-route-pack", dest="dry_run_net_route_pack", type=Path,
                   help="Write extracted DAFPNET1 net-route pack index/chunks locally into DIR and exit without HTTP upload")
    p.add_argument("--netlist-pack", "--connectivity-pack", dest="netlist_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload unified CDC/CAS DAFPNETL v2 netlist pack (for both Data Flylines & GCA Schematic; default: enabled)")
    p.add_argument("--netlist-overlay", dest="netlist_overlay", action=argparse.BooleanOptionalAction, default=False,
                   help="Legacy forward-overlay mode for DAFPNETL v2 netlist packs (default: disabled; unified --reverse-delta is used instead)")
    p.add_argument("--netlist-max-depth", dest="netlist_max_depth", type=int, default=NETLIST_MAX_OVERLAY_DEPTH,
                   help=f"Maximum overlay chain depth for netlist packs (default: {NETLIST_MAX_OVERLAY_DEPTH})")
    p.add_argument("--netlist-base-dir", dest="netlist_base_dirs", action="append", type=Path, default=[],
                   help="Optional prior local dry-run netlist_pack directory (repeatable) for offline overlay chaining")
    p.add_argument("--dry-run-netlist-pack", "--dry-run-connectivity-pack", dest="dry_run_netlist_pack", type=Path,
                   help="Write extracted unified DAFPNETL v2 netlist pack index/chunks locally into DIR and exit without HTTP upload")
    p.add_argument("--pdn-spec", dest="pdn_spec_path", type=Path, default=None,
                   help="Optional local PDN config (.tcl/.json/DEF SPECIALNETS) parsed statically for power strap pitch/offset (NEVER executed)")
    p.add_argument("--auto-place-input", dest="auto_place_input", action=argparse.BooleanOptionalAction, default=False,
                   help="Extract and upload compact DAFPOPT1 summary input pack for Top Partitioning & Clean-Slate Macro Placement")
    p.add_argument("--ignore-existing-cells", dest="ignore_existing_cells", action=argparse.BooleanOptionalAction, default=True,
                   help="Clean-Slate mode when building DAFPOPT1 summary pack: discard existing std-cell & free-macro coordinates (default: enabled)")
    p.add_argument("--dry-run-auto-place-input", dest="dry_run_auto_place_input", type=Path, default=None,
                   help="Write extracted DAFPOPT1 summary input pack to FILE and exit without HTTP upload")
    p.add_argument("--upload-auto-place-input", dest="upload_auto_place_input", type=Path, default=None,
                   help="Upload a pre-built DAFPOPT1 summary input pack FILE via VWP-bridge")
    p.add_argument("--workers", type=int, default=None, help="Parallel worker processes for large uncompressed DEF parsing (default: auto)")
    p.add_argument("--url", default=os.environ.get("AREA_POWER_SERVER_URL"), help="VWP-bridge base URL (or AREA_POWER_SERVER_URL)")
    p.add_argument("--timeout", type=float, default=180.0, help="HTTP timeout seconds")
    return p


def _clean_opt_str(value: Any) -> str | None:
    if isinstance(value, str):
        s = value.strip()
        return s or None
    return None


def _merge_bundle_identity(args: argparse.Namespace, bundle_identity: dict[str, Any]) -> None:
    """Fill unset CLI catalog/metadata args from a bundle `manifest.json` while allowing explicit CLI overrides."""
    cli_has_version = bool(_clean_opt_str(args.version))
    cli_has_net_ver = bool(_clean_opt_str(args.net_ver))

    if args.register_version is None and "register_version" in bundle_identity:
        args.register_version = bool(bundle_identity.get("register_version"))

    for attr in (
        "project",
        "block",
        "tool_name",
        "source_namespace",
        "scope_kind",
        "title",
    ):
        if getattr(args, attr, None) is None and attr in bundle_identity:
            setattr(args, attr, bundle_identity.get(attr))

    if args.register_version:
        for attr in (
            "previous_version",
            "previous_net_ver",
            "previous_revision",
            "previous_layout",
            "previous_eco_num",
            "previous_source_namespace",
        ):
            if getattr(args, attr, None) is None and attr in bundle_identity:
                setattr(args, attr, bundle_identity.get(attr))

    if not cli_has_version:
        for attr in ("net_ver", "revision", "layout", "eco_num"):
            if getattr(args, attr, None) is None and attr in bundle_identity:
                setattr(args, attr, bundle_identity.get(attr))
    if not cli_has_net_ver and args.version is None and "version" in bundle_identity:
        args.version = bundle_identity.get("version")


def _validate_catalog_args(args: argparse.Namespace) -> str | None:
    if not _clean_opt_str(args.project) or not _clean_opt_str(args.block):
        return "--project and --block are required (pass on CLI or load via --upload-dir with manifest.json)."
    has_prev = any(
        _clean_opt_str(getattr(args, attr, None))
        for attr in (
            "previous_version",
            "previous_net_ver",
            "previous_revision",
            "previous_layout",
            "previous_eco_num",
            "previous_source_namespace",
        )
    )
    if args.register_version:
        if _clean_opt_str(args.version):
            return "--register-version uses --net-ver, --revision, and --eco-num, not --version."
        if not _clean_opt_str(args.net_ver) or not _clean_opt_str(args.revision) or not _clean_opt_str(args.eco_num):
            return "--register-version requires --net-ver, --revision, and --eco-num."
    else:
        if has_prev:
            return "Previous version lineage flags (--previous-*) require --register-version."
        if not _clean_opt_str(args.net_ver) and not _clean_opt_str(args.version):
            return "Provide --net-ver (with --revision) or --version to identify the target catalog version."
    return None


def _resolve_or_register_remote_version(client: httpx.Client, base: str, args: argparse.Namespace) -> dict[str, Any]:
    """Fail fast before large DEF parsing and obtain canonical (net_ver, revision, layout, eco_num) from bridge."""
    if args.register_version:
        payload: dict[str, Any] = {
            "project": args.project.strip(),
            "block": args.block.strip(),
            "net_ver": args.net_ver.strip(),
            "revision": args.revision.strip(),
            "eco_num": args.eco_num.strip(),
        }
        for field in (
            "layout",
            "source_namespace",
            "previous_version",
            "previous_net_ver",
            "previous_revision",
            "previous_layout",
            "previous_eco_num",
            "previous_source_namespace",
        ):
            val = getattr(args, field, None)
            if isinstance(val, str) and val.strip():
                payload[field] = val.strip()
        resp = client.post(f"{base}/api/area-power/catalog/versions", json=payload)
    else:
        params: dict[str, str] = {
            "project": args.project.strip(),
            "block": args.block.strip(),
        }
        for field in ("version", "net_ver", "revision", "layout", "eco_num", "source_namespace"):
            val = getattr(args, field, None)
            if isinstance(val, str) and val.strip():
                params[field] = val.strip()
        resp = client.get(f"{base}/api/area-power/catalog/resolve", params=params)
    if resp.status_code not in (200, 201):
        raise RuntimeError(resp.text)
    return loads(resp.text)


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    is_upload_mode = bool(
        args.upload_dir
        or args.upload_cell_pack
        or args.upload_cell_name_pack
        or args.upload_pin_pack
        or args.upload_pmk_pack
        or args.upload_cts_pack
        or args.upload_routing_pack
        or args.upload_scan_pack
        or args.upload_net_route_pack
        or args.upload_netlist_pack
    )
    is_dry_run = bool(
        args.dry_run_dir
        or args.dry_run_svg
        or args.dry_run_cell_pack
        or args.dry_run_cell_name_pack
        or args.dry_run_pin_pack
        or args.dry_run_pmk_pack
        or args.dry_run_cts_pack
        or args.dry_run_routing_pack
        or args.dry_run_scan_pack
        or args.dry_run_net_route_pack
        or args.dry_run_netlist_pack
        or args.dry_run_auto_place_input
    )

    if is_upload_mode and (args.def_path or is_dry_run):
        print("--upload-* options cannot be combined with --def or --dry-run-*.", file=sys.stderr)
        return 2
    if not is_upload_mode and not args.def_path and not args.extra_images:
        print("Provide --def (for vector extraction), --extra-image, or --upload-dir/--upload-*-pack.", file=sys.stderr)
        return 2

    if args.cell_hier_depth < 1 or args.cell_hier_depth > MAX_HIER_DEPTH:
        print(f"--cell-hier-depth must be between 1 and {MAX_HIER_DEPTH}.", file=sys.stderr)
        return 2
    routing_grid_opt: int | None
    raw_rg = str(args.routing_grid or "auto").strip().lower()
    if raw_rg == "auto":
        routing_grid_opt = None
    else:
        try:
            rg_int = int(raw_rg)
        except ValueError:
            print(f"--routing-grid must be 'auto' or an integer between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
            return 2
        if rg_int < MIN_ROUTING_GRID_SIZE or rg_int > MAX_ROUTING_GRID_SIZE:
            print(f"--routing-grid must be between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
            return 2
        routing_grid_opt = rg_int

    if (
        args.dry_run_svg
        or args.dry_run_cell_pack
        or args.dry_run_cell_name_pack
        or args.dry_run_pin_pack
        or args.dry_run_pmk_pack
        or args.dry_run_cts_pack
        or args.dry_run_routing_pack
        or args.dry_run_scan_pack
        or args.dry_run_net_route_pack
        or args.dry_run_netlist_pack
        or args.dry_run_auto_place_input
    ) and not args.def_path:
        print("--dry-run-svg / --dry-run-*-pack options require --def.", file=sys.stderr)
        return 2
    if not is_dry_run and not args.url:
        print("VWP-bridge URL required (--url or AREA_POWER_SERVER_URL).", file=sys.stderr)
        return 2

    scene_dict: dict[str, Any] | None = None
    svg_bytes: bytes | None = None
    built_cell_pack: BuiltCellPack | None = None
    built_cell_name_pack: BuiltCellNamePack | None = None
    built_pin_pack: BuiltPinPack | None = None
    built_pmk_pack: BuiltPmkPack | None = None
    built_cts_pack: BuiltCtsPack | None = None
    built_routing_pack: BuiltRoutingPack | None = None
    built_scan_pack: BuiltScanPack | None = None
    built_net_route_pack: BuiltNetRoutePack | None = None
    built_netlist_pack: _BuiltUnifiedNetlistPack | None = None
    built_auto_place_input_bytes: bytes | None = None
    attachments_to_upload: list[tuple[str, str, str, str, bytes]] = []

    if is_upload_mode:
        bundle_identity: dict[str, Any] = {}
        try:
            if args.upload_dir:
                (
                    bundle_identity,
                    svg_bytes,
                    scene_dict,
                    built_cell_pack,
                    built_cell_name_pack,
                    built_pin_pack,
                    built_pmk_pack,
                    built_cts_pack,
                    built_routing_pack,
                    built_scan_pack,
                    built_net_route_pack,
                    built_netlist_pack,
                    bundle_atts,
                ) = _load_bundle_dir(
                    args.upload_dir,
                    want_cell_pack=bool(args.cell_pack and not args.upload_cell_pack),
                    want_cell_name_pack=bool(args.cell_name_pack and not args.upload_cell_name_pack),
                    want_pin_pack=bool(args.pin_pack and not args.upload_pin_pack),
                    want_pmk_pack=bool(args.pmk_pack and not args.upload_pmk_pack),
                    want_cts_pack=bool(args.cts_pack and not args.upload_cts_pack),
                    want_routing_pack=bool(args.routing_pack and not args.upload_routing_pack),
                    want_scan_pack=bool(args.scan_pack and not args.upload_scan_pack),
                    want_net_route_pack=bool(args.net_route_pack and not args.upload_net_route_pack),
                    want_netlist_pack=bool(args.netlist_pack and not args.upload_netlist_pack),
                )
                attachments_to_upload.extend(bundle_atts)
            if args.upload_cell_pack:
                built_cell_pack = _PACK_IO_BY_KEY["cell_pack"].load_dir(args.upload_cell_pack)
            if args.upload_cell_name_pack:
                built_cell_name_pack = _PACK_IO_BY_KEY["cell_name_pack"].load_dir(args.upload_cell_name_pack)
            if args.upload_pin_pack:
                built_pin_pack = _PACK_IO_BY_KEY["pin_pack"].load_dir(args.upload_pin_pack)
            if args.upload_pmk_pack:
                built_pmk_pack = _PACK_IO_BY_KEY["pmk_pack"].load_dir(args.upload_pmk_pack)
            if args.upload_cts_pack:
                built_cts_pack = _PACK_IO_BY_KEY["cts_pack"].load_dir(args.upload_cts_pack)
            if args.upload_routing_pack:
                built_routing_pack = _PACK_IO_BY_KEY["routing_pack"].load_dir(args.upload_routing_pack)
            if args.upload_scan_pack:
                built_scan_pack = _PACK_IO_BY_KEY["scan_pack"].load_dir(args.upload_scan_pack)
            if args.upload_net_route_pack:
                built_net_route_pack = _PACK_IO_BY_KEY["net_route_pack"].load_dir(args.upload_net_route_pack)
            if args.upload_netlist_pack:
                built_netlist_pack = _PACK_IO_BY_KEY["netlist_pack"].load_dir(args.upload_netlist_pack)
            if args.upload_auto_place_input:
                built_auto_place_input_bytes = args.upload_auto_place_input.read_bytes()
            for spec in args.extra_images:
                attachments_to_upload.append(_parse_extra_image_spec(spec))
        except Exception as exc:
            print(f"Failed to load upload artifact: {exc}", file=sys.stderr)
            return 2

        if (
            svg_bytes is None
            and built_cell_pack is None
            and built_cell_name_pack is None
            and built_pin_pack is None
            and built_pmk_pack is None
            and built_cts_pack is None
            and built_routing_pack is None
            and built_scan_pack is None
            and built_net_route_pack is None
            and built_netlist_pack is None
            and not attachments_to_upload
        ):
            print("No uploadable floorplan artifacts found in the specified --upload-* path(s).", file=sys.stderr)
            return 2
        _merge_bundle_identity(args, bundle_identity)

    args.register_version = bool(args.register_version)
    scope_kind_s = args.scope_kind or "subblock"
    title_s = (args.title or "").strip()

    catalog_err = _validate_catalog_args(args)
    if catalog_err:
        print(catalog_err, file=sys.stderr)
        return 2

    project_s = args.project.strip()
    block_s = args.block.strip()
    tool_s = _clean_opt_str(args.tool_name)

    net_ver_s = _clean_opt_str(args.net_ver)
    revision_s = _clean_opt_str(args.revision)
    layout_s = args.layout
    eco_num_s = _clean_opt_str(args.eco_num)
    source_ns_s = _clean_opt_str(args.source_namespace)
    version_s = _clean_opt_str(args.version)

    # Resolve/register catalog version up front on live uploads so pack labels match canonical server metadata
    resolved_catalog: dict[str, Any] | None = None
    base = args.url.rstrip("/") if args.url else ""
    if not is_dry_run:
        with httpx.Client(timeout=args.timeout) as pre_client:
            try:
                resolved_catalog = _resolve_or_register_remote_version(pre_client, base, args)
            except RuntimeError as exc:
                print(str(exc), file=sys.stderr)
                return 1
        ver_meta = resolved_catalog.get("version") or {}
        net_ver_s = ver_meta.get("net_ver") or net_ver_s
        revision_s = ver_meta.get("revision") or revision_s
        layout_s = ver_meta.get("layout") or layout_s
        eco_num_s = ver_meta.get("eco_num") or eco_num_s
        source_ns_s = ver_meta.get("source_namespace") or source_ns_s

    stage_key = normalize_eco_stage(eco_num_s)
    version_label_tag = format_catalog_fp_ver(
        net_ver=net_ver_s or version_s,
        revision=revision_s,
        layout=layout_s,
        eco_num=eco_num_s,
    )
    stem_suffix = re.sub(r"[^A-Za-z0-9._-]+", "_", (stage_key or eco_num_s or "floorplan").strip()).strip("_") or "floorplan"
    safe_file_stem = f"{block_s}_{stem_suffix}"

    if is_upload_mode:
        # Align offline-generated scene & pack index headers to the canonical server-resolved catalog identity
        if scene_dict is not None:
            scene_dict = dict(scene_dict)
            scene_dict["fp_ver"] = version_label_tag
            scene_dict["design_stage"] = stage_key
            scene_dict["scope_kind"] = scope_kind_s
            if tool_s is not None:
                scene_dict["tool_name"] = tool_s
            if net_ver_s is not None:
                scene_dict["net_ver"] = net_ver_s
            if revision_s is not None:
                scene_dict["revision"] = revision_s
            if layout_s is not None:
                scene_dict["layout"] = layout_s
            if eco_num_s is not None:
                scene_dict["eco_num"] = eco_num_s
        if built_cell_pack is not None:
            built_cell_pack = _PACK_IO_BY_KEY["cell_pack"].align_identity(built_cell_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_cell_name_pack is not None:
            built_cell_name_pack = _PACK_IO_BY_KEY["cell_name_pack"].align_identity(built_cell_name_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_pin_pack is not None:
            built_pin_pack = _PACK_IO_BY_KEY["pin_pack"].align_identity(built_pin_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_pmk_pack is not None:
            built_pmk_pack = _PACK_IO_BY_KEY["pmk_pack"].align_identity(built_pmk_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_cts_pack is not None:
            built_cts_pack = _PACK_IO_BY_KEY["cts_pack"].align_identity(built_cts_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_routing_pack is not None:
            built_routing_pack = _PACK_IO_BY_KEY["routing_pack"].align_identity(built_routing_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_scan_pack is not None:
            built_scan_pack = _PACK_IO_BY_KEY["scan_pack"].align_identity(built_scan_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_net_route_pack is not None:
            built_net_route_pack = _PACK_IO_BY_KEY["net_route_pack"].align_identity(built_net_route_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_netlist_pack is not None:
            built_netlist_pack = _PACK_IO_BY_KEY["netlist_pack"].align_identity(built_netlist_pack, fp_ver=version_label_tag, design_stage=stage_key)

    prelim_stats: dict[str, Any] = {}
    bench_metrics: dict[str, Any] = {}
    if not is_upload_mode and args.extra_images:
        try:
            for spec in args.extra_images:
                attachments_to_upload.append(_parse_extra_image_spec(spec))
        except Exception as exc:
            print(str(exc), file=sys.stderr)
            return 2

    if args.def_path:
        if not args.def_path.is_file():
            print(f"DEF file not found: {args.def_path}", file=sys.stderr)
            return 2
        for lp in (*args.tech_lef_paths, *args.lef_paths):
            if not lp.is_file():
                print(f"LEF file not found: {lp}", file=sys.stderr)
                return 2
        want_cts_pack = bool(args.cts_pack or args.dry_run_cts_pack or args.cts_dump or args.use_corporate_cts_extractor)
        lef_macros = parse_lef_macros(
            args.lef_paths,
            extract_pin_shapes=bool(args.pin_pack or args.dry_run_pin_pack or want_cts_pack),
            workers=args.workers,
        )
        classifier = create_macro_classifier()
        if args.use_corporate_classifier and classifier is None:
            raise CorporateClassifierNotConfigured(
                "Corporate macro classifier is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_macro_classifier()."
            )
        if classifier is not None:
            call_with_supported_kwargs(
                classifier.prepare,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                scope_kind=scope_kind_s,
                lef_macros=lef_macros,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
        cell_classifier = create_cell_classifier()
        if args.use_corporate_cell_classifier and cell_classifier is None:
            raise CorporateCellClassifierNotConfigured(
                "Corporate cell classifier is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_cell_classifier()."
            )
        if cell_classifier is not None:
            call_with_supported_kwargs(
                cell_classifier.prepare,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                scope_kind=scope_kind_s,
                lef_macros=lef_macros,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
        bist_map: dict[str, Any] = {}
        if args.bist_map:
            bist_map.update(_load_bist_map_file(args.bist_map))
        want_cell_pack = bool(args.cell_pack or args.dry_run_cell_pack)
        want_cell_name_pack = bool(args.cell_name_pack or args.dry_run_cell_name_pack)
        want_pin_pack = bool((args.pin_pack or args.dry_run_pin_pack) and lef_macros)
        want_pmk_pack = bool(args.pmk_pack or args.dry_run_pmk_pack)
        t_extract0 = time.perf_counter()
        t_parse0 = t_extract0
        section_indices: list[Any] = []
        pmk_packs_out: list[BuiltPmkPack] = []
        prelim, built_cell_pack, built_cell_name_pack, built_pin_pack = parse_def_with_all_packs(
            args.def_path,
            lef_macros,
            fp_ver=version_label_tag,
            design_stage=stage_key,
            tool_name=tool_s,
            net_ver=net_ver_s,
            revision=revision_s,
            layout=layout_s,
            eco_num=eco_num_s,
            scope_kind=scope_kind_s,
            bist_map=bist_map,
            macro_classifier=classifier,
            cell_classifier=cell_classifier,
            workers=args.workers,
            include_cell_pack=want_cell_pack,
            include_cell_name_pack=want_cell_name_pack,
            include_pin_pack=want_pin_pack,
            include_pmk_pack=want_pmk_pack,
            cell_hier_depth=args.cell_hier_depth,
            auto_detect_bist=args.auto_bist,
            section_index_out=section_indices,
            pmk_pack_out=pmk_packs_out,
        )
        built_pmk_pack = pmk_packs_out[0] if pmk_packs_out else None
        def_section_index = section_indices[0] if section_indices else None
        t_parse_sec = round(time.perf_counter() - t_parse0, 3)
        rss_self_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        rss_child_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
        # Linux ru_maxrss is KiB; macOS is bytes
        rss_div = 1024.0 * 1024.0 if sys.platform == "darwin" else 1024.0
        bench_metrics = {
            "def_file_bytes": args.def_path.stat().st_size,
            "def_parse_and_packs_sec": t_parse_sec,
            "peak_rss_self_mib": round(rss_self_kb / rss_div, 1),
            "peak_rss_child_mib": round(rss_child_kb / rss_div, 1),
        }
        if args.use_corporate_bist:
            sram_list = [
                {"inst_path": m.inst_name, "master": m.master, "bbox_um": list(m.bbox())}
                for m in prelim.macros
                if m.kind == "sram"
            ]
            corp_map = call_with_supported_kwargs(
                extract_bist_groups,
                sram_list,
                work_dir=args.def_path.resolve().parent,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
            )
            if corp_map:
                prelim = apply_bist_map_to_scene(prelim, corp_map)
        if scope_kind_s == "top":
            # Local-only TOP classification summary so the VWP owner can verify which masters became
            # BLK sub-blocks (Black-box/real-DB swap targets) vs fixed Macro. Not uploaded.
            masters_by_kind: dict[str, set[str]] = {}
            for m in prelim.macros:
                masters_by_kind.setdefault(m.kind, set()).add(m.master)
            classifier_src = "corporate" if classifier is not None else "built-in name/LEF rules"
            print(
                f"[top-classify] classifier={classifier_src}: "
                + ", ".join(
                    f"{k}={sum(1 for m in prelim.macros if m.kind == k)}"
                    for k in ("subblock", "macro", "sram")
                ),
                file=sys.stderr,
            )
            for k in ("subblock", "macro"):
                names = sorted(masters_by_kind.get(k, ()))
                if names:
                    more = f" ... (+{len(names) - 40})" if len(names) > 40 else ""
                    print(f"[top-classify] {k} masters: {', '.join(names[:40])}{more}", file=sys.stderr)
        raw_top_bus_resolver = (
            call_with_supported_kwargs(create_top_bus_resolver, project=project_s)
            if scope_kind_s == "top"
            else None
        )
        top_bus_resolver_desc: str | None = None
        if isinstance(raw_top_bus_resolver, TopBusResolverRegistry):
            top_bus_resolver_desc = raw_top_bus_resolver.describe_for_project(project_s)
            top_bus_resolver = raw_top_bus_resolver.for_project(project_s)
        else:
            top_bus_resolver = raw_top_bus_resolver
            if top_bus_resolver is not None:
                if not isinstance(top_bus_resolver, TopBusResolver):
                    raise TypeError(
                        "create_top_bus_resolver() must return TopBusResolver, TopBusResolverRegistry, or None; "
                        f"got {type(top_bus_resolver).__name__}."
                    )
                top_bus_resolver_desc = describe_top_bus_resolver(top_bus_resolver, project=project_s)
        if args.use_corporate_top_bus_resolver and top_bus_resolver is None:
            raise CorporateTopBusResolverNotConfigured(
                f"Corporate TOP bus resolver is not configured for project '{project_s}' (or scope is not top). "
                "Implement vwp/integration/corporate_floorplan.py:create_default_top_bus_resolver() "
                "or register a per-project resolver via register_project_top_bus_resolvers()."
            )
        if top_bus_resolver is not None:
            bus_kwargs: dict[str, Any] = {
                "work_dir": args.def_path.resolve().parent,
                "project": project_s,
                "block": block_s,
                "fp_ver": version_label_tag,
                "design_stage": stage_key,
                "net_ver": net_ver_s,
                "revision": revision_s,
                "layout": layout_s,
                "eco_num": eco_num_s,
            }
            call_with_supported_kwargs(top_bus_resolver.prepare, lef_macros=lef_macros, **bus_kwargs)
            top_bus_links = build_top_bus_links(
                top_bus_resolver,
                scene=prelim,
                def_path=args.def_path,
                lef_macros=lef_macros,
                iter_nets=lambda: iter_top_def_nets(args.def_path),
                **bus_kwargs,
            )
            prelim = prelim.model_copy(
                update={
                    "top_bus_links": top_bus_links,
                    "stats": {**prelim.stats, "top_bus_link_count": len(top_bus_links)},
                }
            )
            print(
                f"[top-bus] corporate resolver ({top_bus_resolver_desc}): {len(top_bus_links)} bus links",
                file=sys.stderr,
            )
        block_bus_resolver = create_block_bus_resolver() if scope_kind_s == "subblock" else None
        if args.use_corporate_block_bus_resolver and block_bus_resolver is None:
            raise CorporateBlockBusResolverNotConfigured(
                "Corporate block bus instance resolver is not configured yet (or scope is not subblock). "
                "Implement vwp/integration/corporate_floorplan.py:create_block_bus_resolver()."
            )
        if block_bus_resolver is not None:
            blk_bus_kwargs: dict[str, Any] = {
                "work_dir": args.def_path.resolve().parent,
                "project": project_s,
                "block": block_s,
                "fp_ver": version_label_tag,
                "design_stage": stage_key,
                "net_ver": net_ver_s,
                "revision": revision_s,
                "layout": layout_s,
                "eco_num": eco_num_s,
            }
            call_with_supported_kwargs(block_bus_resolver.prepare, lef_macros=lef_macros, **blk_bus_kwargs)
            bus_instances = build_block_bus_instances(
                block_bus_resolver,
                scene=prelim,
                def_path=args.def_path,
                lef_macros=lef_macros,
                iter_nets=lambda: iter_top_def_nets(args.def_path),
                **blk_bus_kwargs,
            )
            prelim = prelim.model_copy(
                update={
                    "bus_instances": bus_instances,
                    "stats": {**prelim.stats, "block_bus_instance_count": len(bus_instances)},
                }
            )
            print(f"[block-bus] corporate resolver: {len(bus_instances)} bus instances", file=sys.stderr)
        svg_bytes = render_scene_svg(prelim, mode="overview")
        reject_raw_def_or_lef(svg_bytes, f"{prelim.design_name}.svg")
        scene_dict = prelim.model_dump(mode="python")
        prelim_stats = prelim.stats

        want_routing_pack = bool(args.routing_pack or args.dry_run_routing_pack or args.routing_dump)
        want_net_route_pack = bool(args.net_route_pack or args.dry_run_net_route_pack or args.use_corporate_via_resolver)
        captured_clock_stmts: list[bytes] | None = [] if (want_cts_pack and want_net_route_pack) else None
        net_route_timings: dict[str, float] = {}
        t_route_sec = 0.0
        t_cts_sec = 0.0

        # Run parallel NETS extraction before CTS so `+ USE CLOCK` statements are captured in the same pass
        if want_net_route_pack and args.def_path is not None:
            t_rt0 = time.perf_counter()
            via_resolver = create_via_layer_resolver()
            if args.use_corporate_via_resolver and via_resolver is None:
                raise CorporateViaResolverNotConfigured(
                    "Corporate via layer resolver is not configured yet. "
                    "Implement vwp/integration/corporate_floorplan.py:create_via_layer_resolver()."
                )
            if via_resolver is not None:
                call_with_supported_kwargs(
                    via_resolver.prepare,
                    work_dir=args.def_path.resolve().parent,
                    project=project_s,
                    block=block_s,
                    fp_ver=version_label_tag,
                    scope_kind=scope_kind_s,
                    lef_macros=lef_macros,
                    design_stage=stage_key,
                    net_ver=net_ver_s,
                    revision=revision_s,
                    layout=layout_s,
                    eco_num=eco_num_s,
                )
            tech_lef_sources = [*args.tech_lef_paths, *args.lef_paths]
            tech_rules = parse_lef_tech_routing_rules(tech_lef_sources) if tech_lef_sources else None
            if tech_rules and (tech_rules.layer_widths_um or tech_rules.ndr_layer_widths_um or tech_rules.via_layer_pairs):
                print(
                    f"[net-route] Tech LEF widths loaded: {len(tech_rules.layer_widths_um)} metal layers, "
                    f"{len(tech_rules.ndr_layer_widths_um)} NDR rules, {len(tech_rules.via_layer_pairs)} via layer pairs",
                    file=sys.stderr,
                )
            overlay_anchors_in: list[dict[str, Any]] | None = None
            fetch_digest_cb: Any = None
            nr_seed_via_masters: list[str] | None = None
            nr_seed_tapers: list[float] | None = None
            nr_seed_ndrs: list[str] | None = None
            want_overlay = bool(args.net_route_overlay or args.net_route_base_dirs) and int(args.net_route_max_depth) > 0
            if not want_overlay and args.reverse_delta and not is_dry_run and base:
                seed_scope = {
                    "project": project_s,
                    "block": block_s,
                    "version": version_s if not net_ver_s else None,
                    "net_ver": net_ver_s,
                    "revision": revision_s,
                    "layout": layout_s,
                    "eco_num": eco_num_s,
                    "source_namespace": source_ns_s,
                    "tool_name": tool_s,
                }
                try:
                    with httpx.Client(timeout=min(args.timeout, 30.0)) as seed_client:
                        sresp = seed_client.post(
                            f"{base}/api/area-power/floorplans/chunks/missing",
                            json={**seed_scope, "pack_family": "net_route", "sha256s": [], "want_net_route_seed": True},
                        )
                    if sresp.status_code == 200:
                        nr_seed = sresp.json().get("net_route_seed")
                        if isinstance(nr_seed, dict):
                            nr_seed_via_masters = list(nr_seed.get("via_masters") or []) or None
                            nr_seed_tapers = [float(x) for x in (nr_seed.get("taper_widths_um") or [])] or None
                            nr_seed_ndrs = list(nr_seed.get("ndr_names") or []) or None
                except Exception:
                    pass
            if want_overlay and args.net_route_base_dirs:
                local_anchors: list[dict[str, Any]] = []
                local_digest_paths: dict[str, Path] = {}
                for r_idx, bdir in enumerate(args.net_route_base_dirs):
                    cand_dir = bdir / "net_route_pack" if (bdir / "net_route_pack" / "anchor_meta.json").is_file() else bdir
                    mfile = cand_dir / "anchor_meta.json"
                    if not mfile.is_file():
                        continue
                    try:
                        ameta = json.loads(mfile.read_text(encoding="utf-8"))
                        dig_dir = cand_dir / "digests"
                        dshas = list(ameta.get("digest_shas") or [])
                        if dshas and all((dig_dir / f"{s}.fpnet").is_file() for s in dshas):
                            for s in dshas:
                                local_digest_paths[s] = dig_dir / f"{s}.fpnet"
                            ameta["order_rank"] = r_idx + 1
                            local_anchors.append(ameta)
                    except Exception:
                        continue
                if local_anchors:
                    overlay_anchors_in = local_anchors
                    fetch_digest_cb = lambda shas: [local_digest_paths[s].read_bytes() for s in shas if s in local_digest_paths]
            elif want_overlay and not is_dry_run and base:
                anchor_scope = {
                    "project": project_s,
                    "block": block_s,
                    "version": version_s if not net_ver_s else None,
                    "net_ver": net_ver_s,
                    "revision": revision_s,
                    "layout": layout_s,
                    "eco_num": eco_num_s,
                    "source_namespace": source_ns_s,
                    "tool_name": tool_s,
                }
                try:
                    with httpx.Client(timeout=args.timeout) as anc_client:
                        aresp = anc_client.post(
                            f"{base}/api/area-power/floorplans/net-route-anchors",
                            json={
                                **anchor_scope,
                                "includes_clock_nets": bool(args.net_route_include_clock),
                                "max_depth": int(args.net_route_max_depth),
                            },
                        )
                    if aresp.status_code == 200:
                        adata = aresp.json()
                        found_ancs = list(adata.get("anchors") or [])
                        if found_ancs:
                            overlay_anchors_in = found_ancs

                            def _fetch_remote_digests(shas: Sequence[str]) -> list[bytes] | None:
                                out_frames: list[bytes] = []
                                with httpx.Client(timeout=args.timeout) as f_client:
                                    for sh in shas:
                                        fresp = f_client.post(
                                            f"{base}/api/area-power/floorplans/chunks/fetch",
                                            json={**anchor_scope, "pack_family": "net_route", "sha256s": [sh]},
                                        )
                                        if fresp.status_code != 200:
                                            return None
                                        unpacked = unpack_cas_chunk_batch(fresp.content)
                                        by_sha = {k: v for k, v in unpacked}
                                        if sh not in by_sha:
                                            return None
                                        out_frames.append(by_sha[sh])
                                return out_frames

                            fetch_digest_cb = _fetch_remote_digests
                except Exception as exc:
                    print(f"[net-route] Overlay anchor query skipped (falling back to full Base): {exc}", file=sys.stderr)

            built_net_route_pack, dual_routing_pack = extract_def_net_routes_and_routing_pack(
                args.def_path,
                prelim,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                include_clock_nets=bool(args.net_route_include_clock),
                build_routing_pack=bool(want_routing_pack and not args.routing_dump),
                grid_size=routing_grid_opt,
                codec=args.net_route_codec,
                compress_workers=args.workers,
                default_widths_by_layer_um=(tech_rules.layer_widths_um or None) if tech_rules else None,
                extra_ndr_widths_by_rule_um=(tech_rules.ndr_layer_widths_um or None) if tech_rules else None,
                via_resolver=via_resolver,
                lef_via_layer_pairs=(tech_rules.via_layer_pairs or None) if tech_rules else None,
                def_section_index=def_section_index,
                clock_stmts_out=captured_clock_stmts,
                timing_out=net_route_timings,
                overlay_anchors=overlay_anchors_in,
                fetch_digest_shards=fetch_digest_cb,
                build_digest=want_overlay,
                max_overlay_depth=int(args.net_route_max_depth),
                seed_via_masters=nr_seed_via_masters,
                seed_taper_widths_um=nr_seed_tapers,
                seed_ndr_names=nr_seed_ndrs,
            )
            t_route_sec = round(time.perf_counter() - t_rt0, 3)
            if built_net_route_pack is not None:
                if built_net_route_pack.overlay_stats:
                    ost = built_net_route_pack.overlay_stats
                    if ost.get("mode") == "overlay":
                        chg_pct = 100.0 * float(ost.get("changed_ratio") or 0.0)
                        print(
                            f"[net-route] Overlay d{ost.get('depth')}<-{ost.get('parent_fp_ver') or 'anchor'} "
                            f"({ost.get('reason')}): changed={ost.get('modified_nets', 0) + ost.get('added_nets', 0):,}/"
                            f"{ost.get('total_nets', 0):,} ({chg_pct:.2f}%), deleted={ost.get('deleted_nets', 0):,}, "
                            f"tombstone={ost.get('tombstone_bytes', 0)/1024:.1f} KiB, "
                            f"pack={built_net_route_pack.total_bytes/1024:.1f} KiB",
                            file=sys.stderr,
                        )
                    else:
                        print(
                            f"[net-route] Base L0 ({ost.get('reason')}): {ost.get('total_nets', 0):,} nets, "
                            f"pack={built_net_route_pack.total_bytes/1024:.1f} KiB, "
                            f"digest={ost.get('digest_total_bytes', 0)/1024:.1f} KiB ({ost.get('digest_shard_count', 0)} shard(s))",
                            file=sys.stderr,
                        )
                if built_net_route_pack.via_resolution_stats and built_net_route_pack.via_resolution_stats.get("total", 0) > 0:
                    print(format_via_resolution_log(built_net_route_pack.via_resolution_stats), file=sys.stderr)
                if built_net_route_pack.via_filter_stats and built_net_route_pack.via_filter_stats.get("total", 0) > 0:
                    print(format_via_filter_log(built_net_route_pack.via_filter_stats), file=sys.stderr)
            if dual_routing_pack is not None:
                built_routing_pack = dual_routing_pack

        want_netlist_pack = bool(args.netlist_pack or args.dry_run_netlist_pack)
        if want_netlist_pack and args.def_path is not None:
            t_nl0 = time.perf_counter()
            cell_lib = CellMetaLibrary()
            src_label = args.def_path.name
            seed_str = f"{version_label_tag}|{stage_key or ''}|{prelim.design_name}|{src_label}"
            nl_pack_id = f"netlist-{sha256(seed_str.encode('utf-8')).hexdigest()[:16]}"

            want_nl_overlay = bool((args.netlist_overlay or args.netlist_base_dirs) and int(args.netlist_max_depth) > 0)
            nl_overlay_anchors: list[dict[str, Any]] | None = None
            nl_fetch_digests_fn: Callable[[Sequence[str]], list[bytes] | None] | None = None
            if want_nl_overlay and args.netlist_base_dirs:
                local_nl_anchors: list[dict[str, Any]] = []
                local_nl_digest_map: dict[str, Path] = {}
                for r_idx, bdir in enumerate(args.netlist_base_dirs):
                    am_path = bdir / "anchor_meta.json"
                    if not am_path.is_file():
                        continue
                    try:
                        am = loads(am_path.read_text(encoding="utf-8"))
                        dshas = [str(s).lower() for s in (am.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
                        if not dshas:
                            continue
                        ok_all = True
                        for dsha in dshas:
                            dp = bdir / "digests" / f"{dsha}.fpnetl"
                            if dp.is_file():
                                local_nl_digest_map[dsha] = dp
                            else:
                                ok_all = False
                                break
                        if ok_all:
                            am["order_rank"] = 1000 + r_idx
                            local_nl_anchors.append(am)
                    except Exception:
                        pass
                if local_nl_anchors:
                    nl_overlay_anchors = local_nl_anchors
                    nl_fetch_digests_fn = lambda shas: [local_nl_digest_map[s].read_bytes() for s in shas if s in local_nl_digest_map]
            elif want_nl_overlay and not is_dry_run and args.url:
                nl_base_url = str(args.url).rstrip("/")
                nl_anc_body = {
                    k: v for k, v in {
                        "project": project_s,
                        "block": block_s,
                        "version": version_s,
                        "net_ver": net_ver_s,
                        "revision": revision_s,
                        "layout": layout_s,
                        "eco_num": eco_num_s,
                        "source_namespace": source_ns_s,
                        "source_kind": "def",
                        "has_coords": True,
                        "max_depth": int(args.netlist_max_depth),
                    }.items() if v is not None
                }
                try:
                    with httpx.Client(timeout=min(float(args.timeout), 60.0)) as aclient:
                        aresp = aclient.post(f"{nl_base_url}/api/area-power/circuit/netlist-anchors", json=nl_anc_body)
                        if aresp.status_code == 200:
                            adata = aresp.json()
                            if isinstance(adata, dict) and adata.get("anchors"):
                                nl_overlay_anchors = list(adata["anchors"])

                                def _fetch_remote_nl_digests(shas: Sequence[str]) -> list[bytes] | None:
                                    fbody = {
                                        k: v for k, v in {
                                            "project": project_s,
                                            "block": block_s,
                                            "version": version_s,
                                            "net_ver": net_ver_s,
                                            "revision": revision_s,
                                            "layout": layout_s,
                                            "eco_num": eco_num_s,
                                            "source_namespace": source_ns_s,
                                            "pack_family": "netlist_pack",
                                            "sha256s": list(shas),
                                        }.items() if v is not None
                                    }
                                    try:
                                        with httpx.Client(timeout=float(args.timeout)) as fclient:
                                            fresp = fclient.post(f"{nl_base_url}/api/area-power/circuit/chunks/fetch", json=fbody)
                                            if fresp.status_code != 200:
                                                return None
                                            entries = dict(unpack_cas_chunk_batch(fresp.content))
                                            out_b = [entries[s] for s in shas if s in entries]
                                            return out_b if len(out_b) == len(shas) else None
                                    except Exception:
                                        return None

                                nl_fetch_digests_fn = _fetch_remote_nl_digests
                except Exception:
                    pass

            nl_extras: dict[str, Any] = {}
            nl_idx_bytes, nl_part_frames, nl_idx = build_def_netlist_pack(
                args.def_path,
                pack_id=nl_pack_id,
                design_stage=stage_key or "",
                source_label=src_label,
                lef_macros=lef_macros,
                cell_lib=cell_lib,
                scene=prelim,
                def_section_index=def_section_index,
                include_clock_nets=True,
                workers=args.workers,
                overlay_anchors=nl_overlay_anchors,
                fetch_digest_shards=nl_fetch_digests_fn,
                build_digest=want_nl_overlay,
                max_overlay_depth=int(args.netlist_max_depth),
                overlay_extras_out=nl_extras,
            )
            if nl_idx.summary.instance_count > 0:
                built_netlist_pack = _BuiltUnifiedNetlistPack(
                    index=nl_idx,
                    index_bytes=nl_idx_bytes,
                    index_sha256=sha256(nl_idx_bytes).hexdigest(),
                    part_frames=nl_part_frames,
                    source_label=src_label,
                    tombstone_sha256=nl_extras.get("tombstone_sha256"),
                    tombstone_bytes=nl_extras.get("tombstone_bytes"),
                    digest_shards=tuple(nl_extras.get("digest_shards") or ()),
                    overlay_stats=nl_extras.get("overlay_stats"),
                )
                if nl_idx.overlay is not None:
                    ov = nl_idx.overlay
                    print(
                        f"[netlist] Overlay d{ov.depth}<-{ov.parent_fp_ver or ov.parent_index_sha256[:12]}: "
                        f"own_nets={ov.own_net_count}/{nl_idx.summary.net_count}, "
                        f"tombstone={ov.tombstone_byte_length / 1024:.1f} KiB",
                        file=sys.stderr,
                    )
                bench_metrics["netlist_pack_sec"] = round(time.perf_counter() - t_nl0, 3)

        if want_cts_pack:
            t_cts0 = time.perf_counter()
            cts_extractor = create_cts_extractor()
            if args.use_corporate_cts_extractor and cts_extractor is None:
                raise CorporateCtsExtractorNotConfigured(
                    "Corporate CTS extractor is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_cts_extractor()."
                )
            built_cts_pack = extract_and_build_cts_pack(
                def_path=args.def_path,
                lef_paths=list(args.lef_paths),
                scene=prelim,
                project=project_s,
                block=block_s,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
                cts_dump_path=args.cts_dump,
                cts_bounds_path=args.cts_bounds,
                routing_mode=args.cts_routing,
                clock_policy=args.cts_clock_policy,
                extractor=cts_extractor,
                lef_macros=lef_macros,
                def_section_index=def_section_index,
                pre_extracted_clock_net_stmts=captured_clock_stmts,
                workers=args.workers,
            )
            t_cts_sec = round(time.perf_counter() - t_cts0, 3)
            if built_cts_pack is not None and built_cts_pack.index.unmatched_clock_nets:
                um_all = built_cts_pack.index.unmatched_clock_nets
                um_ports = sum(1 for u in um_all if u.kind == "unmatched_port")
                um_int = len(um_all) - um_ports
                print(
                    f"[cts] clock_policy={built_cts_pack.index.clock_policy or args.cts_clock_policy}: "
                    f"{len(built_cts_pack.index.clocks)} clocks, "
                    f"{len(um_all)} unmatched physical clock nets preserved in diagnostics "
                    f"({um_ports} ports, {um_int} internal)",
                    file=sys.stderr,
                )

        if want_routing_pack and built_routing_pack is None:
            t_rtg_only0 = time.perf_counter()
            built_routing_pack = extract_and_build_routing_pack(
                def_path=args.def_path,
                scene=prelim,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                routing_dump_path=args.routing_dump,
                grid_size=routing_grid_opt,
                workers=args.workers,
            )
            t_route_sec = round(t_route_sec + (time.perf_counter() - t_rtg_only0), 3)

        want_scan_pack = bool(args.scan_pack or args.dry_run_scan_pack or args.scan_def_paths or args.scan_map or args.use_corporate_scan_resolver)
        t_scan_sec = 0.0
        if want_scan_pack:
            scan_resolver = create_scan_resolver()
            if args.use_corporate_scan_resolver and scan_resolver is None:
                raise CorporateScanResolverNotConfigured(
                    "Corporate scan resolver is not configured yet. Implement vwp/integration/corporate_floorplan.py:create_scan_resolver()."
                )
            for sdp in args.scan_def_paths:
                if not sdp.is_file():
                    print(f"Scan DEF file not found: {sdp}", file=sys.stderr)
                    return 2
            explicit_scan_specs = []
            scan_map_defs: list[Path] = []
            scan_src_tool: Any = "def"
            if args.scan_map:
                if not args.scan_map.is_file():
                    print(f"Scan map JSON file not found: {args.scan_map}", file=sys.stderr)
                    return 2
                explicit_scan_specs, scan_map_defs, scan_src_tool = load_scan_map_file(args.scan_map)
            t_scan0 = time.perf_counter()
            total_def_ffs = (
                int(built_cell_pack.index.totals.ff_count)
                if built_cell_pack is not None
                else (int(built_cell_name_pack.index.totals.ff_count) if built_cell_name_pack is not None else None)
            )
            built_scan_pack = extract_and_build_scan_pack(
                def_path=args.def_path,
                scene=prelim,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                lef_macros=lef_macros,
                scan_def_paths=[*args.scan_def_paths, *scan_map_defs],
                explicit_specs=explicit_scan_specs,
                source_tool=scan_src_tool,
                resolver=scan_resolver,
                work_dir=args.def_path.parent,
                project=project_s,
                block=block_s,
                net_ver=net_ver_s,
                revision=revision_s,
                layout=layout_s,
                eco_num=eco_num_s,
                cts_pack=built_cts_pack,
                total_def_ff_count=total_def_ffs,
                occ_threshold_um=args.occ_cluster_threshold,
                def_section_index=def_section_index,
                workers=args.workers,
            )
            t_scan_sec = round(time.perf_counter() - t_scan0, 3)

        t_total_extract_sec = round(time.perf_counter() - t_extract0, 3)
        accel_label = "rust" if get_rust_accel() is not None else "python"
        bench_metrics.update(
            {
                "net_route_and_routing_sec": t_route_sec,
                **({"net_route_breakdown": net_route_timings} if net_route_timings else {}),
                "cts_pack_sec": t_cts_sec,
                "scan_pack_sec": t_scan_sec,
                "total_extract_sec": t_total_extract_sec,
                "workers": args.workers or min(16, os.cpu_count() or 1),
                "accel": accel_label,
            }
        )
        rt_detail = (
            f" (parse={net_route_timings.get('nets_parse_sec', 0):.2f}s"
            f", cal={net_route_timings.get('via_calibrate_sec', 0):.2f}s"
            f", enc={net_route_timings.get('chunk_encode_sec', 0):.2f}s)"
            if net_route_timings
            else ""
        )
        print(
            f"[timing] accel={accel_label} cell/pin/name={t_parse_sec:.2f}s, net_route/rtg={t_route_sec:.2f}s{rt_detail}, "
            f"cts={t_cts_sec:.2f}s, total={t_total_extract_sec:.2f}s (workers={bench_metrics['workers']})",
            file=sys.stderr,
        )

        if (args.auto_place_input or args.dry_run_auto_place_input or args.pdn_spec_path) and scene_dict is not None:
            pdn_dict: dict[str, Any] = {}
            if args.pdn_spec_path and args.pdn_spec_path.is_file():
                pdn_text = args.pdn_spec_path.read_text(encoding="utf-8", errors="replace")
                pdn_dict = parse_pdn_spec(pdn_text)
            scene_obj = FloorplanScene.model_validate(scene_dict)
            input_pack_dict = synthesize_input_pack_from_scene(
                scene_obj,
                pdn_spec=pdn_dict,
                ignore_existing_cells=bool(args.ignore_existing_cells),
            )
            built_auto_place_input_bytes = encode_auto_placement_input_pack(input_pack_dict)

    if is_dry_run:
        dry_summary: dict[str, Any] = {
            "status": "dry_run_ok",
            "eco_num": eco_num_s,
            "stage": stage_key,
            "fp_ver": version_label_tag,
            "stats": prelim_stats,
            **({"benchmark": bench_metrics} if bench_metrics else {}),
        }
        if args.dry_run_dir:
            bundle_dir: Path = args.dry_run_dir
            bundle_dir.mkdir(parents=True, exist_ok=True)
            manifest: dict[str, Any] = {
                "format": BUNDLE_MANIFEST_FORMAT,
                "format_version": BUNDLE_MANIFEST_VERSION,
                "identity": {
                    "project": project_s,
                    "block": block_s,
                    "version": version_s if not net_ver_s else None,
                    "net_ver": net_ver_s,
                    "revision": revision_s,
                    "layout": layout_s,
                    "eco_num": eco_num_s,
                    "source_namespace": source_ns_s,
                    "tool_name": tool_s,
                    "scope_kind": scope_kind_s,
                    "title": title_s,
                    "register_version": bool(args.register_version),
                    "previous_version": _clean_opt_str(args.previous_version),
                    "previous_net_ver": _clean_opt_str(args.previous_net_ver),
                    "previous_revision": _clean_opt_str(args.previous_revision),
                    "previous_layout": args.previous_layout,
                    "previous_eco_num": _clean_opt_str(args.previous_eco_num),
                    "previous_source_namespace": _clean_opt_str(args.previous_source_namespace),
                },
                "fp_ver": version_label_tag,
                "stage": stage_key,
                "safe_file_stem": safe_file_stem,
                "master": None,
                "cell_pack": None,
                "cell_name_pack": None,
                "pin_pack": None,
                "pmk_pack": None,
                "cts_pack": None,
                "routing_pack": None,
                "scan_pack": None,
                "net_route_pack": None,
                "attachments": [],
            }
            if svg_bytes is not None and scene_dict is not None:
                svg_file = bundle_dir / "overview.svg"
                scene_file = bundle_dir / "scene.json"
                scene_bytes = dumps(scene_dict).encode("utf-8")
                svg_file.write_bytes(svg_bytes)
                scene_file.write_bytes(scene_bytes)
                manifest["master"] = {
                    "svg": "overview.svg",
                    "svg_sha256": sha256(svg_bytes).hexdigest(),
                    "svg_bytes": len(svg_bytes),
                    "scene": "scene.json",
                    "scene_sha256": sha256(scene_bytes).hexdigest(),
                    "scene_bytes": len(scene_bytes),
                }
                dry_summary["svg_path"] = str(svg_file)
                dry_summary["scene_path"] = str(scene_file)
            for key, ext, pack_obj, summary_fn in (
                ("cell_pack", "fpcell", built_cell_pack, _cell_pack_summary),
                ("cell_name_pack", "fpname", built_cell_name_pack, _cell_name_pack_summary),
                ("pin_pack", "fppin", built_pin_pack, _pin_pack_summary),
                ("pmk_pack", "fppmk", built_pmk_pack, _pmk_pack_summary),
                ("cts_pack", "fpcts", built_cts_pack, _cts_pack_summary),
                ("routing_pack", "fprtg", built_routing_pack, _routing_pack_summary),
                ("scan_pack", "fpscan", built_scan_pack, _scan_pack_summary),
            ):
                if pack_obj is not None:
                    p_dir = bundle_dir / key
                    _write_pack_dir(p_dir, ext, pack_obj.index_bytes, pack_obj.parts)
                    manifest[key] = {
                        "dir": key,
                        "pack_id": pack_obj.index.pack_id,
                        "part_count": len(pack_obj.parts),
                        "index": f"index.{ext}",
                        "index_sha256": pack_obj.index_sha256,
                    }
                    dry_summary[key] = summary_fn(p_dir, pack_obj)
            if built_net_route_pack is not None:
                nr_dir = bundle_dir / "net_route_pack"
                _write_net_route_pack_dir(nr_dir, built_net_route_pack)
                manifest["net_route_pack"] = {
                    "dir": "net_route_pack",
                    "pack_id": built_net_route_pack.index.pack_id,
                    "chunk_count": len(built_net_route_pack.chunks),
                    "index": "index.fpnet",
                    "index_sha256": built_net_route_pack.index_sha256,
                }
                dry_summary["net_route_pack"] = _net_route_pack_summary(nr_dir, built_net_route_pack)
            if built_netlist_pack is not None:
                nl_dir = bundle_dir / "netlist_pack"
                _write_netlist_pack_dir(nl_dir, built_netlist_pack)
                manifest["netlist_pack"] = {
                    "dir": "netlist_pack",
                    "pack_id": built_netlist_pack.index.pack_id,
                    "part_count": len(built_netlist_pack.part_frames),
                    "index": "index.fpnetl",
                    "index_sha256": built_netlist_pack.index_sha256,
                }
                dry_summary["netlist_pack"] = _netlist_pack_summary(nl_dir, built_netlist_pack)
            if attachments_to_upload:
                att_dir = bundle_dir / "attachments"
                att_dir.mkdir(parents=True, exist_ok=True)
                for idx, (kind, view_name, mime, orig_name, img_bytes) in enumerate(attachments_to_upload):
                    safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", orig_name).strip("_") or f"attachment_{idx}.png"
                    rel_file = f"attachments/{idx:03d}_{safe_name}"
                    (bundle_dir / rel_file).write_bytes(img_bytes)
                    manifest["attachments"].append({
                        "artifact_kind": kind,
                        "view_name": view_name,
                        "mime_type": mime,
                        "original_filename": orig_name,
                        "file": rel_file,
                        "sha256": sha256(img_bytes).hexdigest(),
                    })
                dry_summary["attachment_count"] = len(attachments_to_upload)
            manifest_file = bundle_dir / BUNDLE_MANIFEST_FILENAME
            manifest_file.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            dry_summary["bundle_dir"] = str(bundle_dir)
            dry_summary["manifest_path"] = str(manifest_file)

        if args.dry_run_svg and svg_bytes is not None:
            args.dry_run_svg.parent.mkdir(parents=True, exist_ok=True)
            args.dry_run_svg.write_bytes(svg_bytes)
            dry_summary["svg_path"] = str(args.dry_run_svg)
        for target_dir, key, ext, pack_obj, summary_fn in (
            (args.dry_run_cell_pack, "cell_pack", "fpcell", built_cell_pack, _cell_pack_summary),
            (args.dry_run_cell_name_pack, "cell_name_pack", "fpname", built_cell_name_pack, _cell_name_pack_summary),
            (args.dry_run_pin_pack, "pin_pack", "fppin", built_pin_pack, _pin_pack_summary),
            (args.dry_run_pmk_pack, "pmk_pack", "fppmk", built_pmk_pack, _pmk_pack_summary),
            (args.dry_run_cts_pack, "cts_pack", "fpcts", built_cts_pack, _cts_pack_summary),
            (args.dry_run_routing_pack, "routing_pack", "fprtg", built_routing_pack, _routing_pack_summary),
            (args.dry_run_scan_pack, "scan_pack", "fpscan", built_scan_pack, _scan_pack_summary),
        ):
            if target_dir:
                target_dir.mkdir(parents=True, exist_ok=True)
                if pack_obj is not None:
                    _write_pack_dir(target_dir, ext, pack_obj.index_bytes, pack_obj.parts)
                    dry_summary[key] = summary_fn(target_dir, pack_obj)
                else:
                    dry_summary[key] = None
        if args.dry_run_net_route_pack:
            args.dry_run_net_route_pack.mkdir(parents=True, exist_ok=True)
            if built_net_route_pack is not None:
                _write_net_route_pack_dir(args.dry_run_net_route_pack, built_net_route_pack)
                dry_summary["net_route_pack"] = _net_route_pack_summary(args.dry_run_net_route_pack, built_net_route_pack)
            else:
                dry_summary["net_route_pack"] = None
        if args.dry_run_netlist_pack:
            args.dry_run_netlist_pack.mkdir(parents=True, exist_ok=True)
            if built_netlist_pack is not None:
                _write_netlist_pack_dir(args.dry_run_netlist_pack, built_netlist_pack)
                dry_summary["netlist_pack"] = _netlist_pack_summary(args.dry_run_netlist_pack, built_netlist_pack)
            else:
                dry_summary["netlist_pack"] = None
        if args.dry_run_auto_place_input:
            args.dry_run_auto_place_input.parent.mkdir(parents=True, exist_ok=True)
            if built_auto_place_input_bytes is not None:
                args.dry_run_auto_place_input.write_bytes(built_auto_place_input_bytes)
                dry_summary["auto_place_input"] = {
                    "path": str(args.dry_run_auto_place_input),
                    "bytes": len(built_auto_place_input_bytes),
                    "sha256": sha256(built_auto_place_input_bytes).hexdigest(),
                }
            else:
                dry_summary["auto_place_input"] = None
        print(dumps(dry_summary))
        return 0

    common_identity: dict[str, Any] = {
        "project": project_s,
        "block": block_s,
        "version": version_s if not net_ver_s else None,
        "net_ver": net_ver_s,
        "revision": revision_s,
        "layout": layout_s,
        "eco_num": eco_num_s,
        "source_namespace": source_ns_s,
        "tool_name": tool_s,
    }

    with httpx.Client(timeout=args.timeout) as client:
        if svg_bytes is not None and scene_dict is not None:
            meta = {
                **common_identity,
                "scope_kind": scope_kind_s,
                "title": title_s,
                "scene": scene_dict,
            }
            svg_wire = svg_bytes
            if not svg_wire.startswith(b"\x1f\x8b"):
                svg_gz = gzip.compress(svg_wire, compresslevel=6, mtime=0)
                if len(svg_gz) < len(svg_wire):
                    svg_wire = svg_gz
            resp = client.post(
                f"{base}/api/area-power/floorplans",
                data={"metadata": dumps(meta)},
                files={"file": (f"{safe_file_stem}.svg", svg_wire, "image/svg+xml")},
            )
            if resp.status_code not in (200, 201):
                print(resp.text, file=sys.stderr)
                return 1
            print(resp.text)

        cas_cache_root = None if args.no_cas_cache else (args.cas_cache_dir or default_vwp_cas_cache_dir())
        vwp_local_cache = VwpCasLocalCache(cas_cache_root) if (args.reverse_delta and cas_cache_root is not None) else None
        rev_workers = int(args.workers or 0)
        rev_stride = max(2, min(32, int(args.reverse_delta_stride)))

        for pack_obj, endpoint, ext, file_tag, fmt_ver, pfamily in (
            (built_cell_pack, "cell-pack", "fpcell", "", built_cell_pack.index.format_version if built_cell_pack is not None else 0, "cell_pack"),
            (built_cell_name_pack, "cell-name-pack", "fpname", "_names", CELL_NAME_PACK_FORMAT_VERSION, "cell_name_pack"),
            (built_pin_pack, "pin-pack", "fppin", "_pins", PIN_PACK_FORMAT_VERSION, "pin_pack"),
            (built_pmk_pack, "pmk-pack", "fppmk", "_pmk", PMK_PACK_FORMAT_VERSION, "pmk_pack"),
            (built_cts_pack, "cts-pack", "fpcts", "_cts", CTS_PACK_FORMAT_VERSION, "cts_pack"),
            (built_routing_pack, "routing-pack", "fprtg", "_routing", built_routing_pack.index.format_version if built_routing_pack is not None else ROUTING_PACK_FORMAT_VERSION, "routing_pack"),
            (built_scan_pack, "scan-pack", "fpscan", "_scan", SCAN_PACK_FORMAT_VERSION, "scan_pack"),
        ):
            if pack_obj is not None:
                rc = _upload_standard_pack(
                    client,
                    base,
                    common_identity,
                    safe_file_stem,
                    pack_obj,
                    endpoint=endpoint,
                    ext=ext,
                    file_tag=file_tag,
                    format_version=fmt_ver,
                    pack_family=pfamily,
                    enable_reverse_delta=bool(args.reverse_delta),
                    checkpoint_stride=rev_stride,
                    workers=rev_workers,
                    local_cache=vwp_local_cache,
                )
                if rc != 0:
                    return rc

        if built_net_route_pack is not None:
            nr_chunks = built_net_route_pack.chunks
            cas_items: list[tuple[str, bytes]] = [(c.sha256, c.framed_bytes) for c in nr_chunks]
            if built_net_route_pack.tombstone_sha256 and built_net_route_pack.tombstone_bytes:
                cas_items.append((built_net_route_pack.tombstone_sha256, built_net_route_pack.tombstone_bytes))
            digest_shas_upload: list[str] = []
            for dsha, dbytes, _ in built_net_route_pack.digest_shards:
                cas_items.append((dsha, dbytes))
                digest_shas_upload.append(dsha)

            nr_use_rev = bool(args.reverse_delta and built_net_route_pack.index.overlay is None and not digest_shas_upload)
            nr_cas_res = upload_cas_with_reverse_delta(
                client,
                f"{base}/api/area-power/floorplans",
                common_identity,
                pack_family="net_route",
                items=cas_items,
                file_stem=f"{safe_file_stem}_net",
                include_pack_family=True,
                enable_reverse_delta=nr_use_rev,
                checkpoint_stride=rev_stride,
                workers=rev_workers,
                local_cache=vwp_local_cache,
                want_index_plan=nr_use_rev,
                index_sha256=built_net_route_pack.index_sha256,
            )
            if not nr_cas_res.get("ok"):
                print(nr_cas_res.get("error_text") or "Net-route CAS upload failed.", file=sys.stderr)
                return 1
            nr_idx_plan = nr_cas_res.get("index_plan")

            # Step 3: Commit DAFPNET1 index manifest atomically (with rolling digest_shas if legacy overlay)
            nr_idx_meta: dict[str, Any] = {
                **common_identity,
                "pack_id": built_net_route_pack.index.pack_id,
                "chunk_count": len(nr_chunks),
                "sha256": built_net_route_pack.index_sha256,
                "format_version": NET_ROUTE_PACK_FORMAT_VERSION,
            }
            if digest_shas_upload:
                nr_idx_meta["digest_shas"] = digest_shas_upload
            if nr_idx_plan is not None:
                nr_idx_meta["rev_chain_len"] = int(nr_idx_plan.get("next_chain_len") or 0)
            nresp = client.post(
                f"{base}/api/area-power/floorplans/net-route-pack",
                data={"metadata": dumps(nr_idx_meta)},
                files={"file": (f"{safe_file_stem}_net_index.fpnet", built_net_route_pack.index_bytes, "application/octet-stream")},
            )
            if nresp.status_code not in (200, 201):
                print(nresp.text, file=sys.stderr)
                return 1
            try:
                ndata = nresp.json()
                nr_idx_rev: dict[str, Any] | None = None
                if isinstance(ndata, dict) and nr_use_rev and nr_idx_plan is not None and ndata.get("artifact_id"):
                    nr_idx_rev = commit_index_reverse_delta(
                        client,
                        f"{base}/api/area-power/floorplans",
                        common_identity,
                        pack_family="net_route",
                        new_index_artifact_id=str(ndata["artifact_id"]),
                        new_index_bytes=built_net_route_pack.index_bytes,
                        new_index_sha256=built_net_route_pack.index_sha256,
                        index_plan=nr_idx_plan,
                        include_pack_family=True,
                        workers=rev_workers,
                        local_cache=vwp_local_cache,
                    )
                if isinstance(ndata, dict):
                    ndata["upload_dedup"] = {
                        "total_chunks": len(nr_chunks),
                        "total_cas_objects": int(nr_cas_res.get("unique_parts") or len(cas_items)),
                        "uploaded_chunks": int(nr_cas_res.get("uploaded_parts") or 0),
                        "reused_chunks": int(nr_cas_res.get("reused_parts") or 0),
                        "uploaded_bytes": int(nr_cas_res.get("uploaded_bytes") or 0),
                        "saved_bytes": int(nr_cas_res.get("saved_bytes") or 0),
                        "overlay_depth": built_net_route_pack.index.overlay.depth if built_net_route_pack.index.overlay else 0,
                        "reverse_delta": nr_cas_res.get("reverse_delta"),
                        **({"index_reverse_delta": nr_idx_rev} if nr_idx_rev and (nr_idx_rev.get("flipped_indices") or nr_idx_rev.get("frozen_indices")) else {}),
                    }
                    if built_net_route_pack.overlay_stats:
                        ndata["overlay_stats"] = built_net_route_pack.overlay_stats
                    print(dumps(ndata))
                else:
                    print(nresp.text)
            except Exception:
                print(nresp.text)

        if built_netlist_pack is not None:
            nl_refs = built_netlist_pack.index.parts
            nl_cas_items: list[tuple[str, bytes]] = [(ref.sha256, frame) for ref, frame in zip(nl_refs, built_netlist_pack.part_frames)]
            if built_netlist_pack.tombstone_sha256 and built_netlist_pack.tombstone_bytes:
                nl_cas_items.append((built_netlist_pack.tombstone_sha256, built_netlist_pack.tombstone_bytes))
            nl_digest_shas: list[str] = []
            for dsha, dbytes, _ in built_netlist_pack.digest_shards:
                nl_cas_items.append((dsha, dbytes))
                nl_digest_shas.append(dsha)
            circuit_scope = {
                k: v for k, v in common_identity.items()
                if k in ("project", "block", "version", "net_ver", "revision", "layout", "eco_num", "source_namespace") and v is not None
            }
            nl_use_rev = bool(args.reverse_delta and built_netlist_pack.index.overlay is None and not nl_digest_shas)
            nl_cas_res = upload_cas_with_reverse_delta(
                client,
                f"{base}/api/area-power/circuit",
                circuit_scope,
                pack_family="netlist_pack",
                items=nl_cas_items,
                file_stem=f"{safe_file_stem}_netlist",
                include_pack_family=True,
                enable_reverse_delta=nl_use_rev,
                checkpoint_stride=rev_stride,
                workers=rev_workers,
                local_cache=vwp_local_cache,
                want_index_plan=nl_use_rev,
                index_sha256=built_netlist_pack.index_sha256,
            )
            if not nl_cas_res.get("ok"):
                print(nl_cas_res.get("error_text") or "Netlist CAS upload failed.", file=sys.stderr)
                return 1
            nl_idx_plan = nl_cas_res.get("index_plan")

            nl_idx_meta: dict[str, Any] = {
                **circuit_scope,
                "pack_id": built_netlist_pack.index.pack_id,
                "sha256": built_netlist_pack.index_sha256,
                "tool_name": args.tool_name or "design_atlas_floorplan",
                "source_label": built_netlist_pack.source_label,
                "digest_shas": nl_digest_shas,
            }
            if nl_idx_plan is not None:
                nl_idx_meta["rev_chain_len"] = int(nl_idx_plan.get("next_chain_len") or 0)
            cresp = client.post(
                f"{base}/api/area-power/circuit/netlist-pack",
                data={"metadata": dumps(nl_idx_meta)},
                files={"file": (f"{safe_file_stem}_netlist_index.fpnetl", built_netlist_pack.index_bytes, "application/octet-stream")},
            )
            if cresp.status_code not in (200, 201):
                print(cresp.text, file=sys.stderr)
                return 1
            try:
                cdata = cresp.json()
                nl_idx_rev: dict[str, Any] | None = None
                if isinstance(cdata, dict) and nl_use_rev and nl_idx_plan is not None and cdata.get("artifact_id"):
                    nl_idx_rev = commit_index_reverse_delta(
                        client,
                        f"{base}/api/area-power/circuit",
                        circuit_scope,
                        pack_family="netlist_pack",
                        new_index_artifact_id=str(cdata["artifact_id"]),
                        new_index_bytes=built_netlist_pack.index_bytes,
                        new_index_sha256=built_netlist_pack.index_sha256,
                        index_plan=nl_idx_plan,
                        include_pack_family=True,
                        workers=rev_workers,
                        local_cache=vwp_local_cache,
                    )
                if isinstance(cdata, dict):
                    cdata["upload_dedup"] = {
                        "total_parts": len(nl_refs),
                        "uploaded_parts": int(nl_cas_res.get("uploaded_parts") or 0),
                        "reused_parts": int(nl_cas_res.get("reused_parts") or 0),
                        "uploaded_bytes": int(nl_cas_res.get("uploaded_bytes") or 0),
                        "saved_bytes": int(nl_cas_res.get("saved_bytes") or 0),
                        "reverse_delta": nl_cas_res.get("reverse_delta"),
                        **({"index_reverse_delta": nl_idx_rev} if nl_idx_rev and (nl_idx_rev.get("flipped_indices") or nl_idx_rev.get("frozen_indices")) else {}),
                    }
                    print(dumps(cdata))
                else:
                    print(cresp.text)
            except Exception:
                print(cresp.text)

        if built_auto_place_input_bytes is not None:
            ap_meta = {
                **common_identity,
                "view_name": DEFAULT_INPUT_VIEW_NAME,
                "sha256": sha256(built_auto_place_input_bytes).hexdigest(),
                "title": f"{title_s or safe_file_stem} — Auto-Placement Input Pack",
            }
            ap_resp = client.post(
                f"{base}/api/area-power/floorplans/auto-place-input",
                data={"metadata": dumps(ap_meta)},
                files={"file": (f"{safe_file_stem}_auto_place.fpopt", built_auto_place_input_bytes, "application/octet-stream")},
            )
            if ap_resp.status_code not in (200, 201):
                print(ap_resp.text, file=sys.stderr)
                return 1
            print(ap_resp.text)

        for kind, view_name, mime, orig_name, img_bytes in attachments_to_upload:
            att_meta = {
                **common_identity,
                "artifact_kind": kind,
                "view_name": view_name,
                "mime_type": mime,
            }
            aresp = client.post(
                f"{base}/api/area-power/floorplans/attachments",
                data={"metadata": dumps(att_meta)},
                files={"file": (orig_name, img_bytes, mime)},
            )
            if aresp.status_code not in (200, 201):
                print(aresp.text, file=sys.stderr)
                return 1
            print(aresp.text)
    return 0
