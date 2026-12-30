"""Std-cell placement pack (`DAFPCELL` v1/v2/v3) codec & validator.

SECURITY CONTRACT (see docs/floorplan/STD_CELL_PLACEMENT_VIEW.md):
- Per std-cell stores ONLY quantized bbox position inside spatial chunk, exact DBU size index,
  hierarchy node id (upper hierarchy instance path up to `hier_depth`), in v2+ a 2-bit functional
  kind tag (`0=std`, `1=ff`, `2=lat`) packed into the top 2 bits of `u16 size_idx` (`size_idx & 0x3FFF`),
  and in v3 an anonymous `u8 attr` byte (low 4 bits = Vth class code 0..8, bits 4..6 = drive strength
  bucket code 0..4, bit 7 = clock-cell flag) plus optional adaptive square-pixel Vth/Drive rasters
  (`vt_raster`, `drive_raster`, up to 2048px long side on large dies).
- NEVER stores foundry std-cell master names, PDK fingerprints, nets, routing, vias, PG, or pins.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB so both `di_design_artifact` and the
  temporary JSONB fallback (`MAX_TEMP_ARTIFACT_BYTES = 4 MiB`) accept it without schema changes.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
from hashlib import sha256
import json
import math
import os
import sys
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    PACK_FRAME_HEADER as CELL_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as CELL_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable_text,
    pack_blocks_into_cdc_parts,
)
from ._rust_accel import require_rust_accel

CELL_PACK_MAGIC = b"DAFPCELL"

CELL_PACK_FORMAT = "design-atlas.fp-cells"
CELL_PACK_FORMAT_VERSION = 3
CELL_PACK_SUPPORTED_VERSIONS: tuple[int, ...] = (1, 2, 3)
ARTIFACT_TYPE_INDEX = 1
ARTIFACT_TYPE_PART = 2

CELL_PACK_SIZE_MASK = 0x3FFF  # 14-bit size_idx in v2/v3 (max 16,383 unique cell sizes)
CELL_PACK_KIND_SHIFT = 14  # top 2 bits in v2/v3 u16 size_idx: 0=std, 1=ff, 2=lat
CELL_PACK_VT_MASK = 0x0F  # low 4 bits in v3 u8 attr: 0=other, 1=lvt, 2=rvt, 3=hvt, 4=slvt, 5..8=*_llp
CELL_PACK_DRIVE_SHIFT = 4  # bits 4..6 in v3 u8 attr: 0=unknown, 1=sub1x, 2=d1_d3, 3=d4_d7, 4=d8_plus
CELL_PACK_DRIVE_MASK = 0x07
CELL_PACK_CLOCK_BIT = 0x80  # bit 7 in v3 u8 attr: 1=clock cell (CTS/clock buffer/ICG), 0=logic/other

MAX_CELL_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_CELL_PACK_BODY_BYTES = MAX_CELL_PACK_ARTIFACT_BYTES - CELL_PACK_HEADER_SIZE
MAX_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024  # 16 MiB zip-bomb guard
MAX_CHUNK_CELLS_PER_BLOCK = 32_768  # Matches Rust cell_pack_rs / def_components for ECO CAS dedup parity

CHUNK_GRID_SIZE = 64
MAX_HIER_NODES = 65_534
MAX_SIZE_TABLE = 65_535
MAX_SIZE_TABLE_V2 = CELL_PACK_SIZE_MASK
MAX_HIER_DEPTH = 8
MAX_NODE_DEPTH = 16
COVERAGE_LONG_SIDE = 1024
VT_RASTER_LONG_SIDE = 512
ATTR_RASTER_MAX_LONG_SIDE = 2048

VtRasterChannelName = Literal[
    "lvt",
    "lvt_llp",
    "rvt",
    "rvt_llp",
    "hvt",
    "hvt_llp",
    "slvt",
    "slvt_llp",
    "other",
]
VT_RASTER_CHANNEL_ORDER: tuple[tuple[VtRasterChannelName, int], ...] = (
    ("lvt", 1),
    ("lvt_llp", 5),
    ("rvt", 2),
    ("rvt_llp", 6),
    ("hvt", 3),
    ("hvt_llp", 7),
    ("slvt", 4),
    ("slvt_llp", 8),
    ("other", 0),
)

DriveRasterChannelName = Literal[
    "sub1x",
    "d1_d3",
    "d4_d7",
    "d8_plus",
    "clk_d4_d7",
    "clk_d8_plus",
    "clk_other",
    "other",
]
DRIVE_RASTER_CHANNEL_ORDER: tuple[DriveRasterChannelName, ...] = (
    "sub1x",
    "d1_d3",
    "d4_d7",
    "d8_plus",
    "clk_d4_d7",
    "clk_d8_plus",
    "clk_other",
    "other",
)

KindRasterChannelName = Literal["comb", "ff", "lat", "clk"]
KIND_RASTER_CHANNEL_ORDER: tuple[KindRasterChannelName, ...] = ("comb", "ff", "lat", "clk")

KindVtRasterChannelName = Literal[
    "comb_lvt",
    "comb_lvt_llp",
    "comb_rvt",
    "comb_rvt_llp",
    "comb_hvt",
    "comb_hvt_llp",
    "comb_slvt",
    "comb_slvt_llp",
    "comb_other",
    "ff_lvt",
    "ff_lvt_llp",
    "ff_rvt",
    "ff_rvt_llp",
    "ff_hvt",
    "ff_hvt_llp",
    "ff_slvt",
    "ff_slvt_llp",
    "ff_other",
]

KindDriveRasterChannelName = Literal[
    "comb_sub1x",
    "comb_d1_d3",
    "comb_d4_d7",
    "comb_d8_plus",
    "comb_other",
    "ff_sub1x",
    "ff_d1_d3",
    "ff_d4_d7",
    "ff_d8_plus",
    "ff_other",
]


def compute_attr_raster_dims(
    die_bbox_dbu: tuple[int, int, int, int],
    dbu: int,
) -> tuple[int, int]:
    """Compute aspect-ratio-matched square-pixel Vth/Drive raster dimensions targeting <= ~5.0 um/px."""
    x0, y0, x1, y1 = die_bbox_dbu
    die_w_dbu = max(x1 - x0, 1)
    die_h_dbu = max(y1 - y0, 1)
    long_um = max(die_w_dbu, die_h_dbu) / max(1, int(dbu))
    if long_um <= 2560.0:
        long_side = VT_RASTER_LONG_SIDE
    elif long_um <= 5120.0:
        long_side = 1024
    else:
        long_side = ATTR_RASTER_MAX_LONG_SIDE
    if die_w_dbu >= die_h_dbu:
        return (long_side, max(1, int(round(long_side * (die_h_dbu / die_w_dbu)))))
    return (max(1, int(round(long_side * (die_w_dbu / die_h_dbu)))), long_side)


def pack_cell_attr(vt_code: int, drv_packed: int = 0) -> int:
    """Pack anonymous Vth code (`0..8`), drive bucket (`0..4`), and clock flag (`bit 7`) into one `u8` v3 attr byte."""
    drv_i = int(drv_packed)
    drv_cls = drv_i & 3
    drive_code = 4 if (drv_cls == 3 and (drv_i & 4)) else drv_cls
    clk_bit = CELL_PACK_CLOCK_BIT if (drv_i & 8) else 0
    return clk_bit | ((drive_code & CELL_PACK_DRIVE_MASK) << CELL_PACK_DRIVE_SHIFT) | (int(vt_code) & CELL_PACK_VT_MASK)


_CELL_FRAME_SPEC = PackFrameSpec(
    magic=CELL_PACK_MAGIC,
    label="Cell pack",
    max_artifact_bytes=MAX_CELL_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_cell_pack",
    too_large_code="file_too_large",
    default_version=1,
    supported_versions=CELL_PACK_SUPPORTED_VERSIONS,
)


class CellPackNode(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=MAX_HIER_NODES)
    parent: int = Field(ge=-1, le=MAX_HIER_NODES)
    name: str = Field(min_length=1, max_length=256)
    path: str = Field(min_length=1, max_length=512)
    depth: int = Field(ge=0, le=MAX_NODE_DEPTH)
    cell_count: int = Field(ge=0)
    cell_area_um2: float = Field(ge=0)
    ff_count: int = Field(default=0, ge=0)
    lat_count: int = Field(default=0, ge=0)
    ff_area_um2: float | None = Field(default=None, ge=0)
    lat_area_um2: float | None = Field(default=None, ge=0)
    clk_count: int | None = Field(default=None, ge=0)
    clk_area_um2: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _check_printable(self) -> "CellPackNode":
        if not _is_printable_text(self.name) or not _is_printable_text(self.path):
            raise ValueError("Node name and path must contain only printable characters.")
        return self


class CellPackCoverage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackVtRaster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    channels: list[VtRasterChannelName] = Field(default_factory=list, max_length=9)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackDriveRaster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    channels: list[DriveRasterChannelName] = Field(default_factory=list, max_length=8)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackKindRaster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    channels: list[KindRasterChannelName] = Field(default_factory=list, max_length=4)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackKindVtRaster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    channels: list[KindVtRasterChannelName] = Field(default_factory=list, max_length=18)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackKindDriveRaster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    channels: list[KindDriveRasterChannelName] = Field(default_factory=list, max_length=10)
    blocks: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list)


class CellPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=CELL_PACK_HEADER_SIZE, le=MAX_CELL_PACK_ARTIFACT_BYTES)


class CellPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cell_count: int = Field(ge=0)
    cell_area_um2: float = Field(ge=0)
    uncompressed_bytes: int = Field(ge=0)
    ff_count: int = Field(default=0, ge=0)
    lat_count: int = Field(default=0, ge=0)
    ff_area_um2: float | None = Field(default=None, ge=0)
    lat_area_um2: float | None = Field(default=None, ge=0)
    clk_count: int | None = Field(default=None, ge=0)
    clk_area_um2: float | None = Field(default=None, ge=0)


class CellPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-cells"] = CELL_PACK_FORMAT
    format_version: Literal[1, 2, 3] = 1
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    dbu: int = Field(gt=0)
    die_bbox_dbu: tuple[int, int, int, int]
    chunk_grid: tuple[int, int]
    chunk_span_dbu: tuple[int, int]
    pos_quantum_dbu: int = Field(ge=1)
    hier_separator: str = Field(min_length=1, max_length=4)
    hier_depth: int = Field(ge=1, le=MAX_HIER_DEPTH)
    size_table_dbu: list[tuple[int, int]] = Field(default_factory=list, max_length=MAX_SIZE_TABLE)
    nodes: list[CellPackNode] = Field(default_factory=list, max_length=MAX_HIER_NODES + 1)
    coverage: CellPackCoverage
    vt_raster: CellPackVtRaster | None = None
    drive_raster: CellPackDriveRaster | None = None
    kind_raster: CellPackKindRaster | None = None
    kind_vt_raster: CellPackKindVtRaster | None = None
    kind_drive_raster: CellPackKindDriveRaster | None = None
    chunks: list[tuple[int, int, int, int, int, int, int]] = Field(default_factory=list)
    parts: list[CellPackPartRef] = Field(default_factory=list)
    totals: CellPackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "CellPackIndex":
        if not _is_printable_text(self.fp_ver) or not _is_printable_text(self.design_name):
            raise ValueError("fp_ver and design_name must contain only printable characters.")
        if self.design_stage is not None and not _is_printable_text(self.design_stage):
            raise ValueError("design_stage must contain only printable characters.")
        x0, y0, x1, y1 = self.die_bbox_dbu
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_dbu must have positive width and height.")
        gx, gy = self.chunk_grid
        if not (1 <= gx <= 128 and 1 <= gy <= 128):
            raise ValueError("chunk_grid dimensions must be within 1..128.")
        if self.chunk_span_dbu[0] <= 0 or self.chunk_span_dbu[1] <= 0:
            raise ValueError("chunk_span_dbu must be positive.")
        for w_dbu, h_dbu in self.size_table_dbu:
            if w_dbu <= 0 or h_dbu <= 0:
                raise ValueError("size_table_dbu dimensions must be positive.")
        if self.format_version in (2, 3) and len(self.size_table_dbu) > MAX_SIZE_TABLE_V2:
            raise ValueError(f"v{self.format_version} cell pack size_table_dbu exceeds {MAX_SIZE_TABLE_V2} entries.")

        node_ids: set[int] = set()
        for nd in self.nodes:
            if nd.id in node_ids:
                raise ValueError(f"Duplicate node id {nd.id}.")
            node_ids.add(nd.id)
        for nd in self.nodes:
            if nd.parent != -1 and nd.parent not in node_ids:
                raise ValueError(f"Node {nd.id} references unknown parent {nd.parent}.")

        part_body_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_body_limits[pref.part_no] = pref.byte_length - CELL_PACK_HEADER_SIZE

        rw, rh = self.coverage.raster
        if not (1 <= rw <= 2048 and 1 <= rh <= 2048):
            raise ValueError("coverage.raster dimensions must be within 1..2048.")
        for blk in self.coverage.blocks:
            nid, pno, off, length, bx, by, bw, bh = blk
            if nid not in node_ids:
                raise ValueError(f"coverage block references unknown node {nid}.")
            if pno not in part_body_limits:
                raise ValueError(f"coverage block references invalid part_no {pno}.")
            if off < 0 or length <= 0 or off + length > part_body_limits[pno]:
                raise ValueError(f"coverage block slice [{off}:{off + length}] out of bounds for part {pno}.")
            if bx < 0 or by < 0 or bw <= 0 or bh <= 0 or bx + bw > rw or by + bh > rh:
                raise ValueError(f"coverage block bbox ({bx},{by},{bw},{bh}) out of raster ({rw},{rh}).")

        if self.vt_raster is not None:
            vw, vh = self.vt_raster.raster
            if not (1 <= vw <= ATTR_RASTER_MAX_LONG_SIDE and 1 <= vh <= ATTR_RASTER_MAX_LONG_SIDE):
                raise ValueError(f"vt_raster.raster dimensions must be within 1..{ATTR_RASTER_MAX_LONG_SIDE}.")
            if len(set(self.vt_raster.channels)) != len(self.vt_raster.channels):
                raise ValueError("vt_raster.channels contains duplicate entries.")
            n_ch = len(self.vt_raster.channels)
            for blk in self.vt_raster.blocks:
                cidx, pno, off, length, bx, by, bw, bh = blk
                if not (0 <= cidx < n_ch):
                    raise ValueError(f"vt_raster block references invalid channel index {cidx}.")
                if pno not in part_body_limits:
                    raise ValueError(f"vt_raster block references invalid part_no {pno}.")
                if off < 0 or length <= 0 or off + length > part_body_limits[pno]:
                    raise ValueError(f"vt_raster block slice [{off}:{off + length}] out of bounds for part {pno}.")
                if bx < 0 or by < 0 or bw <= 0 or bh <= 0 or bx + bw > vw or by + bh > vh:
                    raise ValueError(f"vt_raster block bbox ({bx},{by},{bw},{bh}) out of raster ({vw},{vh}).")

        if self.drive_raster is not None:
            dw_r, dh_r = self.drive_raster.raster
            if not (1 <= dw_r <= ATTR_RASTER_MAX_LONG_SIDE and 1 <= dh_r <= ATTR_RASTER_MAX_LONG_SIDE):
                raise ValueError(f"drive_raster.raster dimensions must be within 1..{ATTR_RASTER_MAX_LONG_SIDE}.")
            if len(set(self.drive_raster.channels)) != len(self.drive_raster.channels):
                raise ValueError("drive_raster.channels contains duplicate entries.")
            n_dch = len(self.drive_raster.channels)
            for blk in self.drive_raster.blocks:
                cidx, pno, off, length, bx, by, bw, bh = blk
                if not (0 <= cidx < n_dch):
                    raise ValueError(f"drive_raster block references invalid channel index {cidx}.")
                if pno not in part_body_limits:
                    raise ValueError(f"drive_raster block references invalid part_no {pno}.")
                if off < 0 or length <= 0 or off + length > part_body_limits[pno]:
                    raise ValueError(f"drive_raster block slice [{off}:{off + length}] out of bounds for part {pno}.")
                if bx < 0 or by < 0 or bw <= 0 or bh <= 0 or bx + bw > dw_r or by + bh > dh_r:
                    raise ValueError(f"drive_raster block bbox ({bx},{by},{bw},{bh}) out of raster ({dw_r},{dh_r}).")

        for rname, robj in (
            ("kind_raster", self.kind_raster),
            ("kind_vt_raster", self.kind_vt_raster),
            ("kind_drive_raster", self.kind_drive_raster),
        ):
            if robj is None:
                continue
            kw_r, kh_r = robj.raster
            if not (1 <= kw_r <= ATTR_RASTER_MAX_LONG_SIDE and 1 <= kh_r <= ATTR_RASTER_MAX_LONG_SIDE):
                raise ValueError(f"{rname}.raster dimensions must be within 1..{ATTR_RASTER_MAX_LONG_SIDE}.")
            if len(set(robj.channels)) != len(robj.channels):
                raise ValueError(f"{rname}.channels contains duplicate entries.")
            n_kch = len(robj.channels)
            for blk in robj.blocks:
                cidx, pno, off, length, bx, by, bw, bh = blk
                if not (0 <= cidx < n_kch):
                    raise ValueError(f"{rname} block references invalid channel index {cidx}.")
                if pno not in part_body_limits:
                    raise ValueError(f"{rname} block references invalid part_no {pno}.")
                if off < 0 or length <= 0 or off + length > part_body_limits[pno]:
                    raise ValueError(f"{rname} block slice [{off}:{off + length}] out of bounds for part {pno}.")
                if bx < 0 or by < 0 or bw <= 0 or bh <= 0 or bx + bw > kw_r or by + bh > kh_r:
                    raise ValueError(f"{rname} block bbox ({bx},{by},{bw},{bh}) out of raster ({kw_r},{kh_r}).")

        for ch in self.chunks:
            nid, cx, cy, pno, off, length, cnt = ch
            if nid not in node_ids:
                raise ValueError(f"chunk references unknown node {nid}.")
            if not (0 <= cx < gx and 0 <= cy < gy):
                raise ValueError(f"chunk ({cx},{cy}) out of grid ({gx},{gy}).")
            if pno not in part_body_limits:
                raise ValueError(f"chunk references invalid part_no {pno}.")
            if off < 0 or length <= 0 or off + length > part_body_limits[pno]:
                raise ValueError(f"chunk slice [{off}:{off + length}] out of bounds for part {pno}.")
            if cnt <= 0:
                raise ValueError("chunk cell_count must be positive.")
        return self


@dataclass(slots=True)
class BuiltCellPack:
    index: CellPackIndex
    index_bytes: bytes
    index_sha256: str
    parts: list[tuple[int, bytes, str]]


def compute_chunk_quantization(
    die_bbox_dbu: tuple[int, int, int, int],
    chunk_grid: tuple[int, int] = (CHUNK_GRID_SIZE, CHUNK_GRID_SIZE),
) -> tuple[tuple[int, int], int]:
    """Return `(chunk_span_dbu, pos_quantum_dbu)` for the given `die_bbox_dbu` and chunk grid."""
    x0, y0, x1, y1 = die_bbox_dbu
    gx, gy = chunk_grid
    span_x = max(1, math.ceil(max(x1 - x0, 1) / gx))
    span_y = max(1, math.ceil(max(y1 - y0, 1) / gy))
    pos_quantum = max(1, math.ceil(max(span_x, span_y) / 65535))
    return (span_x, span_y), pos_quantum


def pack_frame(artifact_type: int, body: bytes, *, format_version: int = 1) -> bytes:
    return _CELL_FRAME_SPEC.pack(artifact_type, body, format_version=format_version)


def unpack_frame_ex(data: bytes) -> tuple[int, int, bytes]:
    return _CELL_FRAME_SPEC.unpack(data)


def unpack_frame(data: bytes) -> tuple[int, bytes]:
    _, artifact_type, body = _CELL_FRAME_SPEC.unpack(data)
    return artifact_type, body


def decode_index_artifact(data: bytes) -> CellPackIndex:
    return _CELL_FRAME_SPEC.decode_index(
        data,
        CellPackIndex,
        max_uncompressed_bytes=MAX_INDEX_UNCOMPRESSED_BYTES,
    )


def encode_chunk_block(
    xs: array,
    ys: array,
    sids: array,
    *,
    attrs: bytearray | bytes | None = None,
    compress_level: int = 6,
) -> bytes:
    """Sort SoA u16 arrays by `(y_q, x_q, size_idx)` and zlib-compress into `[x_q[n], y_q[n], size_idx[n](, attr[n])]`."""
    n = len(xs)
    if n == 0:
        return b""
    has_attrs = attrs is not None and len(attrs) == n
    if n > 1:
        if has_attrs:
            packed = [(y << 40) | (x << 24) | (s << 8) | a for x, y, s, a in zip(xs, ys, sids, attrs)]  # type: ignore[arg-type]
            packed.sort()
            sx = array("H", ((v >> 24) & 0xFFFF for v in packed))
            sy = array("H", ((v >> 40) & 0xFFFF for v in packed))
            ss = array("H", ((v >> 8) & 0xFFFF for v in packed))
            sa = bytearray(v & 0xFF for v in packed)
        else:
            packed = [(y << 32) | (x << 16) | s for x, y, s in zip(xs, ys, sids)]
            packed.sort()
            sx = array("H", ((v >> 16) & 0xFFFF for v in packed))
            sy = array("H", ((v >> 32) & 0xFFFF for v in packed))
            ss = array("H", (v & 0xFFFF for v in packed))
            sa = None
    else:
        sx = array("H", xs)
        sy = array("H", ys)
        ss = array("H", sids)
        sa = bytearray(attrs) if has_attrs else None  # type: ignore[arg-type]
    if sys.byteorder != "little":
        sx.byteswap()
        sy.byteswap()
        ss.byteswap()
    raw = sx.tobytes() + sy.tobytes() + ss.tobytes() + (bytes(sa) if sa is not None else b"")
    return compress_zlib_deterministic(raw, compress_level)


def encode_chunk_block_with_pins(
    xs: array,
    ys: array,
    sids: array,
    tids: array,
    orients: bytearray,
    *,
    attrs: bytearray | bytes | None = None,
    compress_level: int = 6,
) -> tuple[bytes, bytes, int]:
    """Sort cell SoA arrays and companion `(template_id, orient)` arrays with one identical permutation."""
    from .pin_pack import encode_pin_chunk_block

    n = len(xs)
    if n == 0:
        return b"", b"", 0
    has_attrs = attrs is not None and len(attrs) == n
    if n > 1:
        if has_attrs:
            packed = [
                (y << 59) | (x << 43) | (s << 27) | (t << 11) | ((o & 7) << 8) | a
                for x, y, s, t, o, a in zip(xs, ys, sids, tids, orients, attrs)  # type: ignore[arg-type]
            ]
            packed.sort()
            sx = array("H", ((v >> 43) & 0xFFFF for v in packed))
            sy = array("H", ((v >> 59) & 0xFFFF for v in packed))
            ss = array("H", ((v >> 27) & 0xFFFF for v in packed))
            sa = bytearray(v & 0xFF for v in packed)
            st = array("H", ((v >> 11) & 0xFFFF for v in packed))
            so = bytearray((v >> 8) & 7 for v in packed)
        else:
            packed = [
                (y << 51) | (x << 35) | (s << 19) | (t << 3) | (o & 7)
                for x, y, s, t, o in zip(xs, ys, sids, tids, orients)
            ]
            packed.sort()
            sx = array("H", ((v >> 35) & 0xFFFF for v in packed))
            sy = array("H", ((v >> 51) & 0xFFFF for v in packed))
            ss = array("H", ((v >> 19) & 0xFFFF for v in packed))
            sa = None
            st = array("H", ((v >> 3) & 0xFFFF for v in packed))
            so = bytearray(v & 7 for v in packed)
    else:
        sx = array("H", xs)
        sy = array("H", ys)
        ss = array("H", sids)
        sa = bytearray(attrs) if has_attrs else None  # type: ignore[arg-type]
        st = array("H", tids)
        so = bytearray(orients)
    if sys.byteorder != "little":
        sx.byteswap()
        sy.byteswap()
        ss.byteswap()
    cell_raw = sx.tobytes() + sy.tobytes() + ss.tobytes() + (bytes(sa) if sa is not None else b"")
    cell_bytes = compress_zlib_deterministic(cell_raw, compress_level)
    pin_bytes, pin_raw_len = encode_pin_chunk_block(st, so, compress_level=compress_level)
    return cell_bytes, pin_bytes, pin_raw_len


def build_cell_pack_artifacts(
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    die_bbox_dbu: tuple[int, int, int, int],
    hier_separator: str,
    hier_depth: int,
    size_table_dbu: list[tuple[int, int]],
    nodes: list[CellPackNode],
    chunks_by_key: dict[tuple[int, int, int], tuple[array, array, array]],
    design_stage: str | None = None,
    pack_id: str | None = None,
    chunk_grid: tuple[int, int] = (CHUNK_GRID_SIZE, CHUNK_GRID_SIZE),
    compress_level: int = 6,
    has_cell_kinds: bool = False,
    attrs_by_key: dict[tuple[int, int, int], bytearray] | None = None,
    pin_chunks_by_key: dict[tuple[int, int, int], tuple[array, bytearray]] | None = None,
    pin_blocks_out: list[tuple[int, int, int, bytes, int, int]] | None = None,
    workers: int | None = None,
) -> BuiltCellPack:
    """Assemble validated `DAFPCELL` v1/v2/v3 index + data part artifacts via native Rust (`encode_cell_pack_rs`)."""
    rs_mod = require_rust_accel()
    explicit_pid = (pack_id or "").strip() or None
    effective_has_kinds = bool(has_cell_kinds and len(size_table_dbu) <= MAX_SIZE_TABLE_V2)
    effective_has_attrs = bool(effective_has_kinds and attrs_by_key is not None)
    fmt_version: Literal[1, 2, 3] = 3 if effective_has_attrs else (2 if effective_has_kinds else 1)
    chunk_span_dbu, pos_quantum_dbu = compute_chunk_quantization(die_bbox_dbu, chunk_grid)

    x0, y0, x1, y1 = die_bbox_dbu
    die_w_dbu = max(x1 - x0, 1)
    die_h_dbu = max(y1 - y0, 1)
    if die_w_dbu >= die_h_dbu:
        rw = COVERAGE_LONG_SIDE
        rh = max(1, int(round(COVERAGE_LONG_SIDE * (die_h_dbu / die_w_dbu))))
    else:
        rh = COVERAGE_LONG_SIDE
        rw = max(1, int(round(COVERAGE_LONG_SIDE * (die_w_dbu / die_h_dbu))))
    raster = (rw, rh)
    vw, vh = compute_attr_raster_dims(die_bbox_dbu, dbu)
    vt_raster_dims = (vw, vh)
    pix_w_dbu = die_w_dbu / rw
    pix_h_dbu = die_h_dbu / rh
    pix_area_dbu2 = max(pix_w_dbu * pix_h_dbu, 1.0)
    pixel_um = round(max(pix_w_dbu, pix_h_dbu) / dbu, 4)
    vt_pixel_um = round(max(die_w_dbu / vw, die_h_dbu / vh) / dbu, 4)
    size_area_ratio = [(w * h) / pix_area_dbu2 for w, h in size_table_dbu]

    by_node: dict[int, list[tuple[int, int, array, array, array]]] = {}
    for (nid, cx, cy), (xs, ys, sids) in chunks_by_key.items():
        if len(xs) > 0:
            by_node.setdefault(nid, []).append((cx, cy, xs, ys, sids))
    for lst in by_node.values():
        lst.sort(key=lambda item: (item[1], item[0]))

    node_path_by_id = {nd.id: nd.path for nd in nodes}
    pending_blocks: list[tuple[str, str, bytes]] = []
    pending_meta: list[tuple[int, int, int, int, int, tuple[int, int, int, int]]] = []
    vt_channels: list[VtRasterChannelName] = []
    drive_channels: list[DriveRasterChannelName] = []

    def _stage_vt(ch_name: VtRasterChannelName, bx: int, by: int, bw: int, bh: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack Vth raster block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        ch_idx = len(vt_channels)
        vt_channels.append(ch_name)
        pending_blocks.append(("__vt_raster__", f"vt:{ch_name}", cbytes))
        pending_meta.append((2, ch_idx, 0, 0, 0, (bx, by, bw, bh)))

    def _stage_drive(ch_name: DriveRasterChannelName, bx: int, by: int, bw: int, bh: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack Drive raster block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        ch_idx = len(drive_channels)
        drive_channels.append(ch_name)
        pending_blocks.append(("__drive_raster__", f"drv:{ch_name}", cbytes))
        pending_meta.append((3, ch_idx, 0, 0, 0, (bx, by, bw, bh)))

    def _stage_cov(nd_id: int, bx: int, by: int, bw: int, bh: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        npath = node_path_by_id.get(nd_id, str(nd_id))
        pending_blocks.append((npath, f"{npath}:cov", cbytes))
        pending_meta.append((1, nd_id, 0, 0, 0, (bx, by, bw, bh)))

    def _stage_chunk(nd_id: int, cx: int, cy: int, cnt: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        npath = node_path_by_id.get(nd_id, str(nd_id))
        pending_blocks.append((npath, f"{npath}:{cx}:{cy}", cbytes))
        pending_meta.append((0, nd_id, cx, cy, cnt, (0, 0, 0, 0)))

    cov_blocks: list[tuple[int, int, int, int, int, int, int, int]] = []
    vt_blocks: list[tuple[int, int, int, int, int, int, int, int]] = []
    drive_blocks: list[tuple[int, int, int, int, int, int, int, int]] = []
    chunk_entries: list[tuple[int, int, int, int, int, int, int]] = []
    total_cells = 0
    total_area_um2 = 0.0
    total_ff = 0
    total_lat = 0

    sorted_nodes = sorted(nodes, key=lambda item: item.id)
    active_node_ids: list[int] = []
    for nd in sorted_nodes:
        total_cells += nd.cell_count
        total_area_um2 += nd.cell_area_um2
        total_ff += nd.ff_count
        total_lat += nd.lat_count
        if nd.id in by_node:
            active_node_ids.append(nd.id)

    eff_workers = min(workers or (os.cpu_count() or 1), 16)
    if active_node_ids:
        need_swap = sys.byteorder != "little"

        def _u16_le_bytes(arr: array) -> bytes:
            if not need_swap:
                return arr.tobytes()
            cp = array("H", arr)
            cp.byteswap()
            return cp.tobytes()

        rs_inputs = []
        rs_attrs: list[list[bytes | None]] | None = [] if effective_has_attrs else None
        want_pins = pin_chunks_by_key is not None and pin_blocks_out is not None
        for nd_id in active_node_ids:
            nd_chunks_in = []
            nd_attrs_in: list[bytes | None] = []
            for cx, cy, xs, ys, sids in by_node[nd_id]:
                pin_pair = pin_chunks_by_key.get((nd_id, cx, cy)) if want_pins else None  # type: ignore[union-attr]
                pin_in = (_u16_le_bytes(pin_pair[0]), bytes(pin_pair[1])) if pin_pair is not None else None
                nd_chunks_in.append((cx, cy, _u16_le_bytes(xs), _u16_le_bytes(ys), _u16_le_bytes(sids), pin_in))
                if rs_attrs is not None and attrs_by_key is not None:
                    ab = attrs_by_key.get((nd_id, cx, cy))
                    nd_attrs_in.append(bytes(ab) if ab is not None and len(ab) == len(xs) else bytes(len(xs)))
            rs_inputs.append((nd_id, nd_chunks_in))
            if rs_attrs is not None:
                rs_attrs.append(nd_attrs_in)

        if effective_has_attrs:
            rs_outs, rs_vt_blks, rs_drv_blks = rs_mod.encode_cell_pack_rs(
                rs_inputs,
                die_bbox_dbu,
                chunk_span_dbu,
                pos_quantum_dbu,
                size_table_dbu,
                size_area_ratio,
                raster,
                compress_level,
                effective_has_kinds,
                eff_workers,
                rs_attrs,
                vt_raster_dims,
                vt_raster_dims,
            )
            for ch_name, bx, by, bw, bh, cbytes in rs_vt_blks:
                _stage_vt(ch_name, bx, by, bw, bh, cbytes)
            for ch_name, bx, by, bw, bh, cbytes in rs_drv_blks:
                _stage_drive(ch_name, bx, by, bw, bh, cbytes)
        else:
            rs_outs = rs_mod.encode_cell_pack_rs(
                rs_inputs,
                die_bbox_dbu,
                chunk_span_dbu,
                pos_quantum_dbu,
                size_table_dbu,
                size_area_ratio,
                raster,
                compress_level,
                effective_has_kinds,
                eff_workers,
            )
        for nd_id, cov_res, enc_chunks in rs_outs:
            if cov_res is not None:
                bx, by, bw, bh, cbytes = cov_res
                _stage_cov(nd_id, bx, by, bw, bh, cbytes)
            for cx, cy, cbytes, cnt, pin_res in enc_chunks:
                if pin_res is not None and pin_blocks_out is not None:
                    pin_blocks_out.append((nd_id, cx, cy, pin_res[0], pin_res[1], cnt))
                _stage_chunk(nd_id, cx, cy, cnt, cbytes)

    locs, part_bodies = pack_blocks_into_cdc_parts(
        pending_blocks,
        max_part_body_bytes=MAX_CELL_PACK_BODY_BYTES,
        max_parts=4096,
    )
    for (kind_tag, idx_id, cx, cy, cnt, (bx, by, bw, bh)), (pno, off, blen) in zip(pending_meta, locs):
        if kind_tag == 3:
            drive_blocks.append((idx_id, pno, off, blen, bx, by, bw, bh))
        elif kind_tag == 2:
            vt_blocks.append((idx_id, pno, off, blen, bx, by, bw, bh))
        elif kind_tag == 1:
            cov_blocks.append((idx_id, pno, off, blen, bx, by, bw, bh))
        else:
            chunk_entries.append((idx_id, cx, cy, pno, off, blen, cnt))

    built_parts: list[tuple[int, bytes, str]] = []
    part_refs: list[CellPackPartRef] = []
    for pno, pbuf in enumerate(part_bodies):
        frame = pack_frame(ARTIFACT_TYPE_PART, pbuf, format_version=fmt_version)
        digest_hex = sha256(frame).hexdigest()
        built_parts.append((pno, frame, digest_hex))
        part_refs.append(CellPackPartRef(part_no=pno, sha256=digest_hex, byte_length=len(frame)))

    vt_raster_obj = (
        CellPackVtRaster(raster=vt_raster_dims, pixel_um=vt_pixel_um, channels=vt_channels, blocks=vt_blocks)
        if vt_channels
        else None
    )
    drive_raster_obj = (
        CellPackDriveRaster(raster=vt_raster_dims, pixel_um=vt_pixel_um, channels=drive_channels, blocks=drive_blocks)
        if drive_channels
        else None
    )
    bytes_per_cell_raw = 7 if fmt_version >= 3 else 6
    index = CellPackIndex(
        format=CELL_PACK_FORMAT,
        format_version=fmt_version,
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        dbu=dbu,
        die_bbox_dbu=die_bbox_dbu,
        chunk_grid=chunk_grid,
        chunk_span_dbu=chunk_span_dbu,
        pos_quantum_dbu=pos_quantum_dbu,
        hier_separator=hier_separator,
        hier_depth=hier_depth,
        size_table_dbu=size_table_dbu,
        nodes=nodes,
        coverage=CellPackCoverage(raster=raster, pixel_um=pixel_um, blocks=cov_blocks),
        vt_raster=vt_raster_obj,
        drive_raster=drive_raster_obj,
        chunks=chunk_entries,
        parts=part_refs,
        totals=CellPackTotals(
            cell_count=total_cells,
            cell_area_um2=round(total_area_um2, 2),
            uncompressed_bytes=total_cells * bytes_per_cell_raw,
            ff_count=total_ff,
            lat_count=total_lat,
        ),
    )
    if explicit_pid is None:
        canonical = json.dumps(
            index.model_dump(mode="python"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        pid = str(UUID(bytes=sha256(b"design-atlas.cell-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    index_json = json.dumps(index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    index_body = compress_zlib_deterministic(index_json, compress_level)
    index_frame = pack_frame(ARTIFACT_TYPE_INDEX, index_body, format_version=fmt_version)
    return BuiltCellPack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )


def assemble_cell_pack_from_rust(
    rs_cp: dict[str, Any],
    *,
    fp_ver: str,
    design_name: str,
    dbu: int,
    die_bbox_dbu: tuple[int, int, int, int],
    hier_separator: str,
    hier_depth: int,
    design_stage: str | None = None,
    pack_id: str | None = None,
    compress_level: int = 6,
) -> BuiltCellPack:
    """Wrap pre-encoded Rust CDC `DAFPCELL` v2/v3 parts & metadata into a validated `BuiltCellPack`."""
    explicit_pid = (pack_id or "").strip() or None
    chunk_span_dbu, pos_quantum_dbu = compute_chunk_quantization(die_bbox_dbu)
    nodes = [
        CellPackNode(
            id=int(r[0]),
            parent=int(r[1]),
            name=str(r[2])[:256] or "(top)",
            path=str(r[3])[:512],
            depth=int(r[4]),
            cell_count=int(r[5]),
            cell_area_um2=round(float(r[6]), 2),
            ff_count=int(r[7]),
            lat_count=int(r[8]),
            ff_area_um2=round(float(r[9]), 2) if len(r) > 9 else None,
            lat_area_um2=round(float(r[10]), 2) if len(r) > 10 else None,
            clk_count=int(r[11]) if len(r) > 11 else None,
            clk_area_um2=round(float(r[12]), 2) if len(r) > 12 else None,
        )
        for r in rs_cp["nodes"]
    ]
    built_parts: list[tuple[int, bytes, str]] = [
        (int(pno), bytes(frame), str(digest)) for pno, frame, digest in rs_cp["parts"]
    ]
    part_refs = [
        CellPackPartRef(part_no=pno, sha256=digest, byte_length=len(frame))
        for pno, frame, digest in built_parts
    ]
    total_cells = int(rs_cp["total_cells"])
    raw_fmt = int(rs_cp.get("format_version") or 2)
    fmt_ver: Literal[1, 2, 3] = 3 if raw_fmt == 3 else (2 if raw_fmt == 2 else 1)
    rs_vr = rs_cp.get("vt_raster")
    vt_raster_obj = (
        CellPackVtRaster(
            raster=(int(rs_vr["raster"][0]), int(rs_vr["raster"][1])),
            pixel_um=float(rs_vr["pixel_um"]),
            channels=[str(c) for c in rs_vr["channels"]],  # type: ignore[misc]
            blocks=[tuple(int(v) for v in b) for b in rs_vr["blocks"]],  # type: ignore[misc]
        )
        if isinstance(rs_vr, dict) and rs_vr.get("channels")
        else None
    )
    rs_dr = rs_cp.get("drive_raster")
    drive_raster_obj = (
        CellPackDriveRaster(
            raster=(int(rs_dr["raster"][0]), int(rs_dr["raster"][1])),
            pixel_um=float(rs_dr["pixel_um"]),
            channels=[str(c) for c in rs_dr["channels"]],  # type: ignore[misc]
            blocks=[tuple(int(v) for v in b) for b in rs_dr["blocks"]],  # type: ignore[misc]
        )
        if isinstance(rs_dr, dict) and rs_dr.get("channels")
        else None
    )
    rs_kr = rs_cp.get("kind_raster")
    kind_raster_obj = (
        CellPackKindRaster(
            raster=(int(rs_kr["raster"][0]), int(rs_kr["raster"][1])),
            pixel_um=float(rs_kr["pixel_um"]),
            channels=[str(c) for c in rs_kr["channels"]],  # type: ignore[misc]
            blocks=[tuple(int(v) for v in b) for b in rs_kr["blocks"]],  # type: ignore[misc]
        )
        if isinstance(rs_kr, dict) and rs_kr.get("channels")
        else None
    )
    rs_kvr = rs_cp.get("kind_vt_raster")
    kind_vt_raster_obj = (
        CellPackKindVtRaster(
            raster=(int(rs_kvr["raster"][0]), int(rs_kvr["raster"][1])),
            pixel_um=float(rs_kvr["pixel_um"]),
            channels=[str(c) for c in rs_kvr["channels"]],  # type: ignore[misc]
            blocks=[tuple(int(v) for v in b) for b in rs_kvr["blocks"]],  # type: ignore[misc]
        )
        if isinstance(rs_kvr, dict) and rs_kvr.get("channels")
        else None
    )
    rs_kdr = rs_cp.get("kind_drive_raster")
    kind_drive_raster_obj = (
        CellPackKindDriveRaster(
            raster=(int(rs_kdr["raster"][0]), int(rs_kdr["raster"][1])),
            pixel_um=float(rs_kdr["pixel_um"]),
            channels=[str(c) for c in rs_kdr["channels"]],  # type: ignore[misc]
            blocks=[tuple(int(v) for v in b) for b in rs_kdr["blocks"]],  # type: ignore[misc]
        )
        if isinstance(rs_kdr, dict) and rs_kdr.get("channels")
        else None
    )
    index = CellPackIndex(
        format=CELL_PACK_FORMAT,
        format_version=fmt_ver,
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        dbu=max(1, int(dbu)),
        die_bbox_dbu=die_bbox_dbu,
        chunk_grid=(CHUNK_GRID_SIZE, CHUNK_GRID_SIZE),
        chunk_span_dbu=chunk_span_dbu,
        pos_quantum_dbu=pos_quantum_dbu,
        hier_separator=hier_separator,
        hier_depth=hier_depth,
        size_table_dbu=[(int(w), int(h)) for w, h in rs_cp["size_table_dbu"]],
        nodes=nodes,
        coverage=CellPackCoverage(
            raster=(int(rs_cp["raster"][0]), int(rs_cp["raster"][1])),
            pixel_um=float(rs_cp["pixel_um"]),
            blocks=[tuple(int(v) for v in b) for b in rs_cp["cov_blocks"]],  # type: ignore[misc]
        ),
        vt_raster=vt_raster_obj,
        drive_raster=drive_raster_obj,
        kind_raster=kind_raster_obj,
        kind_vt_raster=kind_vt_raster_obj,
        kind_drive_raster=kind_drive_raster_obj,
        chunks=[tuple(int(v) for v in ch) for ch in rs_cp["chunks"]],  # type: ignore[misc]
        parts=part_refs,
        totals=CellPackTotals(
            cell_count=total_cells,
            cell_area_um2=round(float(rs_cp["total_area"]), 2),
            uncompressed_bytes=total_cells * (7 if fmt_ver >= 3 else 6),
            ff_count=int(rs_cp["total_ff"]),
            lat_count=int(rs_cp["total_lat"]),
            ff_area_um2=round(float(rs_cp["total_ff_area"]), 2) if "total_ff_area" in rs_cp else None,
            lat_area_um2=round(float(rs_cp["total_lat_area"]), 2) if "total_lat_area" in rs_cp else None,
            clk_count=int(rs_cp["total_clk"]) if "total_clk" in rs_cp else None,
            clk_area_um2=round(float(rs_cp["total_clk_area"]), 2) if "total_clk_area" in rs_cp else None,
        ),
    )
    if explicit_pid is None:
        canonical = json.dumps(
            index.model_dump(mode="python"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        pid = str(UUID(bytes=sha256(b"design-atlas.cell-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    index_json = json.dumps(index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    index_body = compress_zlib_deterministic(index_json, compress_level)
    index_frame = pack_frame(ARTIFACT_TYPE_INDEX, index_body, format_version=fmt_ver)
    return BuiltCellPack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )
