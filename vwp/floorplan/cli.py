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
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys
import time
from typing import Any
import zlib

import httpx

from common.area_power.jsonutil import dumps, loads
from common.design_steps import (
    call_with_supported_kwargs,
    format_catalog_fp_ver,
    normalize_eco_stage,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan import (
    ARTIFACT_TYPE_INDEX,
    ARTIFACT_TYPE_PART,
    BuiltCellNamePack,
    BuiltCellPack,
    BuiltCtsPack,
    BuiltNetRouteChunk,
    BuiltNetRoutePack,
    BuiltPinPack,
    BuiltRoutingPack,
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
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_PACK_FORMAT_VERSION,
    PIN_ARTIFACT_TYPE_INDEX,
    PIN_ARTIFACT_TYPE_PART,
    PIN_PACK_FORMAT_VERSION,
    ROUTING_ARTIFACT_TYPE_INDEX,
    ROUTING_ARTIFACT_TYPE_PART,
    ROUTING_PACK_FORMAT_VERSION,
    apply_bist_map_to_scene,
    build_block_bus_instances,
    build_top_bus_links,
    decode_cell_name_index_artifact,
    decode_cts_index_artifact,
    decode_index_artifact,
    decode_net_route_index_artifact,
    decode_pin_index_artifact,
    decode_routing_index_artifact,
    extract_and_build_cts_pack,
    extract_and_build_routing_pack,
    extract_def_net_routes_and_routing_pack,
    format_via_filter_log,
    format_via_resolution_log,
    iter_top_def_nets,
    pack_cas_chunk_batch,
    pack_cell_name_frame,
    pack_cts_frame,
    pack_frame,
    pack_net_route_frame,
    pack_pin_frame,
    pack_routing_frame,
    parse_def_with_all_packs,
    parse_lef_macros,
    parse_lef_tech_routing_rules,
    reject_raw_def_or_lef,
    render_scene_svg,
    unpack_cell_name_frame,
    unpack_cts_frame,
    unpack_frame,
    unpack_net_route_frame,
    unpack_pin_frame,
    unpack_routing_frame,
)
from vwp.integration.corporate_floorplan import (
    CorporateBlockBusResolverNotConfigured,
    CorporateCellClassifierNotConfigured,
    CorporateClassifierNotConfigured,
    CorporateCtsExtractorNotConfigured,
    CorporateTopBusResolverNotConfigured,
    CorporateViaResolverNotConfigured,
    create_block_bus_resolver,
    create_cell_classifier,
    create_cts_extractor,
    create_macro_classifier,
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
    return BuiltNetRoutePack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, chunks=chunks)


def _align_net_route_pack_identity(pack: BuiltNetRoutePack, *, fp_ver: str, design_stage: str | None) -> BuiltNetRoutePack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6), codec="zlib")
    return BuiltNetRoutePack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        chunks=pack.chunks,
        via_resolution_stats=pack.via_resolution_stats,
        via_filter_stats=pack.via_filter_stats,
    )


