"""Local dry-run / split-LSF bundle serialization, manifest validation, and identity alignment for `vwp.floorplan`.

Strictly free of `psycopg` / database driver imports.
"""
from __future__ import annotations

import argparse
import csv
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
from typing import Any, Callable, TypeVar

from common.area_power.jsonutil import dumps, loads
from common.circuit import (
    NETLIST_ARTIFACT_TYPE_INDEX,
    NETLIST_ARTIFACT_TYPE_PART,
    NetlistPackIndex,
    decode_netlist_index,
    pack_netlist_frame,
    unpack_netlist_frame,
)
from common.floorplan import (
    BuiltCellNamePack,
    BuiltCellPack,
    BuiltCtsPack,
    BuiltNetRouteChunk,
    BuiltNetRoutePack,
    BuiltPinPack,
    BuiltPmkPack,
    BuiltRoutingPack,
    BuiltScanPack,
    FloorplanScene,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_ARTIFACT_TYPE_DIGEST,
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE,
    decode_net_route_index_artifact,
    pack_net_route_frame,
    reject_raw_def_or_lef,
    unpack_net_route_frame,
)
from common.floorplan._pack_common import compress_zlib_deterministic
from common.floorplan.pack_registry import (
    STANDARD_FLOORPLAN_PACKS,
    StandardFloorplanPackEntry,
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


@dataclass(frozen=True, slots=True)
class _PackIoSpec:
    key: str
    ext: str
    load_dir: Callable[..., Any]
    align_identity: Callable[..., Any]


def _pack_io_spec_from_registry(entry: StandardFloorplanPackEntry) -> _PackIoSpec:
    def _loader(pack_dir: Path, *, expected_index_sha: str | None = None) -> Any:
        return _load_standard_pack_dir(
            pack_dir,
            ext=entry.ext,
            label=entry.label,
            decode_index=entry.decode_index,
            unpack_part_type=lambda b, u=entry.unpack_frame: u(b)[1],
            part_type=entry.part_frame_type,
            pack_cls=entry.pack_cls,
            expected_index_sha=expected_index_sha,
        )

    def _aligner(pack: Any, *, fp_ver: str, design_stage: str | None) -> Any:
        return _align_standard_pack_identity(
            pack,
            fp_ver=fp_ver,
            design_stage=design_stage,
            pack_index_frame=entry.pack_index_frame,
            pack_cls=entry.pack_cls,
        )

    return _PackIoSpec(key=entry.key, ext=entry.ext, load_dir=_loader, align_identity=_aligner)


_PACK_IO_SPECS: tuple[_PackIoSpec, ...] = (
    *(_pack_io_spec_from_registry(entry) for entry in STANDARD_FLOORPLAN_PACKS),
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
                attachments.append(
                    (
                        str(att["artifact_kind"]),
                        str(att["view_name"]),
                        str(att.get("mime_type") or "image/png"),
                        str(att.get("original_filename") or att_p.name),
                        att_bytes,
                    )
                )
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


def write_dry_run_outputs(
    args: argparse.Namespace,
    *,
    project_s: str,
    block_s: str,
    version_s: str | None,
    net_ver_s: str | None,
    revision_s: str | None,
    layout_s: str | None,
    eco_num_s: str | None,
    source_ns_s: str | None,
    tool_s: str | None,
    scope_kind_s: str,
    title_s: str,
    version_label_tag: str,
    stage_key: str | None,
    safe_file_stem: str,
    prelim_stats: dict[str, Any],
    bench_metrics: dict[str, Any],
    svg_bytes: bytes | None,
    scene_dict: dict[str, Any] | None,
    standard_packs: dict[str, Any],
    built_net_route_pack: BuiltNetRoutePack | None,
    built_netlist_pack: _BuiltUnifiedNetlistPack | None,
    built_auto_place_input_bytes: bytes | None,
    attachments_to_upload: list[tuple[str, str, str, str, bytes]],
    clean_opt_str: Callable[[Any], str | None],
) -> dict[str, Any]:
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
                "previous_version": clean_opt_str(args.previous_version),
                "previous_net_ver": clean_opt_str(args.previous_net_ver),
                "previous_revision": clean_opt_str(args.previous_revision),
                "previous_layout": args.previous_layout,
                "previous_eco_num": clean_opt_str(args.previous_eco_num),
                "previous_source_namespace": clean_opt_str(args.previous_source_namespace),
            },
            "fp_ver": version_label_tag,
            "stage": stage_key,
            "safe_file_stem": safe_file_stem,
            "master": None,
            **{entry.key: None for entry in STANDARD_FLOORPLAN_PACKS},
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
        for entry in STANDARD_FLOORPLAN_PACKS:
            pack_obj = standard_packs.get(entry.key)
            if pack_obj is not None:
                p_dir = bundle_dir / entry.key
                _write_pack_dir(p_dir, entry.ext, pack_obj.index_bytes, pack_obj.parts)
                manifest[entry.key] = {
                    "dir": entry.key,
                    "pack_id": pack_obj.index.pack_id,
                    "part_count": len(pack_obj.parts),
                    "index": f"index.{entry.ext}",
                    "index_sha256": pack_obj.index_sha256,
                }
                dry_summary[entry.key] = entry.build_dry_run_summary(p_dir, pack_obj)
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
                manifest["attachments"].append(
                    {
                        "artifact_kind": kind,
                        "view_name": view_name,
                        "mime_type": mime,
                        "original_filename": orig_name,
                        "file": rel_file,
                        "sha256": sha256(img_bytes).hexdigest(),
                    }
                )
            dry_summary["attachment_count"] = len(attachments_to_upload)
        manifest_file = bundle_dir / BUNDLE_MANIFEST_FILENAME
        manifest_file.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        dry_summary["bundle_dir"] = str(bundle_dir)
        dry_summary["manifest_path"] = str(manifest_file)

    if args.dry_run_svg and svg_bytes is not None:
        args.dry_run_svg.parent.mkdir(parents=True, exist_ok=True)
        args.dry_run_svg.write_bytes(svg_bytes)
        dry_summary["svg_path"] = str(args.dry_run_svg)

    for entry in STANDARD_FLOORPLAN_PACKS:
        target_dir = getattr(args, f"dry_run_{entry.key}", None)
        if target_dir:
            target_dir.mkdir(parents=True, exist_ok=True)
            pack_obj = standard_packs.get(entry.key)
            if pack_obj is not None:
                _write_pack_dir(target_dir, entry.ext, pack_obj.index_bytes, pack_obj.parts)
                dry_summary[entry.key] = entry.build_dry_run_summary(target_dir, pack_obj)
            else:
                dry_summary[entry.key] = None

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
    return dry_summary
