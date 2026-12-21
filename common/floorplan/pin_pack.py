"""Physical Pin Geometry & Orientation Pack (`DAFPPIN1` v1) codec & validator.

DATA & SECURITY BOUNDARY (approved 2026-12-04):
- Stores ONLY anonymized geometric pin templates (deduplicated by canonical `(width, height,
  pin shapes + functional pin name + direction + use + layer)`), per-std-cell `(template_id,
  orient)` aligned 1:1 with `DAFPCELL` chunks, and per-Hard-Macro `template_id` aligned 1:1
  with `scene.macros`.
- Functional signal/clock pin names (`A1`, `ZN`, `D`, `Q`, `CLK`, etc.) are permitted.
- NEVER stores library master names, Vth, drive strength, `USE POWER`/`GROUND` rails, nets,
  routing, vias, timing/power numbers, or raw DEF/LEF text.
- Because identical-footprint LVT/RVT/HVT/SLVT variants share identical pin geometry and
  functional pin names, geometric template deduplication merges them into a single anonymous
  `template_id` (eliminating Vth fingerprinting and shrinking storage 2-3x).
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB so both `di_design_artifact`
  (`artifact_kind='placement'`) and `temp_artifact_fallback` accept it with ZERO DB DDL.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
from hashlib import sha256
import json
import math
import struct
import sys
from typing import Any, Iterable, Literal, Sequence
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    PACK_FRAME_HEADER as PIN_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as PIN_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    encode_svarints as _encode_svarints,
    encode_uvarints as _encode_uvarints,
    is_printable_ascii as _is_printable_text,
    pack_blocks_into_cdc_parts,
)
from ._rust_accel import get_rust_accel

PIN_PACK_MAGIC = b"DAFPPIN1"

PIN_TEMPLATE_BLOCK_MAGIC = b"PINT"
PIN_TEMPLATE_BLOCK_VERSION = 1
# magic(4), version(u32), template_count(u32), pin_count_total(u32), rect_count_total(u32), poly_count_total(u32)
PIN_TEMPLATE_BLOCK_HEADER = struct.Struct("<4sIIIII")

PIN_PACK_FORMAT = "design-atlas.fp-pins"
PIN_PACK_FORMAT_VERSION = 1
PIN_ARTIFACT_TYPE_INDEX = 1
PIN_ARTIFACT_TYPE_PART = 2

MAX_PIN_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB (fits di_design_artifact & 4 MiB temp fallback)
MAX_PIN_PACK_BODY_BYTES = MAX_PIN_PACK_ARTIFACT_BYTES - PIN_PACK_HEADER_SIZE
MAX_PIN_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024

_PIN_FRAME_SPEC = PackFrameSpec(
    magic=PIN_PACK_MAGIC,
    label="Pin pack",
    max_artifact_bytes=MAX_PIN_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_pin_pack",
    too_large_code="file_too_large",
)

PIN_TEMPLATE_NONE = 0xFFFF
MAX_PIN_TEMPLATES = 65_534
MAX_PIN_LAYERS = 128

# 2-bit pin direction codes
PIN_DIR_INPUT = 0
PIN_DIR_OUTPUT = 1
PIN_DIR_INOUT = 2
PIN_DIR_FEEDTHRU = 3

PIN_DIR_TO_CODE: dict[str, int] = {
    "INPUT": PIN_DIR_INPUT,
    "OUTPUT": PIN_DIR_OUTPUT,
    "INOUT": PIN_DIR_INOUT,
    "FEEDTHRU": PIN_DIR_FEEDTHRU,
}
PIN_DIR_FROM_CODE: tuple[str, ...] = ("INPUT", "OUTPUT", "INOUT", "FEEDTHRU")

# 2-bit pin use codes (PG pins are excluded before packing)
PIN_USE_SIGNAL = 0
PIN_USE_CLOCK = 1
PIN_USE_ANALOG = 2
PIN_USE_OTHER = 3

PIN_USE_TO_CODE: dict[str, int] = {
    "SIGNAL": PIN_USE_SIGNAL,
    "CLOCK": PIN_USE_CLOCK,
    "ANALOG": PIN_USE_ANALOG,
}
PIN_USE_FROM_CODE: tuple[str, ...] = ("SIGNAL", "CLOCK", "ANALOG", "OTHER")

# 3-bit orientation codes (packed as 4-bit nibbles: 2 cells/byte)
ORIENT_TO_CODE: dict[str, int] = {
    "N": 0,
    "S": 1,
    "E": 2,
    "W": 3,
    "FN": 4,
    "FS": 5,
    "FE": 6,
    "FW": 7,
}
CODE_TO_ORIENT: tuple[str, ...] = ("N", "S", "E", "W", "FN", "FS", "FE", "FW")


# ── Pydantic Index Schema ────────────────────────────────────────────────────


class PinPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=PIN_PACK_HEADER_SIZE, le=MAX_PIN_PACK_ARTIFACT_BYTES)


class PinPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    template_count: int = Field(ge=0, le=MAX_PIN_TEMPLATES)
    pin_count: int = Field(ge=0)
    rect_count: int = Field(ge=0)
    poly_count: int = Field(ge=0)
    std_cell_count: int = Field(ge=0)
    mapped_cell_count: int = Field(ge=0)
    macro_count: int = Field(ge=0)
    mapped_macro_count: int = Field(ge=0)
    uncompressed_bytes: int = Field(ge=0)


class PinPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-pins"] = PIN_PACK_FORMAT
    format_version: Literal[1] = PIN_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    cell_pack_id: str | None = Field(default=None, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    dbu: int = Field(gt=0)
    coord_gcd_dbu: int = Field(ge=1)
    pin_layers: list[str] = Field(default_factory=list, max_length=MAX_PIN_LAYERS)
    # (part_no, offset, length) of zlib-compressed PINT v1 template table block
    templates_block: tuple[int, int, int]
    # Per-Hard-Macro template_id (aligned 1:1 with scene.macros; -1 = unmapped)
    macro_templates: list[int] = Field(default_factory=list, max_length=8_192)
    # 1:1 aligned with CellPackIndex.chunks: [node_id, cx, cy, part_no, offset, length, cell_count]
    chunks: list[tuple[int, int, int, int, int, int, int]] = Field(default_factory=list)
    parts: list[PinPackPartRef] = Field(default_factory=list, max_length=4_096)
    totals: PinPackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "PinPackIndex":
        if not _is_printable_text(self.fp_ver) or not _is_printable_text(self.design_name):
            raise ValueError("fp_ver and design_name must contain only printable characters.")
        if self.design_stage is not None and not _is_printable_text(self.design_stage):
            raise ValueError("design_stage must contain only printable characters.")
        for lname in self.pin_layers:
            if not lname or len(lname) > 64 or not _is_printable_text(lname):
                raise ValueError("pin_layers entries must be non-empty printable strings (<= 64 chars).")

        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - PIN_PACK_HEADER_SIZE

        tp_no, tp_off, tp_len = self.templates_block
        if tp_no not in part_limits:
            raise ValueError(f"templates_block references invalid part_no {tp_no}.")
        if tp_off < 0 or tp_len <= 0 or tp_off + tp_len > part_limits[tp_no]:
            raise ValueError(f"templates_block slice [{tp_off}:{tp_off + tp_len}] exceeds part {tp_no}.")

        t_cnt = self.totals.template_count
        for m_tid in self.macro_templates:
            if m_tid < -1 or m_tid >= t_cnt:
                raise ValueError(f"macro_templates entry {m_tid} out of bounds [-1, {t_cnt - 1}].")

        for ch in self.chunks:
            _nid, _cx, _cy, pno, off, length, cnt = ch
            if pno not in part_limits:
                raise ValueError(f"pin chunk references invalid part_no {pno}.")
            if off < 0 or length <= 0 or off + length > part_limits[pno]:
                raise ValueError(f"pin chunk slice [{off}:{off + length}] out of bounds for part {pno}.")
            if cnt <= 0:
                raise ValueError("pin chunk cell_count must be positive.")
        return self


# ── Data Containers ──────────────────────────────────────────────────────────


@dataclass(slots=True)
class BuiltPinPack:
    index: PinPackIndex
    index_bytes: bytes
    index_sha256: str
    # list of (part_no, frame_bytes, sha256_hex)
    parts: list[tuple[int, bytes, str]]

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(pb) for _, pb, _ in self.parts)


# ── Framing & Decompression ──────────────────────────────────────────────────


def pack_pin_frame(artifact_type: int, body: bytes) -> bytes:
    return _PIN_FRAME_SPEC.pack(artifact_type, body)


def unpack_pin_frame(data: bytes) -> tuple[int, int, bytes]:
    return _PIN_FRAME_SPEC.unpack(data)


def decode_pin_index_artifact(data: bytes) -> PinPackIndex:
    return _PIN_FRAME_SPEC.decode_index(
        data,
        PinPackIndex,
        max_uncompressed_bytes=MAX_PIN_INDEX_UNCOMPRESSED_BYTES,
    )


# ── Chunk Block Encoder (1:1 aligned with DAFPCELL chunks) ───────────────────


def encode_pin_chunk_block(
    template_ids: array,
    orients: bytearray,
    *,
    compress_level: int = 6,
) -> tuple[bytes, int]:
    """Encode `(template_ids: u16[n], orients: 4-bit packed[(n+1)//2])` into a zlib block.

    Returns `(compressed_bytes, raw_byte_length)`.
    """
    n = len(template_ids)
    if n == 0:
        return b"", 0
    if len(orients) != n:
        raise ValueError(f"template_ids length ({n}) != orients length ({len(orients)}).")
    tids = array("H", template_ids)
    if sys.byteorder != "little":
        tids.byteswap()
    packed_orients = bytearray((n + 1) >> 1)
    for i in range(0, n - 1, 2):
        packed_orients[i >> 1] = (orients[i] & 0x07) | ((orients[i + 1] & 0x07) << 4)
    if n & 1:
        packed_orients[n >> 1] = orients[n - 1] & 0x07
    raw = tids.tobytes() + bytes(packed_orients)
    return compress_zlib_deterministic(raw, compress_level), len(raw)


# ── Template Table Canonicalizer & Encoder (`PINT` v1) ───────────────────────


def _natural_layer_sort_key(name: str) -> tuple[int, str]:
    digits = ""
    for ch in name:
        if ch.isdigit():
            digits += ch
        elif digits:
            break
    return (int(digits) if digits else 9999, name.upper())


# Canonical quantized template tuple:
# (width_dbu, height_dbu, tuple_of_(pin_name, dir_code, use_code, tuple_of_(layer_idx, is_poly, coords_dbu)))
_CanonPinShape = tuple[int, bool, tuple[int, ...]]
_CanonPin = tuple[str, int, int, tuple[_CanonPinShape, ...]]
_CanonTemplate = tuple[int, int, tuple[_CanonPin, ...]]


def build_canonical_pin_templates(
    used_masters: Iterable[str],
    lef_macros: dict[str, dict[str, Any]],
    *,
    dbu: int,
    seed_core_masters: bool = False,
    preseeded_core: tuple[list[str], int, list[_CanonTemplate], dict[str, int]] | None = None,
) -> tuple[list[str], int, list[_CanonTemplate], dict[str, int]]:
    """Canonicalize & deduplicate LEF pin geometries across `used_masters` with zero master-name leakage.

    Identical-footprint Vth/drive variants merge into ONE anonymous `template_id`.
    When `seed_core_masters=True`, all LEF `CLASS CORE` masters are seeded first in deterministic
    canonical order before any non-CORE Hard Macro masters so ECO std-cell additions NEVER shift
    existing `template_id`s across CAS parts.
    Returns `(pin_layers, coord_gcd_dbu, canonical_templates_dbu, master_to_template_id)`.
    """
    used_set = {m for m in used_masters if m}
    if seed_core_masters and preseeded_core is not None:
        pin_layers_pre, _gcd_pre, sorted_core_pre, core_m2t_pre = preseeded_core
        extra_masters = sorted(m for m in used_set if m not in core_m2t_pre)
        if not extra_masters:
            return pin_layers_pre, _gcd_pre, sorted_core_pre, dict(core_m2t_pre)
        pin_layers = list(pin_layers_pre)
        layer_to_idx = {nm: i for i, nm in enumerate(pin_layers)}
    else:
        core_masters: list[str] = []
        extra_masters = []
        if seed_core_masters:
            for m, info in lef_macros.items():
                if str(info.get("class") or "CORE").upper() == "CORE" and info.get("pin_shapes"):
                    core_masters.append(m)
            core_masters.sort()
            core_set = set(core_masters)
            extra_masters = sorted(m for m in used_set if m not in core_set)
            layer_scan_masters = core_masters + extra_masters
        else:
            layer_scan_masters = sorted(used_set)

        layer_names_set: set[str] = set()
        layer_src = lef_macros.values() if seed_core_masters else (lef_macros.get(m) for m in layer_scan_masters)
        for info in layer_src:
            if not info:
                continue
            for _pname, _dcode, _ucode, layer_groups in info.get("pin_shapes") or ():
                for lname, rects, polys in layer_groups:
                    if rects or polys:
                        layer_names_set.add(lname)

        pin_layers = sorted(layer_names_set, key=_natural_layer_sort_key)[:MAX_PIN_LAYERS]
        layer_to_idx = {nm: i for i, nm in enumerate(pin_layers)}

    def _canonicalize_group(masters_list: Sequence[str]) -> dict[_CanonTemplate, list[str]]:
        tmap: dict[_CanonTemplate, list[str]] = {}
        for m in masters_list:
            info = lef_macros.get(m)
            if not info:
                continue
            raw_pins = info.get("pin_shapes")
            if not raw_pins:
                continue
            w_dbu = max(1, int(round(float(info.get("width") or 0.0) * dbu)))
            h_dbu = max(1, int(round(float(info.get("height") or 0.0) * dbu)))
            canon_pins: list[_CanonPin] = []
            for pname, dcode, ucode, layer_groups in raw_pins:
                clean_pname = str(pname).strip()[:256]
                if not clean_pname or not _is_printable_text(clean_pname):
                    continue
                shapes: list[_CanonPinShape] = []
                for lname, rects, polys in layer_groups:
                    lidx = layer_to_idx.get(lname)
                    if lidx is None:
                        continue
                    for x0, y0, x1, y1 in rects:
                        ix0 = int(round(x0 * dbu))
                        iy0 = int(round(y0 * dbu))
                        ix1 = int(round(x1 * dbu))
                        iy1 = int(round(y1 * dbu))
                        if ix1 < ix0:
                            ix0, ix1 = ix1, ix0
                        if iy1 < iy0:
                            iy0, iy1 = iy1, iy0
                        if ix1 > ix0 or iy1 > iy0:
                            shapes.append((lidx, False, (ix0, iy0, ix1, iy1)))
                    for poly in polys:
                        if len(poly) < 3:
                            continue
                        flat: list[int] = []
                        for px, py in poly:
                            flat.append(int(round(px * dbu)))
                            flat.append(int(round(py * dbu)))
                        shapes.append((lidx, True, tuple(flat)))
                if not shapes:
                    continue
                shapes.sort()
                canon_pins.append((clean_pname, int(dcode) & 3, int(ucode) & 3, tuple(shapes)))
            if not canon_pins:
                continue
            canon_pins.sort()
            tkey: _CanonTemplate = (w_dbu, h_dbu, tuple(canon_pins))
            tmap.setdefault(tkey, []).append(m)
        return tmap

    if seed_core_masters:
        if preseeded_core is not None:
            sorted_core = list(preseeded_core[2])
            core_tid_by_key = {tk: tid for tid, tk in enumerate(sorted_core)}
            extra_tmap = _canonicalize_group(extra_masters)
            sorted_extra = [tk for tk in sorted(extra_tmap.keys()) if tk not in core_tid_by_key]
            sorted_templates = (sorted_core + sorted_extra)[:MAX_PIN_TEMPLATES]
            master_to_tid = dict(preseeded_core[3])
            for tid, tkey in enumerate(sorted_templates):
                for m in extra_tmap.get(tkey, ()):
                    master_to_tid[m] = tid
        else:
            core_tmap = _canonicalize_group(core_masters)
            extra_tmap = _canonicalize_group(extra_masters)
            sorted_core = sorted(core_tmap.keys())
            core_key_set = set(sorted_core)
            sorted_extra = [tk for tk in sorted(extra_tmap.keys()) if tk not in core_key_set]
            sorted_templates = (sorted_core + sorted_extra)[:MAX_PIN_TEMPLATES]
            master_to_tid = {}
            for tid, tkey in enumerate(sorted_templates):
                for m in core_tmap.get(tkey, ()):
                    master_to_tid[m] = tid
                for m in extra_tmap.get(tkey, ()):
                    master_to_tid[m] = tid
    else:
        template_key_to_masters = _canonicalize_group(layer_scan_masters)
        sorted_templates = sorted(template_key_to_masters.keys())[:MAX_PIN_TEMPLATES]
        master_to_tid = {}
        for tid, tkey in enumerate(sorted_templates):
            for m in template_key_to_masters[tkey]:
                master_to_tid[m] = tid

    # Compute lossless global coordinate GCD across all widths, heights, and pin coordinates
    coord_gcd = 0
    _gcd = math.gcd
    for w_dbu, h_dbu, pins in sorted_templates:
        if coord_gcd != 1:
            coord_gcd = _gcd(coord_gcd, w_dbu, h_dbu)
        for _pn, _dc, _uc, shapes in pins:
            if coord_gcd == 1:
                break
            for _lidx, _is_poly, coords in shapes:
                for c in coords:
                    if c:
                        coord_gcd = _gcd(coord_gcd, abs(c))
                        if coord_gcd == 1:
                            break
                if coord_gcd == 1:
                    break
        if coord_gcd == 1:
            break
    if coord_gcd <= 0:
        coord_gcd = 1

    return pin_layers, coord_gcd, sorted_templates, master_to_tid


def encode_pin_templates_block(
    templates_dbu: Sequence[_CanonTemplate],
    *,
    coord_gcd_dbu: int,
    compress_level: int = 6,
) -> tuple[bytes, int, int, int, int]:
    """Encode canonical pin templates into a zlib-compressed `PINT` v1 binary block.

    Returns `(compressed_bytes, raw_bytes_len, total_pins, total_rects, total_polys)`.
    """
    g = max(1, int(coord_gcd_dbu))
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "encode_pin_templates_rs"):
        comp, raw_len, p_cnt, r_cnt, k_cnt = rs_mod.encode_pin_templates_rs(
            templates_dbu,
            g,
            int(compress_level),
        )
        return bytes(comp), int(raw_len), int(p_cnt), int(r_cnt), int(k_cnt)

    pin_name_set: set[str] = set()
    for _w, _h, pins in templates_dbu:
        for pn, _dc, _uc, _shapes in pins:
            pin_name_set.add(pn)
    pin_names_sorted = sorted(pin_name_set)
    pin_name_to_id = {nm: i for i, nm in enumerate(pin_names_sorted)}

    tmpl_widths: list[int] = []
    tmpl_heights: list[int] = []
    tmpl_pin_counts: list[int] = []

    pin_name_ids: list[int] = []
    pin_flags = bytearray()
    pin_shape_counts: list[int] = []

    shape_meta = bytearray()
    rect_x0: list[int] = []
    rect_y0: list[int] = []
    rect_w: list[int] = []
    rect_h: list[int] = []

    poly_pt_counts: list[int] = []
    poly_dx: list[int] = []
    poly_dy: list[int] = []

    for w_dbu, h_dbu, pins in templates_dbu:
        tmpl_widths.append(w_dbu // g)
        tmpl_heights.append(h_dbu // g)
        tmpl_pin_counts.append(len(pins))
        for pn, dcode, ucode, shapes in pins:
            pin_name_ids.append(pin_name_to_id[pn])
            pin_flags.append((dcode & 3) | ((ucode & 3) << 2))
            pin_shape_counts.append(len(shapes))
            for lidx, is_poly, coords in shapes:
                shape_meta.append((lidx & 0x7F) | (0x80 if is_poly else 0))
                if not is_poly:
                    x0 = coords[0] // g
                    y0 = coords[1] // g
                    x1 = coords[2] // g
                    y1 = coords[3] // g
                    rect_x0.append(x0)
                    rect_y0.append(y0)
                    rect_w.append(max(0, x1 - x0))
                    rect_h.append(max(0, y1 - y0))
                else:
                    n_pts = len(coords) >> 1
                    poly_pt_counts.append(n_pts)
                    px = 0
                    py = 0
                    for k in range(0, n_pts * 2, 2):
                        cx = coords[k] // g
                        cy = coords[k + 1] // g
                        poly_dx.append(cx - px)
                        poly_dy.append(cy - py)
                        px, py = cx, cy

    t_cnt = len(templates_dbu)
    p_cnt = len(pin_name_ids)
    r_cnt = len(rect_x0)
    k_cnt = len(poly_pt_counts)

    encoded_names = [nm.encode("utf-8") for nm in pin_names_sorted]
    buf = bytearray()
    buf.extend(
        PIN_TEMPLATE_BLOCK_HEADER.pack(
            PIN_TEMPLATE_BLOCK_MAGIC,
            PIN_TEMPLATE_BLOCK_VERSION,
            t_cnt,
            p_cnt,
            r_cnt,
            k_cnt,
        )
    )
    # Deduplicated pin name table
    buf.extend(_encode_uvarints([len(encoded_names)]))
    if encoded_names:
        buf.extend(_encode_uvarints([len(b) for b in encoded_names]))
        for b in encoded_names:
            buf.extend(b)
    # Templates
    if t_cnt:
        buf.extend(_encode_uvarints(tmpl_widths))
        buf.extend(_encode_uvarints(tmpl_heights))
        buf.extend(_encode_uvarints(tmpl_pin_counts))
    # Pins
    if p_cnt:
        buf.extend(_encode_uvarints(pin_name_ids))
        buf.extend(pin_flags)
        buf.extend(_encode_uvarints(pin_shape_counts))
    # Shapes
    if r_cnt + k_cnt:
        buf.extend(shape_meta)
    if r_cnt:
        buf.extend(_encode_svarints(rect_x0))
        buf.extend(_encode_svarints(rect_y0))
        buf.extend(_encode_uvarints(rect_w))
        buf.extend(_encode_uvarints(rect_h))
    if k_cnt:
        buf.extend(_encode_uvarints(poly_pt_counts))
        buf.extend(_encode_svarints(poly_dx))
        buf.extend(_encode_svarints(poly_dy))

    raw = bytes(buf)
    return compress_zlib_deterministic(raw, compress_level), len(raw), p_cnt, r_cnt, k_cnt


# ── Pack Assembler ───────────────────────────────────────────────────────────


def build_pin_pack_artifacts(
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    pin_layers: list[str],
    coord_gcd_dbu: int,
    templates_dbu: Sequence[_CanonTemplate],
    chunk_blocks: Sequence[tuple[int, int, int, bytes, int, int]],
    # each entry: (node_id, cx, cy, compressed_block_bytes, raw_block_len, cell_count)
    macro_templates: list[int],
    mapped_cell_count: int,
    cell_pack_id: str | None = None,
    design_stage: str | None = None,
    pack_id: str | None = None,
    compress_level: int = 6,
    node_paths: dict[int, str] | None = None,
) -> BuiltPinPack | None:
    """Assemble validated `DAFPPIN1` v1 index + ECO-stable CDC data part artifacts (each <= 3.5 MiB)."""
    if not templates_dbu:
        return None
    explicit_pid = (pack_id or "").strip() or None

    tmpl_comp, tmpl_raw_len, pin_cnt, rect_cnt, poly_cnt = encode_pin_templates_block(
        templates_dbu,
        coord_gcd_dbu=coord_gcd_dbu,
        compress_level=compress_level,
    )
    if len(tmpl_comp) > MAX_PIN_PACK_BODY_BYTES:
        raise DomainError(
            f"Single pin pack templates block ({len(tmpl_comp)} bytes) exceeds 3.5 MiB part body limit.",
            code="file_too_large",
            status_code=413,
        )

    # 1. Dedicated part_no=0 for templates_block so std-cell chunk edits never invalidate templates CAS
    tmpl_ref = (0, 0, len(tmpl_comp))
    part_bodies: list[bytes] = [tmpl_comp]

    # 2. Instance chunk blocks in exact 1:1 DAFPCELL order packed into CDC CAS parts (part_no >= 1)
    pending_blocks: list[tuple[str, str, bytes]] = []
    pending_meta: list[tuple[int, int, int, int]] = []
    std_cell_total = 0
    uncompressed_total = tmpl_raw_len
    npath_map = node_paths or {}
    for nid, cx, cy, cbytes, raw_len, cnt in chunk_blocks:
        if cnt <= 0 or not cbytes:
            continue
        if len(cbytes) > MAX_PIN_PACK_BODY_BYTES:
            raise DomainError(
                f"Single pin pack block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        npath = npath_map.get(nid, str(nid))
        pending_blocks.append((npath, f"{npath}:{cx}:{cy}", cbytes))
        pending_meta.append((nid, cx, cy, cnt))
        std_cell_total += cnt
        uncompressed_total += raw_len

    chunk_entries: list[tuple[int, int, int, int, int, int, int]] = []
    if pending_blocks:
        locs, chunk_part_bodies = pack_blocks_into_cdc_parts(
            pending_blocks,
            max_part_body_bytes=MAX_PIN_PACK_BODY_BYTES,
            max_parts=4095,
        )
        part_bodies.extend(chunk_part_bodies)
        for (nid, cx, cy, cnt), (pno, off, blen) in zip(pending_meta, locs):
            chunk_entries.append((nid, cx, cy, pno + 1, off, blen, cnt))

    built_parts: list[tuple[int, bytes, str]] = []
    part_refs: list[PinPackPartRef] = []
    for pno, pbuf in enumerate(part_bodies):
        frame = pack_pin_frame(PIN_ARTIFACT_TYPE_PART, pbuf)
        digest_hex = sha256(frame).hexdigest()
        built_parts.append((pno, frame, digest_hex))
        part_refs.append(PinPackPartRef(part_no=pno, sha256=digest_hex, byte_length=len(frame)))

    mapped_macro_cnt = sum(1 for tid in macro_templates if tid >= 0)
    index = PinPackIndex(
        format=PIN_PACK_FORMAT,
        format_version=PIN_PACK_FORMAT_VERSION,
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        cell_pack_id=cell_pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        dbu=max(1, int(dbu)),
        coord_gcd_dbu=max(1, int(coord_gcd_dbu)),
        pin_layers=list(pin_layers),
        templates_block=tmpl_ref,
        macro_templates=list(macro_templates),
        chunks=chunk_entries,
        parts=part_refs,
        totals=PinPackTotals(
            template_count=len(templates_dbu),
            pin_count=pin_cnt,
            rect_count=rect_cnt,
            poly_count=poly_cnt,
            std_cell_count=std_cell_total,
            mapped_cell_count=mapped_cell_count,
            macro_count=len(macro_templates),
            mapped_macro_count=mapped_macro_cnt,
            uncompressed_bytes=uncompressed_total,
        ),
    )
    if explicit_pid is None:
        canonical = json.dumps(
            index.model_dump(mode="python"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        pid = str(UUID(bytes=sha256(b"design-atlas.pin-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})

    index_json = json.dumps(index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    index_body = compress_zlib_deterministic(index_json, compress_level)
    index_frame = pack_pin_frame(PIN_ARTIFACT_TYPE_INDEX, index_body)
    return BuiltPinPack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )


def assemble_pin_pack_from_rust(
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    pin_layers: list[str],
    coord_gcd_dbu: int,
    templates_dbu: Sequence[_CanonTemplate],
    pin_chunks: Sequence[tuple[int, int, int, int, int, int, int]],
    pin_parts: Sequence[tuple[int, bytes, str]],
    macro_templates: list[int],
    mapped_cell_count: int,
    pin_uncompressed_bytes: int,
    cell_pack_id: str | None = None,
    design_stage: str | None = None,
    pack_id: str | None = None,
    compress_level: int = 6,
) -> BuiltPinPack | None:
    """Wrap dedicated `part_no=0` templates block + pre-encoded Rust CDC `DAFPPIN1` parts (`part_no >= 1`)."""
    if not templates_dbu:
        return None
    explicit_pid = (pack_id or "").strip() or None
    tmpl_comp, tmpl_raw_len, pin_cnt, rect_cnt, poly_cnt = encode_pin_templates_block(
        templates_dbu,
        coord_gcd_dbu=coord_gcd_dbu,
        compress_level=compress_level,
    )
    tmpl_frame = pack_pin_frame(PIN_ARTIFACT_TYPE_PART, tmpl_comp)
    tmpl_sha = sha256(tmpl_frame).hexdigest()
    built_parts: list[tuple[int, bytes, str]] = [(0, tmpl_frame, tmpl_sha)]
    part_refs: list[PinPackPartRef] = [
        PinPackPartRef(part_no=0, sha256=tmpl_sha, byte_length=len(tmpl_frame))
    ]
    for pno, frame, digest in pin_parts:
        f_b = bytes(frame)
        built_parts.append((int(pno), f_b, str(digest)))
        part_refs.append(PinPackPartRef(part_no=int(pno), sha256=str(digest), byte_length=len(f_b)))

    chunk_entries = [tuple(int(v) for v in ch) for ch in pin_chunks]
    std_cell_total = sum(ch[6] for ch in chunk_entries)
    mapped_macro_cnt = sum(1 for tid in macro_templates if tid >= 0)
    index = PinPackIndex(
        format=PIN_PACK_FORMAT,
        format_version=PIN_PACK_FORMAT_VERSION,
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        cell_pack_id=cell_pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        dbu=max(1, int(dbu)),
        coord_gcd_dbu=max(1, int(coord_gcd_dbu)),
        pin_layers=list(pin_layers),
        templates_block=(0, 0, len(tmpl_comp)),
        macro_templates=list(macro_templates),
        chunks=chunk_entries,  # type: ignore[arg-type]
        parts=part_refs,
        totals=PinPackTotals(
            template_count=len(templates_dbu),
            pin_count=pin_cnt,
            rect_count=rect_cnt,
            poly_count=poly_cnt,
            std_cell_count=std_cell_total,
            mapped_cell_count=int(mapped_cell_count),
            macro_count=len(macro_templates),
            mapped_macro_count=mapped_macro_cnt,
            uncompressed_bytes=tmpl_raw_len + int(pin_uncompressed_bytes),
        ),
    )
    if explicit_pid is None:
        canonical = json.dumps(
            index.model_dump(mode="python"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        pid = str(UUID(bytes=sha256(b"design-atlas.pin-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    index_json = json.dumps(index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    index_body = compress_zlib_deterministic(index_json, compress_level)
    index_frame = pack_pin_frame(PIN_ARTIFACT_TYPE_INDEX, index_body)
    return BuiltPinPack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )


__all__ = [
    "BuiltPinPack",
    "CODE_TO_ORIENT",
    "MAX_PIN_LAYERS",
    "MAX_PIN_PACK_ARTIFACT_BYTES",
    "MAX_PIN_TEMPLATES",
    "ORIENT_TO_CODE",
    "PIN_ARTIFACT_TYPE_INDEX",
    "PIN_ARTIFACT_TYPE_PART",
    "PIN_DIR_FEEDTHRU",
    "PIN_DIR_FROM_CODE",
    "PIN_DIR_INOUT",
    "PIN_DIR_INPUT",
    "PIN_DIR_OUTPUT",
    "PIN_DIR_TO_CODE",
    "PIN_PACK_FORMAT",
    "PIN_PACK_FORMAT_VERSION",
    "PIN_PACK_HEADER_SIZE",
    "PIN_PACK_MAGIC",
    "PIN_TEMPLATE_BLOCK_MAGIC",
    "PIN_TEMPLATE_BLOCK_VERSION",
    "PIN_TEMPLATE_NONE",
    "PIN_USE_ANALOG",
    "PIN_USE_CLOCK",
    "PIN_USE_FROM_CODE",
    "PIN_USE_OTHER",
    "PIN_USE_SIGNAL",
    "PIN_USE_TO_CODE",
    "PinPackIndex",
    "PinPackPartRef",
    "PinPackTotals",
    "build_canonical_pin_templates",
    "build_pin_pack_artifacts",
    "decode_pin_index_artifact",
    "encode_pin_chunk_block",
    "encode_pin_templates_block",
    "pack_pin_frame",
    "unpack_pin_frame",
]