def _load_cell_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltCellPack:
    idx_path = pack_dir / "index.fpcell"
    if not idx_path.is_file():
        raise ValueError(f"Cell pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Cell pack index SHA-256 mismatch: {idx_path}")
    index = decode_index_artifact(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.fpcell"
        if not p_path.is_file():
            raise ValueError(f"Cell pack part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        atype, _ = unpack_frame(pbytes)
        if atype != ARTIFACT_TYPE_PART:
            raise ValueError(f"Cell pack part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"Cell pack part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return BuiltCellPack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _load_cell_name_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltCellNamePack:
    idx_path = pack_dir / "index.fpname"
    if not idx_path.is_file():
        raise ValueError(f"Cell name pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Cell name pack index SHA-256 mismatch: {idx_path}")
    index = decode_cell_name_index_artifact(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.fpname"
        if not p_path.is_file():
            raise ValueError(f"Cell name pack part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        _, atype, _ = unpack_cell_name_frame(pbytes)
        if atype != CELL_NAME_ARTIFACT_TYPE_PART:
            raise ValueError(f"Cell name pack part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"Cell name pack part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return BuiltCellNamePack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _load_pin_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltPinPack:
    idx_path = pack_dir / "index.fppin"
    if not idx_path.is_file():
        raise ValueError(f"Pin pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Pin pack index SHA-256 mismatch: {idx_path}")
    index = decode_pin_index_artifact(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.fppin"
        if not p_path.is_file():
            raise ValueError(f"Pin pack part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        _, atype, _ = unpack_pin_frame(pbytes)
        if atype != PIN_ARTIFACT_TYPE_PART:
            raise ValueError(f"Pin pack part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"Pin pack part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return BuiltPinPack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _align_pin_pack_identity(pack: BuiltPinPack, *, fp_ver: str, design_stage: str | None) -> BuiltPinPack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_pin_frame(PIN_ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6))
    return BuiltPinPack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _load_cts_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltCtsPack:
    idx_path = pack_dir / "index.fpcts"
    if not idx_path.is_file():
        raise ValueError(f"CTS pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"CTS pack index SHA-256 mismatch: {idx_path}")
    index = decode_cts_index_artifact(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.fpcts"
        if not p_path.is_file():
            raise ValueError(f"CTS pack part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        _, atype, _ = unpack_cts_frame(pbytes)
        if atype != CTS_ARTIFACT_TYPE_PART:
            raise ValueError(f"CTS pack part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"CTS pack part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return BuiltCtsPack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _load_routing_pack_dir(pack_dir: Path, *, expected_index_sha: str | None = None) -> BuiltRoutingPack:
    idx_path = pack_dir / "index.fprtg"
    if not idx_path.is_file():
        raise ValueError(f"Routing pack index not found: {idx_path}")
    idx_bytes = idx_path.read_bytes()
    reject_raw_def_or_lef(idx_bytes, idx_path.name)
    idx_sha = sha256(idx_bytes).hexdigest()
    if expected_index_sha and idx_sha != expected_index_sha:
        raise ValueError(f"Routing pack index SHA-256 mismatch: {idx_path}")
    index = decode_routing_index_artifact(idx_bytes)
    parts: list[tuple[int, bytes, str]] = []
    for pref in index.parts:
        p_path = pack_dir / f"part_{pref.part_no:04d}.fprtg"
        if not p_path.is_file():
            raise ValueError(f"Routing pack part {pref.part_no} not found: {p_path}")
        pbytes = p_path.read_bytes()
        reject_raw_def_or_lef(pbytes, p_path.name)
        _, atype, _ = unpack_routing_frame(pbytes)
        if atype != ROUTING_ARTIFACT_TYPE_PART:
            raise ValueError(f"Routing pack part {pref.part_no} has invalid frame type: {p_path}")
        psha = sha256(pbytes).hexdigest()
        if len(pbytes) != pref.byte_length or psha != pref.sha256:
            raise ValueError(f"Routing pack part {pref.part_no} checksum/size mismatch: {p_path}")
        parts.append((pref.part_no, pbytes, psha))
    return BuiltRoutingPack(index=index, index_bytes=idx_bytes, index_sha256=idx_sha, parts=parts)


def _align_cell_pack_identity(pack: BuiltCellPack, *, fp_ver: str, design_stage: str | None) -> BuiltCellPack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_frame(ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6), format_version=new_index.format_version)
    return BuiltCellPack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _align_cell_name_pack_identity(pack: BuiltCellNamePack, *, fp_ver: str, design_stage: str | None) -> BuiltCellNamePack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6))
    return BuiltCellNamePack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _align_cts_pack_identity(pack: BuiltCtsPack, *, fp_ver: str, design_stage: str | None) -> BuiltCtsPack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_cts_frame(CTS_ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6))
    return BuiltCtsPack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _align_routing_pack_identity(pack: BuiltRoutingPack, *, fp_ver: str, design_stage: str | None) -> BuiltRoutingPack:
    if pack.index.fp_ver == fp_ver and (pack.index.design_stage or "") == (design_stage or ""):
        return pack
    new_index = pack.index.model_copy(update={"fp_ver": fp_ver, "design_stage": design_stage})
    idx_json = json.dumps(new_index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_frame = pack_routing_frame(ROUTING_ARTIFACT_TYPE_INDEX, zlib.compress(idx_json, level=6))
    return BuiltRoutingPack(
        index=new_index,
        index_bytes=idx_frame,
        index_sha256=sha256(idx_frame).hexdigest(),
        parts=pack.parts,
    )


def _load_bundle_dir(
    bundle_dir: Path,
    *,
    want_cell_pack: bool,
    want_cell_name_pack: bool,
    want_pin_pack: bool = True,
    want_cts_pack: bool,
    want_routing_pack: bool,
    want_net_route_pack: bool = True,
) -> tuple[
    dict[str, Any],
    bytes | None,
    dict[str, Any] | None,
    BuiltCellPack | None,
    BuiltCellNamePack | None,
    BuiltPinPack | None,
    BuiltCtsPack | None,
    BuiltRoutingPack | None,
    BuiltNetRoutePack | None,
    list[tuple[str, str, str, str, bytes]],
]:
    """Load either a `--dry-run-dir` bundle (`manifest.json`) or raw `--dry-run-*` pack/SVG artifacts from `bundle_dir`."""
    if not bundle_dir.is_dir():
        raise ValueError(f"--upload-dir directory not found: {bundle_dir}")

    identity: dict[str, Any] = {}
    svg_bytes: bytes | None = None
    scene_dict: dict[str, Any] | None = None
    cell_pack: BuiltCellPack | None = None
    cell_name_pack: BuiltCellNamePack | None = None
    pin_pack: BuiltPinPack | None = None
    cts_pack: BuiltCtsPack | None = None
    routing_pack: BuiltRoutingPack | None = None
    net_route_pack: BuiltNetRoutePack | None = None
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

        cp_meta = manifest.get("cell_pack")
        if want_cell_pack and isinstance(cp_meta, dict) and isinstance(cp_meta.get("dir"), str):
            cell_pack = _load_cell_pack_dir(
                _safe_bundle_path(bundle_dir, cp_meta["dir"]),
                expected_index_sha=cp_meta.get("index_sha256"),
            )
        cnp_meta = manifest.get("cell_name_pack")
        if want_cell_name_pack and isinstance(cnp_meta, dict) and isinstance(cnp_meta.get("dir"), str):
            cell_name_pack = _load_cell_name_pack_dir(
                _safe_bundle_path(bundle_dir, cnp_meta["dir"]),
                expected_index_sha=cnp_meta.get("index_sha256"),
            )
        pp_meta = manifest.get("pin_pack")
        if want_pin_pack and isinstance(pp_meta, dict) and isinstance(pp_meta.get("dir"), str):
            pin_pack = _load_pin_pack_dir(
                _safe_bundle_path(bundle_dir, pp_meta["dir"]),
                expected_index_sha=pp_meta.get("index_sha256"),
            )
        cts_meta = manifest.get("cts_pack")
        if want_cts_pack and isinstance(cts_meta, dict) and isinstance(cts_meta.get("dir"), str):
            cts_pack = _load_cts_pack_dir(
                _safe_bundle_path(bundle_dir, cts_meta["dir"]),
                expected_index_sha=cts_meta.get("index_sha256"),
            )
        rtg_meta = manifest.get("routing_pack")
        if want_routing_pack and isinstance(rtg_meta, dict) and isinstance(rtg_meta.get("dir"), str):
            routing_pack = _load_routing_pack_dir(
                _safe_bundle_path(bundle_dir, rtg_meta["dir"]),
                expected_index_sha=rtg_meta.get("index_sha256"),
            )
        nr_meta = manifest.get("net_route_pack")
        if want_net_route_pack and isinstance(nr_meta, dict) and isinstance(nr_meta.get("dir"), str):
            net_route_pack = _load_net_route_pack_dir(
                _safe_bundle_path(bundle_dir, nr_meta["dir"]),
                expected_index_sha=nr_meta.get("index_sha256"),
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
        return identity, svg_bytes, scene_dict, cell_pack, cell_name_pack, pin_pack, cts_pack, routing_pack, net_route_pack, attachments

    # No manifest.json: auto-detect raw `--dry-run-*` artifacts directly in `bundle_dir` or standard subdirs
    svg_p = bundle_dir / "overview.svg"
    scene_p = bundle_dir / "scene.json"
    if svg_p.is_file() and scene_p.is_file():
        svg_bytes = svg_p.read_bytes()
        reject_raw_def_or_lef(svg_bytes, svg_p.name)
        scene_raw = scene_p.read_bytes()
        reject_raw_def_or_lef(scene_raw, scene_p.name)
        scene_dict = FloorplanScene.model_validate(loads(scene_raw.decode("utf-8"))).model_dump(mode="python")

    if want_cell_pack:
        if (bundle_dir / "index.fpcell").is_file():
            cell_pack = _load_cell_pack_dir(bundle_dir)
        elif (bundle_dir / "cell_pack" / "index.fpcell").is_file():
            cell_pack = _load_cell_pack_dir(bundle_dir / "cell_pack")
    if want_cell_name_pack:
        if (bundle_dir / "index.fpname").is_file():
            cell_name_pack = _load_cell_name_pack_dir(bundle_dir)
        elif (bundle_dir / "cell_name_pack" / "index.fpname").is_file():
            cell_name_pack = _load_cell_name_pack_dir(bundle_dir / "cell_name_pack")
    if want_pin_pack:
        if (bundle_dir / "index.fppin").is_file():
            pin_pack = _load_pin_pack_dir(bundle_dir)
        elif (bundle_dir / "pin_pack" / "index.fppin").is_file():
            pin_pack = _load_pin_pack_dir(bundle_dir / "pin_pack")
    if want_cts_pack:
        if (bundle_dir / "index.fpcts").is_file():
            cts_pack = _load_cts_pack_dir(bundle_dir)
        elif (bundle_dir / "cts_pack" / "index.fpcts").is_file():
            cts_pack = _load_cts_pack_dir(bundle_dir / "cts_pack")
    if want_routing_pack:
        if (bundle_dir / "index.fprtg").is_file():
            routing_pack = _load_routing_pack_dir(bundle_dir)
        elif (bundle_dir / "routing_pack" / "index.fprtg").is_file():
            routing_pack = _load_routing_pack_dir(bundle_dir / "routing_pack")
    if want_net_route_pack:
        if (bundle_dir / "index.fpnet").is_file():
            net_route_pack = _load_net_route_pack_dir(bundle_dir)
        elif (bundle_dir / "net_route_pack" / "index.fpnet").is_file():
            net_route_pack = _load_net_route_pack_dir(bundle_dir / "net_route_pack")

    return identity, svg_bytes, scene_dict, cell_pack, cell_name_pack, pin_pack, cts_pack, routing_pack, net_route_pack, attachments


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
    p.add_argument("--upload-cts-pack", dest="upload_cts_pack", type=Path,
                   help="Upload pre-built CTS pack directory (index.fpcts + part_*.fpcts) without DEF/LEF parsing")
    p.add_argument("--upload-routing-pack", dest="upload_routing_pack", type=Path,
                   help="Upload pre-built routing pack directory (index.fprtg + part_*.fprtg) without DEF/LEF parsing")
    p.add_argument("--upload-net-route-pack", dest="upload_net_route_pack", type=Path,
                   help="Upload pre-built DAFPNET1 net-route pack directory (index.fpnet + chunks/*.fpnet) via CAS chunk dedup")
    p.add_argument("--dry-run-svg", dest="dry_run_svg", type=Path, help="Write extracted SVG locally and exit without HTTP upload")
    p.add_argument("--cell-pack", dest="cell_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload std-cell placement pack (default: enabled)")
    p.add_argument("--cell-name-pack", dest="cell_name_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload std-cell name/coord/FF-LAT-STD lookup pack (default: enabled)")
    p.add_argument("--pin-pack", dest="pin_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload anonymized DAFPPIN1 physical pin geometry + orient pack (default: enabled when LEF pins exist)")
    p.add_argument("--cell-hier-depth", dest="cell_hier_depth", type=int, default=2,
                   help=f"Std-cell hierarchy node depth for cell pack (1..{MAX_HIER_DEPTH}, default: 2)")
    p.add_argument("--dry-run-cell-pack", dest="dry_run_cell_pack", type=Path,
                   help="Write extracted cell pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--dry-run-cell-name-pack", dest="dry_run_cell_name_pack", type=Path,
                   help="Write extracted cell name pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--dry-run-pin-pack", dest="dry_run_pin_pack", type=Path,
                   help="Write extracted DAFPPIN1 pin pack index/parts locally into DIR and exit without HTTP upload")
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
                   help="Extract and upload anonymized 512x512 routing density pack (default: enabled when routed nets or --routing-dump exist)")
    p.add_argument("--routing-grid", dest="routing_grid", type=int, default=DEFAULT_ROUTING_GRID_SIZE,
                   help=f"Routing density raster resolution ({MIN_ROUTING_GRID_SIZE}..{MAX_ROUTING_GRID_SIZE}, default: {DEFAULT_ROUTING_GRID_SIZE})")
    p.add_argument("--routing-dump", dest="routing_dump", type=Path,
                   help="Optional local EDA congestion dump (JSON/TSV/.gz from ICC2/FC or Innovus)")
    p.add_argument("--dry-run-routing-pack", dest="dry_run_routing_pack", type=Path,
                   help="Write extracted routing density pack index/parts locally into DIR and exit without HTTP upload")
    p.add_argument("--net-route-pack", dest="net_route_pack", action=argparse.BooleanOptionalAction, default=True,
                   help="Extract and upload CDC-chunked DAFPNET1 data-route pack with cross-version CAS dedup (default: enabled)")
    p.add_argument("--net-route-include-clock", dest="net_route_include_clock", action="store_true", default=False,
                   help="Include USE CLOCK nets in DAFPNET1 (default: excluded since DAFPCTS1 stores clock routes)")
    p.add_argument("--net-route-codec", dest="net_route_codec", choices=("zlib", "lzma"), default="zlib",
                   help="DAFPNET1 chunk compression codec (default: zlib for ~15x faster OA decompression)")
    p.add_argument("--use-corporate-via-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_via_layer_resolver()")
    p.add_argument("--use-corporate-top-bus-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_top_bus_resolver() (TOP scope bus links)")
    p.add_argument("--use-corporate-block-bus-resolver", action="store_true",
                   help="Require vwp.integration.corporate_floorplan.create_block_bus_resolver() (sub-block bus instances)")
    p.add_argument("--dry-run-net-route-pack", dest="dry_run_net_route_pack", type=Path,
                   help="Write extracted DAFPNET1 net-route pack index/chunks locally into DIR and exit without HTTP upload")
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
        or args.upload_cts_pack
        or args.upload_routing_pack
        or args.upload_net_route_pack
    )
    is_dry_run = bool(
        args.dry_run_dir
        or args.dry_run_svg
        or args.dry_run_cell_pack
        or args.dry_run_cell_name_pack
        or args.dry_run_pin_pack
        or args.dry_run_cts_pack
        or args.dry_run_routing_pack
        or args.dry_run_net_route_pack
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
    if args.routing_grid < MIN_ROUTING_GRID_SIZE or args.routing_grid > MAX_ROUTING_GRID_SIZE:
        print(f"--routing-grid must be between {MIN_ROUTING_GRID_SIZE} and {MAX_ROUTING_GRID_SIZE}.", file=sys.stderr)
        return 2

    if (
        args.dry_run_svg
        or args.dry_run_cell_pack
        or args.dry_run_cell_name_pack
        or args.dry_run_pin_pack
        or args.dry_run_cts_pack
        or args.dry_run_routing_pack
        or args.dry_run_net_route_pack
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
    built_cts_pack: BuiltCtsPack | None = None
    built_routing_pack: BuiltRoutingPack | None = None
    built_net_route_pack: BuiltNetRoutePack | None = None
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
                    built_cts_pack,
                    built_routing_pack,
                    built_net_route_pack,
                    bundle_atts,
                ) = _load_bundle_dir(
                    args.upload_dir,
                    want_cell_pack=bool(args.cell_pack and not args.upload_cell_pack),
                    want_cell_name_pack=bool(args.cell_name_pack and not args.upload_cell_name_pack),
                    want_pin_pack=bool(args.pin_pack and not args.upload_pin_pack),
                    want_cts_pack=bool(args.cts_pack and not args.upload_cts_pack),
                    want_routing_pack=bool(args.routing_pack and not args.upload_routing_pack),
                    want_net_route_pack=bool(args.net_route_pack and not args.upload_net_route_pack),
                )
                attachments_to_upload.extend(bundle_atts)
            if args.upload_cell_pack:
                built_cell_pack = _load_cell_pack_dir(args.upload_cell_pack)
            if args.upload_cell_name_pack:
                built_cell_name_pack = _load_cell_name_pack_dir(args.upload_cell_name_pack)
            if args.upload_pin_pack:
                built_pin_pack = _load_pin_pack_dir(args.upload_pin_pack)
            if args.upload_cts_pack:
                built_cts_pack = _load_cts_pack_dir(args.upload_cts_pack)
            if args.upload_routing_pack:
                built_routing_pack = _load_routing_pack_dir(args.upload_routing_pack)
            if args.upload_net_route_pack:
                built_net_route_pack = _load_net_route_pack_dir(args.upload_net_route_pack)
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
            and built_cts_pack is None
            and built_routing_pack is None
            and built_net_route_pack is None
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
            built_cell_pack = _align_cell_pack_identity(built_cell_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_cell_name_pack is not None:
            built_cell_name_pack = _align_cell_name_pack_identity(built_cell_name_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_pin_pack is not None:
            built_pin_pack = _align_pin_pack_identity(built_pin_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_cts_pack is not None:
            built_cts_pack = _align_cts_pack_identity(built_cts_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_routing_pack is not None:
            built_routing_pack = _align_routing_pack_identity(built_routing_pack, fp_ver=version_label_tag, design_stage=stage_key)
        if built_net_route_pack is not None:
            built_net_route_pack = _align_net_route_pack_identity(built_net_route_pack, fp_ver=version_label_tag, design_stage=stage_key)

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
        t_extract0 = time.perf_counter()
        t_parse0 = t_extract0
        section_indices: list[Any] = []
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
            cell_hier_depth=args.cell_hier_depth,
            auto_detect_bist=args.auto_bist,
            section_index_out=section_indices,
        )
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
        top_bus_resolver = create_top_bus_resolver() if scope_kind_s == "top" else None
        if args.use_corporate_top_bus_resolver and top_bus_resolver is None:
            raise CorporateTopBusResolverNotConfigured(
                "Corporate TOP bus resolver is not configured yet (or scope is not top). "
                "Implement vwp/integration/corporate_floorplan.py:create_top_bus_resolver()."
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
            print(f"[top-bus] corporate resolver: {len(top_bus_links)} bus links", file=sys.stderr)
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
            if tech_rules and (tech_rules.layer_widths_um or tech_rules.ndr_layer_widths_um):
                print(
                    f"[net-route] Tech LEF widths loaded: {len(tech_rules.layer_widths_um)} metal layers, "
                    f"{len(tech_rules.ndr_layer_widths_um)} NDR rules",
                    file=sys.stderr,
                )
            built_net_route_pack, dual_routing_pack = extract_def_net_routes_and_routing_pack(
                args.def_path,
                prelim,
                fp_ver=version_label_tag,
                design_stage=stage_key,
                include_clock_nets=bool(args.net_route_include_clock),
                build_routing_pack=bool(want_routing_pack and not args.routing_dump),
                grid_size=args.routing_grid,
                codec=args.net_route_codec,
                compress_workers=args.workers,
                default_widths_by_layer_um=(tech_rules.layer_widths_um or None) if tech_rules else None,
                extra_ndr_widths_by_rule_um=(tech_rules.ndr_layer_widths_um or None) if tech_rules else None,
                via_resolver=via_resolver,
                def_section_index=def_section_index,
                clock_stmts_out=captured_clock_stmts,
                timing_out=net_route_timings,
            )
            t_route_sec = round(time.perf_counter() - t_rt0, 3)
            if built_net_route_pack is not None:
                if built_net_route_pack.via_resolution_stats and built_net_route_pack.via_resolution_stats.get("total", 0) > 0:
                    print(format_via_resolution_log(built_net_route_pack.via_resolution_stats), file=sys.stderr)
                if built_net_route_pack.via_filter_stats and built_net_route_pack.via_filter_stats.get("total", 0) > 0:
                    print(format_via_filter_log(built_net_route_pack.via_filter_stats), file=sys.stderr)
            if dual_routing_pack is not None:
                built_routing_pack = dual_routing_pack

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
                grid_size=args.routing_grid,
                workers=args.workers,
            )
            t_route_sec = round(t_route_sec + (time.perf_counter() - t_rtg_only0), 3)

        t_total_extract_sec = round(time.perf_counter() - t_extract0, 3)
        accel_label = "rust" if get_rust_accel() is not None else "python"
        bench_metrics.update(
            {
                "net_route_and_routing_sec": t_route_sec,
                **({"net_route_breakdown": net_route_timings} if net_route_timings else {}),
                "cts_pack_sec": t_cts_sec,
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
                "cts_pack": None,
                "routing_pack": None,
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
            if built_cell_pack is not None:
                cp_dir = bundle_dir / "cell_pack"
                _write_pack_dir(cp_dir, "fpcell", built_cell_pack.index_bytes, built_cell_pack.parts)
                manifest["cell_pack"] = {
                    "dir": "cell_pack",
                    "pack_id": built_cell_pack.index.pack_id,
                    "part_count": len(built_cell_pack.parts),
                    "index": "index.fpcell",
                    "index_sha256": built_cell_pack.index_sha256,
                }
                dry_summary["cell_pack"] = _cell_pack_summary(cp_dir, built_cell_pack)
            if built_cell_name_pack is not None:
                cnp_dir = bundle_dir / "cell_name_pack"
                _write_pack_dir(cnp_dir, "fpname", built_cell_name_pack.index_bytes, built_cell_name_pack.parts)
                manifest["cell_name_pack"] = {
                    "dir": "cell_name_pack",
                    "pack_id": built_cell_name_pack.index.pack_id,
                    "part_count": len(built_cell_name_pack.parts),
                    "index": "index.fpname",
                    "index_sha256": built_cell_name_pack.index_sha256,
                }
                dry_summary["cell_name_pack"] = _cell_name_pack_summary(cnp_dir, built_cell_name_pack)
            if built_pin_pack is not None:
                pp_dir = bundle_dir / "pin_pack"
                _write_pack_dir(pp_dir, "fppin", built_pin_pack.index_bytes, built_pin_pack.parts)
                manifest["pin_pack"] = {
                    "dir": "pin_pack",
                    "pack_id": built_pin_pack.index.pack_id,
                    "part_count": len(built_pin_pack.parts),
                    "index": "index.fppin",
                    "index_sha256": built_pin_pack.index_sha256,
                }
                dry_summary["pin_pack"] = _pin_pack_summary(pp_dir, built_pin_pack)
            if built_cts_pack is not None:
                cts_dir = bundle_dir / "cts_pack"
                _write_pack_dir(cts_dir, "fpcts", built_cts_pack.index_bytes, built_cts_pack.parts)
                manifest["cts_pack"] = {
                    "dir": "cts_pack",
                    "pack_id": built_cts_pack.index.pack_id,
                    "part_count": len(built_cts_pack.parts),
                    "index": "index.fpcts",
                    "index_sha256": built_cts_pack.index_sha256,
                }
                dry_summary["cts_pack"] = _cts_pack_summary(cts_dir, built_cts_pack)
            if built_routing_pack is not None:
                rtg_dir = bundle_dir / "routing_pack"
                _write_pack_dir(rtg_dir, "fprtg", built_routing_pack.index_bytes, built_routing_pack.parts)
                manifest["routing_pack"] = {
                    "dir": "routing_pack",
                    "pack_id": built_routing_pack.index.pack_id,
                    "part_count": len(built_routing_pack.parts),
                    "index": "index.fprtg",
                    "index_sha256": built_routing_pack.index_sha256,
                }
                dry_summary["routing_pack"] = _routing_pack_summary(rtg_dir, built_routing_pack)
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
        if args.dry_run_cell_pack:
            args.dry_run_cell_pack.mkdir(parents=True, exist_ok=True)
            if built_cell_pack is not None:
                _write_pack_dir(args.dry_run_cell_pack, "fpcell", built_cell_pack.index_bytes, built_cell_pack.parts)
                dry_summary["cell_pack"] = _cell_pack_summary(args.dry_run_cell_pack, built_cell_pack)
            else:
                dry_summary["cell_pack"] = None
        if args.dry_run_cell_name_pack:
            args.dry_run_cell_name_pack.mkdir(parents=True, exist_ok=True)
            if built_cell_name_pack is not None:
                _write_pack_dir(args.dry_run_cell_name_pack, "fpname", built_cell_name_pack.index_bytes, built_cell_name_pack.parts)
                dry_summary["cell_name_pack"] = _cell_name_pack_summary(args.dry_run_cell_name_pack, built_cell_name_pack)
            else:
                dry_summary["cell_name_pack"] = None
        if args.dry_run_pin_pack:
            args.dry_run_pin_pack.mkdir(parents=True, exist_ok=True)
            if built_pin_pack is not None:
                _write_pack_dir(args.dry_run_pin_pack, "fppin", built_pin_pack.index_bytes, built_pin_pack.parts)
                dry_summary["pin_pack"] = _pin_pack_summary(args.dry_run_pin_pack, built_pin_pack)
            else:
                dry_summary["pin_pack"] = None
        if args.dry_run_cts_pack:
            args.dry_run_cts_pack.mkdir(parents=True, exist_ok=True)
            if built_cts_pack is not None:
                _write_pack_dir(args.dry_run_cts_pack, "fpcts", built_cts_pack.index_bytes, built_cts_pack.parts)
                dry_summary["cts_pack"] = _cts_pack_summary(args.dry_run_cts_pack, built_cts_pack)
            else:
                dry_summary["cts_pack"] = None
        if args.dry_run_routing_pack:
            args.dry_run_routing_pack.mkdir(parents=True, exist_ok=True)
            if built_routing_pack is not None:
                _write_pack_dir(args.dry_run_routing_pack, "fprtg", built_routing_pack.index_bytes, built_routing_pack.parts)
                dry_summary["routing_pack"] = _routing_pack_summary(args.dry_run_routing_pack, built_routing_pack)
            else:
                dry_summary["routing_pack"] = None
        if args.dry_run_net_route_pack:
            args.dry_run_net_route_pack.mkdir(parents=True, exist_ok=True)
            if built_net_route_pack is not None:
                _write_net_route_pack_dir(args.dry_run_net_route_pack, built_net_route_pack)
                dry_summary["net_route_pack"] = _net_route_pack_summary(args.dry_run_net_route_pack, built_net_route_pack)
            else:
                dry_summary["net_route_pack"] = None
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
            resp = client.post(
                f"{base}/api/area-power/floorplans",
                data={"metadata": dumps(meta)},
                files={"file": (f"{safe_file_stem}.svg", svg_bytes, "image/svg+xml")},
            )
            if resp.status_code not in (200, 201):
                print(resp.text, file=sys.stderr)
                return 1
            print(resp.text)

        if built_cell_pack is not None:
            part_count = len(built_cell_pack.parts)
            pack_id = built_cell_pack.index.pack_id
            common_cp = {
                **common_identity,
                "pack_id": pack_id,
                "part_count": part_count,
                "format_version": built_cell_pack.index.format_version,
            }
            for part_no, part_bytes, part_sha in built_cell_pack.parts:
                p_meta = {
                    **common_cp,
                    "artifact_type": "part",
                    "part_no": part_no,
                    "sha256": part_sha,
                }
                presp = client.post(
                    f"{base}/api/area-power/floorplans/cell-pack",
                    data={"metadata": dumps(p_meta)},
                    files={"file": (f"{safe_file_stem}_part_{part_no:04d}.fpcell", part_bytes, "application/octet-stream")},
                )
                if presp.status_code not in (200, 201):
                    print(presp.text, file=sys.stderr)
                    return 1
            idx_meta = {
                **common_cp,
                "artifact_type": "index",
                "part_no": None,
                "sha256": built_cell_pack.index_sha256,
            }
            iresp = client.post(
                f"{base}/api/area-power/floorplans/cell-pack",
                data={"metadata": dumps(idx_meta)},
                files={"file": (f"{safe_file_stem}_index.fpcell", built_cell_pack.index_bytes, "application/octet-stream")},
            )
            if iresp.status_code not in (200, 201):
                print(iresp.text, file=sys.stderr)
                return 1
            print(iresp.text)

        if built_cell_name_pack is not None:
            cnp_part_count = len(built_cell_name_pack.parts)
            cnp_pack_id = built_cell_name_pack.index.pack_id
            common_cnp = {
                **common_identity,
                "pack_id": cnp_pack_id,
                "part_count": cnp_part_count,
                "format_version": CELL_NAME_PACK_FORMAT_VERSION,
            }
            for part_no, part_bytes, part_sha in built_cell_name_pack.parts:
                p_meta = {
                    **common_cnp,
                    "artifact_type": "part",
                    "part_no": part_no,
                    "sha256": part_sha,
                }
                presp = client.post(
                    f"{base}/api/area-power/floorplans/cell-name-pack",
                    data={"metadata": dumps(p_meta)},
                    files={"file": (f"{safe_file_stem}_names_part_{part_no:04d}.fpname", part_bytes, "application/octet-stream")},
                )
                if presp.status_code not in (200, 201):
                    print(presp.text, file=sys.stderr)
                    return 1
            idx_meta = {
                **common_cnp,
                "artifact_type": "index",
                "part_no": None,
                "sha256": built_cell_name_pack.index_sha256,
            }
            iresp = client.post(
                f"{base}/api/area-power/floorplans/cell-name-pack",
                data={"metadata": dumps(idx_meta)},
                files={"file": (f"{safe_file_stem}_names_index.fpname", built_cell_name_pack.index_bytes, "application/octet-stream")},
            )
            if iresp.status_code not in (200, 201):
                print(iresp.text, file=sys.stderr)
                return 1
            print(iresp.text)

        if built_pin_pack is not None:
            pp_part_count = len(built_pin_pack.parts)
            pp_pack_id = built_pin_pack.index.pack_id
            common_pp = {
                **common_identity,
                "pack_id": pp_pack_id,
                "part_count": pp_part_count,
                "format_version": PIN_PACK_FORMAT_VERSION,
            }
            for part_no, part_bytes, part_sha in built_pin_pack.parts:
                p_meta = {
                    **common_pp,
                    "artifact_type": "part",
                    "part_no": part_no,
                    "sha256": part_sha,
                }
                presp = client.post(
                    f"{base}/api/area-power/floorplans/pin-pack",
                    data={"metadata": dumps(p_meta)},
                    files={"file": (f"{safe_file_stem}_pins_part_{part_no:04d}.fppin", part_bytes, "application/octet-stream")},
                )
                if presp.status_code not in (200, 201):
                    print(presp.text, file=sys.stderr)
                    return 1
            idx_meta = {
                **common_pp,
                "artifact_type": "index",
                "part_no": None,
                "sha256": built_pin_pack.index_sha256,
            }
            iresp = client.post(
                f"{base}/api/area-power/floorplans/pin-pack",
                data={"metadata": dumps(idx_meta)},
                files={"file": (f"{safe_file_stem}_pins_index.fppin", built_pin_pack.index_bytes, "application/octet-stream")},
            )
            if iresp.status_code not in (200, 201):
                print(iresp.text, file=sys.stderr)
                return 1
            print(iresp.text)

        if built_cts_pack is not None:
            cts_part_count = len(built_cts_pack.parts)
            cts_pack_id = built_cts_pack.index.pack_id
            common_cts = {
                **common_identity,
                "pack_id": cts_pack_id,
                "part_count": cts_part_count,
                "format_version": CTS_PACK_FORMAT_VERSION,
            }
            for part_no, part_bytes, part_sha in built_cts_pack.parts:
                p_meta = {
                    **common_cts,
                    "artifact_type": "part",
                    "part_no": part_no,
                    "sha256": part_sha,
                }
                presp = client.post(
                    f"{base}/api/area-power/floorplans/cts-pack",
                    data={"metadata": dumps(p_meta)},
                    files={"file": (f"{safe_file_stem}_cts_part_{part_no:04d}.fpcts", part_bytes, "application/octet-stream")},
                )
                if presp.status_code not in (200, 201):
                    print(presp.text, file=sys.stderr)
                    return 1
            idx_meta = {
                **common_cts,
                "artifact_type": "index",
                "part_no": None,
                "sha256": built_cts_pack.index_sha256,
            }
            iresp = client.post(
                f"{base}/api/area-power/floorplans/cts-pack",
                data={"metadata": dumps(idx_meta)},
                files={"file": (f"{safe_file_stem}_cts_index.fpcts", built_cts_pack.index_bytes, "application/octet-stream")},
            )
            if iresp.status_code not in (200, 201):
                print(iresp.text, file=sys.stderr)
                return 1
            print(iresp.text)

        if built_routing_pack is not None:
            rtg_part_count = len(built_routing_pack.parts)
            rtg_pack_id = built_routing_pack.index.pack_id
            common_rtg = {
                **common_identity,
                "pack_id": rtg_pack_id,
                "part_count": rtg_part_count,
                "format_version": ROUTING_PACK_FORMAT_VERSION,
            }
            for part_no, part_bytes, part_sha in built_routing_pack.parts:
                p_meta = {
                    **common_rtg,
                    "artifact_type": "part",
                    "part_no": part_no,
                    "sha256": part_sha,
                }
                presp = client.post(
                    f"{base}/api/area-power/floorplans/routing-pack",
                    data={"metadata": dumps(p_meta)},
                    files={"file": (f"{safe_file_stem}_routing_part_{part_no:04d}.fprtg", part_bytes, "application/octet-stream")},
                )
                if presp.status_code not in (200, 201):
                    print(presp.text, file=sys.stderr)
                    return 1
            idx_meta = {
                **common_rtg,
                "artifact_type": "index",
                "part_no": None,
                "sha256": built_routing_pack.index_sha256,
            }
            iresp = client.post(
                f"{base}/api/area-power/floorplans/routing-pack",
                data={"metadata": dumps(idx_meta)},
                files={"file": (f"{safe_file_stem}_routing_index.fprtg", built_routing_pack.index_bytes, "application/octet-stream")},
            )
            if iresp.status_code not in (200, 201):
                print(iresp.text, file=sys.stderr)
                return 1
            print(iresp.text)

        if built_net_route_pack is not None:
            nr_chunks = built_net_route_pack.chunks
            chunk_by_sha = {c.sha256: c for c in nr_chunks}
            all_shas = [c.sha256 for c in nr_chunks]
            # Step 1: Check which CAS chunks already exist on server (skips unchanged chunks over network!)
            missing_shas = all_shas
            if all_shas:
                mresp = client.post(
                    f"{base}/api/area-power/floorplans/chunks/missing",
                    json={
                        **common_identity,
                        "pack_family": "net_route",
                        "sha256s": all_shas,
                    },
                )
                if mresp.status_code not in (200, 201):
                    print(mresp.text, file=sys.stderr)
                    return 1
                mdata = mresp.json()
                missing_shas = list(mdata.get("missing_sha256s") or [])

            # Step 2: Upload ONLY missing chunks in <= 10 MiB DAFPBAT1 batches
            batch_limit = min(10 * 1024 * 1024, MAX_NET_ROUTE_BATCH_BYTES)
            cur_batch: list[tuple[str, bytes]] = []
            cur_batch_bytes = 16
            uploaded_chunk_cnt = 0
            uploaded_chunk_bytes = 0

            def _flush_cas_batch() -> int:
                nonlocal cur_batch, cur_batch_bytes, uploaded_chunk_cnt, uploaded_chunk_bytes
                if not cur_batch:
                    return 0
                bpayload = pack_cas_chunk_batch(cur_batch)
                bmeta = {**common_identity, "pack_family": "net_route"}
                bresp = client.post(
                    f"{base}/api/area-power/floorplans/chunks/batch",
                    data={"metadata": dumps(bmeta)},
                    files={"file": (f"{safe_file_stem}_net_chunks.fpbat", bpayload, "application/octet-stream")},
                )
                if bresp.status_code not in (200, 201):
                    print(bresp.text, file=sys.stderr)
                    return 1
                uploaded_chunk_cnt += len(cur_batch)
                uploaded_chunk_bytes += sum(len(b) for _, b in cur_batch)
                cur_batch = []
                cur_batch_bytes = 16
                return 0

            for sh in missing_shas:
                ck = chunk_by_sha.get(sh)
                if ck is None:
                    continue
                entry_len = 36 + len(ck.framed_bytes)
                if cur_batch and cur_batch_bytes + entry_len > batch_limit:
                    rc = _flush_cas_batch()
                    if rc != 0:
                        return rc
                cur_batch.append((ck.sha256, ck.framed_bytes))
                cur_batch_bytes += entry_len
            rc = _flush_cas_batch()
            if rc != 0:
                return rc

            # Step 3: Commit DAFPNET1 index manifest atomically
            nr_idx_meta = {
                **common_identity,
                "pack_id": built_net_route_pack.index.pack_id,
                "chunk_count": len(nr_chunks),
                "sha256": built_net_route_pack.index_sha256,
                "format_version": NET_ROUTE_PACK_FORMAT_VERSION,
            }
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
                if isinstance(ndata, dict):
                    reused_cnt = max(0, len(nr_chunks) - uploaded_chunk_cnt)
                    total_chunk_bytes = sum(len(c.framed_bytes) for c in nr_chunks)
                    ndata["upload_dedup"] = {
                        "total_chunks": len(nr_chunks),
                        "uploaded_chunks": uploaded_chunk_cnt,
                        "reused_chunks": reused_cnt,
                        "uploaded_bytes": uploaded_chunk_bytes,
                        "saved_bytes": max(0, total_chunk_bytes - uploaded_chunk_bytes),
                    }
                    print(dumps(ndata))
                else:
                    print(nresp.text)
            except Exception:
                print(nresp.text)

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
