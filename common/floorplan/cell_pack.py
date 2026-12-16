"""Std-cell placement pack (`DAFPCELL` v1/v2) codec & validator.

SECURITY CONTRACT (see docs/floorplan/STD_CELL_PLACEMENT_VIEW.md):
- Per std-cell stores ONLY quantized bbox position inside spatial chunk, exact DBU size index,
  hierarchy node id (upper hierarchy instance path up to `hier_depth`), and in v2 a 2-bit functional
  kind tag (`0=std`, `1=ff`, `2=lat`) packed into the top 2 bits of `u16 size_idx` (`size_idx & 0x3FFF`).
- NEVER stores std-cell master names, Vth/drive, nets, routing, vias, PG, or pins.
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
import multiprocessing as mp
import os
import sys
from typing import Any, Literal
from uuid import UUID
import zlib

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
from ._rust_accel import get_rust_accel

CELL_PACK_MAGIC = b"DAFPCELL"

CELL_PACK_FORMAT = "design-atlas.fp-cells"
CELL_PACK_FORMAT_VERSION = 2
CELL_PACK_SUPPORTED_VERSIONS: tuple[int, ...] = (1, 2)
ARTIFACT_TYPE_INDEX = 1
ARTIFACT_TYPE_PART = 2

CELL_PACK_SIZE_MASK = 0x3FFF  # 14-bit size_idx in v2 (max 16,383 unique cell sizes)
CELL_PACK_KIND_SHIFT = 14  # top 2 bits in v2 u16 size_idx: 0=std, 1=ff, 2=lat

MAX_CELL_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_CELL_PACK_BODY_BYTES = MAX_CELL_PACK_ARTIFACT_BYTES - CELL_PACK_HEADER_SIZE
MAX_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024  # 16 MiB zip-bomb guard
MAX_CHUNK_CELLS_PER_BLOCK = 250_000  # Ensures every single chunk block stays well under 3.5 MiB

CHUNK_GRID_SIZE = 64
MAX_HIER_NODES = 65_534
MAX_SIZE_TABLE = 65_535
MAX_SIZE_TABLE_V2 = CELL_PACK_SIZE_MASK
MAX_HIER_DEPTH = 8
MAX_NODE_DEPTH = 16
COVERAGE_LONG_SIDE = 1024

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

    @model_validator(mode="after")
    def _check_printable(self) -> "CellPackNode":
        if not _is_printable_text(self.name) or not _is_printable_text(self.path):
            raise ValueError("Node name and path must contain only printable characters.")
        return self


class CellPackCoverage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    raster: tuple[int, int]
    pixel_um: float = Field(gt=0)
    # [node_id, part_no, offset, length, bx, by, bw, bh]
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


class CellPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-cells"] = CELL_PACK_FORMAT
    format_version: Literal[1, 2] = 1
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
    # [node_id, cx, cy, part_no, offset, length, cell_count]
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
        if self.format_version == 2 and len(self.size_table_dbu) > MAX_SIZE_TABLE_V2:
            raise ValueError(f"v2 cell pack size_table_dbu exceeds {MAX_SIZE_TABLE_V2} entries.")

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
    # list of (part_no, frame_bytes, sha256_hex)
    parts: list[tuple[int, bytes, str]]


def compute_chunk_quantization(
    die_bbox_dbu: tuple[int, int, int, int],
    chunk_grid: tuple[int, int] = (CHUNK_GRID_SIZE, CHUNK_GRID_SIZE),
) -> tuple[tuple[int, int], int]:
    """Return (chunk_span_dbu, pos_quantum_dbu) for the given die_bbox_dbu and chunk grid."""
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


def encode_chunk_block(xs: array, ys: array, sids: array, *, compress_level: int = 6) -> bytes:
    """Sort SoA u16 arrays by (y_q, x_q) and zlib-compress into `[x_q[n], y_q[n], size_idx[n]]`."""
    n = len(xs)
    if n == 0:
        return b""
    if n > 1:
        # C-speed integer sort on packed (y_q << 32 | x_q << 16 | size_idx)
        packed = [(y << 32) | (x << 16) | s for x, y, s in zip(xs, ys, sids)]
        packed.sort()
        sx = array("H", ((v >> 16) & 0xFFFF for v in packed))
        sy = array("H", ((v >> 32) & 0xFFFF for v in packed))
        ss = array("H", (v & 0xFFFF for v in packed))
    else:
        sx = array("H", xs)
        sy = array("H", ys)
        ss = array("H", sids)
    if sys.byteorder != "little":
        sx.byteswap()
        sy.byteswap()
        ss.byteswap()
    raw = sx.tobytes() + sy.tobytes() + ss.tobytes()
    return compress_zlib_deterministic(raw, compress_level)


def encode_chunk_block_with_pins(
    xs: array,
    ys: array,
    sids: array,
    tids: array,
    orients: bytearray,
    *,
    compress_level: int = 6,
) -> tuple[bytes, bytes, int]:
    """Sort cell SoA arrays and companion `(template_id, orient)` arrays with one identical permutation.

    Primary key is `(y_q, x_q, size_idx)` (identical to `encode_chunk_block`), with `(template_id, orient)`
    as a deterministic tie-breaker so `DAFPCELL` and `DAFPPIN1` chunks stay 100% 1:1 aligned across workers.
    Returns `(cell_block_bytes, pin_block_bytes, pin_raw_byte_len)`.
    """
    from .pin_pack import encode_pin_chunk_block

    n = len(xs)
    if n == 0:
        return b"", b"", 0
    if n > 1:
        packed = [
            (y << 51) | (x << 35) | (s << 19) | (t << 3) | (o & 7)
            for x, y, s, t, o in zip(xs, ys, sids, tids, orients)
        ]
        packed.sort()
        sx = array("H", ((v >> 35) & 0xFFFF for v in packed))
        sy = array("H", ((v >> 51) & 0xFFFF for v in packed))
        ss = array("H", ((v >> 19) & 0xFFFF for v in packed))
        st = array("H", ((v >> 3) & 0xFFFF for v in packed))
        so = bytearray(v & 7 for v in packed)
    else:
        sx = array("H", xs)
        sy = array("H", ys)
        ss = array("H", sids)
        st = array("H", tids)
        so = bytearray(orients)
    if sys.byteorder != "little":
        sx.byteswap()
        sy.byteswap()
        ss.byteswap()
    cell_raw = sx.tobytes() + sy.tobytes() + ss.tobytes()
    cell_bytes = compress_zlib_deterministic(cell_raw, compress_level)
    pin_bytes, pin_raw_len = encode_pin_chunk_block(st, so, compress_level=compress_level)
    return cell_bytes, pin_bytes, pin_raw_len


def _compute_node_coverage_block(
    node_chunks: list[tuple[int, int, array, array, array]],
    *,
    die_bbox_dbu: tuple[int, int, int, int],
    chunk_span_dbu: tuple[int, int],
    pos_quantum_dbu: int,
    size_table_dbu: list[tuple[int, int]],
    size_area_ratio: list[float],
    raster: tuple[int, int],
    cov_buf: array,
    compress_level: int = 6,
    has_cell_kinds: bool = False,
) -> tuple[int, int, int, int, bytes] | None:
    """Compute cropped L0 coverage u8 raster block `(bx, by, bw, bh, zlib_bytes)` for one node."""
    rw, rh = raster
    x0, y0, x1, y1 = die_bbox_dbu
    die_w = max(x1 - x0, 1)
    die_h = max(y1 - y0, 1)
    pix_w = die_w / rw
    pix_h = die_h / rh
    inv_pix_w = rw / die_w
    inv_pix_h = rh / die_h
    pix_area = pix_w * pix_h
    span_x, span_y = chunk_span_dbu
    q = pos_quantum_dbu

    min_px = rw
    max_px = -1
    min_py = rh
    max_py = -1

    sid_mask = CELL_PACK_SIZE_MASK if has_cell_kinds else 0xFFFF
    touched: list[int] = []
    touched_app = touched.append
    for cx, cy, xs, ys, sids in node_chunks:
        base_x = cx * span_x
        base_y = cy * span_y
        for xq, yq, sid_raw in zip(xs, ys, sids):
            sid = sid_raw & sid_mask
            w_dbu, h_dbu = size_table_dbu[sid]
            lx = base_x + xq * q
            ly = base_y + yq * q
            if w_dbu <= pix_w and h_dbu <= pix_h:
                px = int((lx + (w_dbu >> 1)) * inv_pix_w)
                if px < 0:
                    px = 0
                elif px >= rw:
                    px = rw - 1
                py = int((ly + (h_dbu >> 1)) * inv_pix_h)
                if py < 0:
                    py = 0
                elif py >= rh:
                    py = rh - 1
                pidx = py * rw + px
                prev = cov_buf[pidx]
                if prev == 0.0:
                    touched_app(pidx)
                cov_buf[pidx] = prev + size_area_ratio[sid]
                if px < min_px:
                    min_px = px
                if px > max_px:
                    max_px = px
                if py < min_py:
                    min_py = py
                if py > max_py:
                    max_py = py
            else:
                rx = lx + w_dbu
                ty = ly + h_dbu
                px0 = max(0, min(rw - 1, int(lx * inv_pix_w)))
                px1 = max(0, min(rw - 1, int(rx * inv_pix_w)))
                py0 = max(0, min(rh - 1, int(ly * inv_pix_h)))
                py1 = max(0, min(rh - 1, int(ty * inv_pix_h)))
                for py in range(py0, py1 + 1):
                    py_lo = py * pix_h
                    oy = min(ty, py_lo + pix_h) - max(ly, py_lo)
                    if oy <= 0.0:
                        continue
                    row_off = py * rw
                    for px in range(px0, px1 + 1):
                        px_lo = px * pix_w
                        ox = min(rx, px_lo + pix_w) - max(lx, px_lo)
                        if ox > 0.0:
                            pidx = row_off + px
                            prev = cov_buf[pidx]
                            if prev == 0.0:
                                touched_app(pidx)
                            cov_buf[pidx] = prev + (ox * oy) / pix_area
                if px0 < min_px:
                    min_px = px0
                if px1 > max_px:
                    max_px = px1
                if py0 < min_py:
                    min_py = py0
                if py1 > max_py:
                    max_py = py1

    if max_px < min_px or max_py < min_py:
        return None

    bw = max_px - min_px + 1
    bh = max_py - min_py + 1
    out = bytearray(bw * bh)
    for pidx in touched:
        val = cov_buf[pidx]
        cov_buf[pidx] = 0.0
        if val > 0.0:
            py = pidx // rw
            px = pidx - py * rw
            iv = int(round(val * 255.0))
            out[(py - min_py) * bw + (px - min_px)] = 255 if iv > 255 else (1 if iv < 1 else iv)

    return (min_px, min_py, bw, bh, compress_zlib_deterministic(bytes(out), compress_level))


_FORK_CELL_PACK_CTX: dict[str, Any] = {}


def _encode_cell_pack_task(task: tuple[int, int]) -> Any:
    kind, idx = task
    ctx = _FORK_CELL_PACK_CTX
    if kind == 0:
        # Coverage block for one node_id
        nd_id = idx
        n_chunks = ctx["by_node"][nd_id]
        rw, rh = ctx["raster"]
        cov_buf = array("f", [0.0]) * (rw * rh)
        cov_res = _compute_node_coverage_block(
            n_chunks,
            die_bbox_dbu=ctx["die_bbox_dbu"],
            chunk_span_dbu=ctx["chunk_span_dbu"],
            pos_quantum_dbu=ctx["pos_quantum_dbu"],
            size_table_dbu=ctx["size_table_dbu"],
            size_area_ratio=ctx["size_area_ratio"],
            raster=ctx["raster"],
            cov_buf=cov_buf,
            compress_level=ctx["compress_level"],
            has_cell_kinds=ctx["effective_has_kinds"],
        )
        return (0, nd_id, cov_res)

    # Chunk batch encoding (cell + optional pin blocks)
    batch = ctx["chunk_batches"][idx]
    pin_chunks_by_key = ctx["pin_chunks_by_key"]
    compress_level = ctx["compress_level"]
    out_items: list[tuple[int, int, int, bytes, int, tuple[bytes, int] | None]] = []
    out_app = out_items.append
    for nd_id, cx, cy, xs, ys, sids in batch:
        n = len(xs)
        pin_pair = pin_chunks_by_key.get((nd_id, cx, cy)) if pin_chunks_by_key is not None else None
        if n <= MAX_CHUNK_CELLS_PER_BLOCK:
            if pin_pair is not None:
                cbytes, pbytes, praw_len = encode_chunk_block_with_pins(
                    xs, ys, sids, pin_pair[0], pin_pair[1], compress_level=compress_level
                )
                out_app((nd_id, cx, cy, cbytes, n, (pbytes, praw_len)))
            else:
                cbytes = encode_chunk_block(xs, ys, sids, compress_level=compress_level)
                out_app((nd_id, cx, cy, cbytes, n, None))
        else:
            for start in range(0, n, MAX_CHUNK_CELLS_PER_BLOCK):
                end = min(n, start + MAX_CHUNK_CELLS_PER_BLOCK)
                if pin_pair is not None:
                    cbytes, pbytes, praw_len = encode_chunk_block_with_pins(
                        xs[start:end],
                        ys[start:end],
                        sids[start:end],
                        pin_pair[0][start:end],
                        pin_pair[1][start:end],
                        compress_level=compress_level,
                    )
                    out_app((nd_id, cx, cy, cbytes, end - start, (pbytes, praw_len)))
                else:
                    cbytes = encode_chunk_block(
                        xs[start:end], ys[start:end], sids[start:end], compress_level=compress_level
                    )
                    out_app((nd_id, cx, cy, cbytes, end - start, None))
    return (1, idx, out_items)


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
    pin_chunks_by_key: dict[tuple[int, int, int], tuple[array, bytearray]] | None = None,
    pin_blocks_out: list[tuple[int, int, int, bytes, int, int]] | None = None,
    workers: int | None = None,
) -> BuiltCellPack:
    """Assemble validated `DAFPCELL` v1/v2 index + data part artifacts (each <= 3.5 MiB).

    Blocks inside data parts are strictly ordered by `(node_id, kind: coverage -> chunk, cy, cx)`
    so selecting a single instance downloads the minimum number of data parts.
    When `has_cell_kinds=True` and `len(size_table_dbu) <= 16_383`, emits `format_version=2` with
    2-bit `cell_kind` (`0=std`, `1=ff`, `2=lat`) packed in the top 2 bits of `u16 size_idx`.
    """
    explicit_pid = (pack_id or "").strip() or None
    effective_has_kinds = bool(has_cell_kinds and len(size_table_dbu) <= MAX_SIZE_TABLE_V2)
    fmt_version: Literal[1, 2] = 2 if effective_has_kinds else 1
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
    pix_w_dbu = die_w_dbu / rw
    pix_h_dbu = die_h_dbu / rh
    pix_area_dbu2 = max(pix_w_dbu * pix_h_dbu, 1.0)
    pixel_um = round(max(pix_w_dbu, pix_h_dbu) / dbu, 4)
    size_area_ratio = [(w * h) / pix_area_dbu2 for w, h in size_table_dbu]

    # Group chunks by node_id ordered by (cy, cx)
    by_node: dict[int, list[tuple[int, int, array, array, array]]] = {}
    for (nid, cx, cy), (xs, ys, sids) in chunks_by_key.items():
        if len(xs) > 0:
            by_node.setdefault(nid, []).append((cx, cy, xs, ys, sids))
    for lst in by_node.values():
        lst.sort(key=lambda item: (item[1], item[0]))

    node_path_by_id = {nd.id: nd.path for nd in nodes}
    # Collect `(group_key, block_key, comp_bytes)` + metadata, then pack into ECO-stable CDC CAS parts
    pending_blocks: list[tuple[str, str, bytes]] = []
    pending_meta: list[tuple[bool, int, int, int, int, tuple[int, int, int, int]]] = []

    def _stage_cov(nd_id: int, bx: int, by: int, bw: int, bh: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        npath = node_path_by_id.get(nd_id, str(nd_id))
        pending_blocks.append((npath, f"{npath}:cov", cbytes))
        pending_meta.append((True, nd_id, 0, 0, 0, (bx, by, bw, bh)))

    def _stage_chunk(nd_id: int, cx: int, cy: int, cnt: int, cbytes: bytes) -> None:
        if len(cbytes) > MAX_CELL_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell pack block ({len(cbytes)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        npath = node_path_by_id.get(nd_id, str(nd_id))
        pending_blocks.append((npath, f"{npath}:{cx}:{cy}", cbytes))
        pending_meta.append((False, nd_id, cx, cy, cnt, (0, 0, 0, 0)))

    cov_blocks: list[tuple[int, int, int, int, int, int, int, int]] = []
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
    rs_mod = get_rust_accel()
    if rs_mod is not None and active_node_ids:
        need_swap = sys.byteorder != "little"

        def _u16_le_bytes(arr: array) -> bytes:
            if not need_swap:
                return arr.tobytes()
            cp = array("H", arr)
            cp.byteswap()
            return cp.tobytes()

        rs_inputs = []
        want_pins = pin_chunks_by_key is not None and pin_blocks_out is not None
        for nd_id in active_node_ids:
            nd_chunks_in = []
            for cx, cy, xs, ys, sids in by_node[nd_id]:
                pin_pair = pin_chunks_by_key.get((nd_id, cx, cy)) if want_pins else None  # type: ignore[union-attr]
                pin_in = (_u16_le_bytes(pin_pair[0]), bytes(pin_pair[1])) if pin_pair is not None else None
                nd_chunks_in.append((cx, cy, _u16_le_bytes(xs), _u16_le_bytes(ys), _u16_le_bytes(sids), pin_in))
            rs_inputs.append((nd_id, nd_chunks_in))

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
    else:
        can_fork = (
            eff_workers >= 2
            and total_cells >= 20_000
            and sys.platform.startswith("linux")
            and "fork" in mp.get_all_start_methods()
        )
        if can_fork and active_node_ids:
            flat_chunks: list[tuple[int, int, int, array, array, array]] = []
            for nd_id in active_node_ids:
                for cx, cy, xs, ys, sids in by_node[nd_id]:
                    flat_chunks.append((nd_id, cx, cy, xs, ys, sids))
            n_batches = min(max(eff_workers * 4, 8), max(1, len(flat_chunks)))
            bstep = max(1, (len(flat_chunks) + n_batches - 1) // n_batches)
            chunk_batches = [flat_chunks[i : i + bstep] for i in range(0, len(flat_chunks), bstep)]

            tasks: list[tuple[int, int]] = [(0, nd_id) for nd_id in active_node_ids]
            tasks.extend((1, bi) for bi in range(len(chunk_batches)))

            _FORK_CELL_PACK_CTX.clear()
            _FORK_CELL_PACK_CTX.update(
                by_node=by_node,
                chunk_batches=chunk_batches,
                pin_chunks_by_key=pin_chunks_by_key if pin_blocks_out is not None else None,
                die_bbox_dbu=die_bbox_dbu,
                chunk_span_dbu=chunk_span_dbu,
                pos_quantum_dbu=pos_quantum_dbu,
                size_table_dbu=size_table_dbu,
                size_area_ratio=size_area_ratio,
                raster=raster,
                compress_level=compress_level,
                effective_has_kinds=effective_has_kinds,
            )
            try:
                with mp.get_context("fork").Pool(processes=min(eff_workers, len(tasks))) as pool:
                    task_results = pool.map(_encode_cell_pack_task, tasks)
            finally:
                _FORK_CELL_PACK_CTX.clear()

            cov_by_node: dict[int, tuple[int, int, int, int, bytes] | None] = {}
            encoded_by_node: dict[int, list[tuple[int, int, bytes, int, tuple[bytes, int] | None]]] = {}
            for res in task_results:
                if res[0] == 0:
                    cov_by_node[res[1]] = res[2]
                else:
                    for nd_id, cx, cy, cbytes, cnt, pin_res in res[2]:
                        encoded_by_node.setdefault(nd_id, []).append((cx, cy, cbytes, cnt, pin_res))

            for nd_id in active_node_ids:
                cov_res = cov_by_node.get(nd_id)
                if cov_res is not None:
                    bx, by, bw, bh, cbytes = cov_res
                    _stage_cov(nd_id, bx, by, bw, bh, cbytes)
                for cx, cy, cbytes, cnt, pin_res in encoded_by_node.get(nd_id, ()):
                    if pin_res is not None and pin_blocks_out is not None:
                        pin_blocks_out.append((nd_id, cx, cy, pin_res[0], pin_res[1], cnt))
                    _stage_chunk(nd_id, cx, cy, cnt, cbytes)
        else:
            cov_buf = array("f", [0.0]) * (rw * rh)
            for nd_id in active_node_ids:
                n_chunks = by_node[nd_id]
                cov_res = _compute_node_coverage_block(
                    n_chunks,
                    die_bbox_dbu=die_bbox_dbu,
                    chunk_span_dbu=chunk_span_dbu,
                    pos_quantum_dbu=pos_quantum_dbu,
                    size_table_dbu=size_table_dbu,
                    size_area_ratio=size_area_ratio,
                    raster=raster,
                    cov_buf=cov_buf,
                    compress_level=compress_level,
                    has_cell_kinds=effective_has_kinds,
                )
                if cov_res is not None:
                    bx, by, bw, bh, cbytes = cov_res
                    _stage_cov(nd_id, bx, by, bw, bh, cbytes)

                for cx, cy, xs, ys, sids in n_chunks:
                    n = len(xs)
                    pin_pair = pin_chunks_by_key.get((nd_id, cx, cy)) if (pin_chunks_by_key is not None and pin_blocks_out is not None) else None
                    if n <= MAX_CHUNK_CELLS_PER_BLOCK:
                        if pin_pair is not None:
                            cbytes, pbytes, praw_len = encode_chunk_block_with_pins(
                                xs, ys, sids, pin_pair[0], pin_pair[1], compress_level=compress_level
                            )
                            pin_blocks_out.append((nd_id, cx, cy, pbytes, praw_len, n))  # type: ignore[union-attr]
                        else:
                            cbytes = encode_chunk_block(xs, ys, sids, compress_level=compress_level)
                        _stage_chunk(nd_id, cx, cy, n, cbytes)
                    else:
                        for start in range(0, n, MAX_CHUNK_CELLS_PER_BLOCK):
                            end = min(n, start + MAX_CHUNK_CELLS_PER_BLOCK)
                            if pin_pair is not None:
                                cbytes, pbytes, praw_len = encode_chunk_block_with_pins(
                                    xs[start:end],
                                    ys[start:end],
                                    sids[start:end],
                                    pin_pair[0][start:end],
                                    pin_pair[1][start:end],
                                    compress_level=compress_level,
                                )
                                pin_blocks_out.append((nd_id, cx, cy, pbytes, praw_len, end - start))  # type: ignore[union-attr]
                            else:
                                cbytes = encode_chunk_block(xs[start:end], ys[start:end], sids[start:end], compress_level=compress_level)
                            _stage_chunk(nd_id, cx, cy, end - start, cbytes)

    locs, part_bodies = pack_blocks_into_cdc_parts(
        pending_blocks,
        max_part_body_bytes=MAX_CELL_PACK_BODY_BYTES,
        max_parts=4096,
    )
    for (is_cov, nd_id, cx, cy, cnt, (bx, by, bw, bh)), (pno, off, blen) in zip(pending_meta, locs):
        if is_cov:
            cov_blocks.append((nd_id, pno, off, blen, bx, by, bw, bh))
        else:
            chunk_entries.append((nd_id, cx, cy, pno, off, blen, cnt))

    built_parts: list[tuple[int, bytes, str]] = []
    part_refs: list[CellPackPartRef] = []
    for pno, pbuf in enumerate(part_bodies):
        frame = pack_frame(ARTIFACT_TYPE_PART, pbuf, format_version=fmt_version)
        digest_hex = sha256(frame).hexdigest()
        built_parts.append((pno, frame, digest_hex))
        part_refs.append(CellPackPartRef(part_no=pno, sha256=digest_hex, byte_length=len(frame)))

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
        chunks=chunk_entries,
        parts=part_refs,
        totals=CellPackTotals(
            cell_count=total_cells,
            cell_area_um2=round(total_area_um2, 2),
            uncompressed_bytes=total_cells * 6,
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
    index_body = zlib.compress(index_json, level=compress_level)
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
    """Wrap pre-encoded Rust CDC `DAFPCELL` v2 parts & metadata into a validated `BuiltCellPack`."""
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
    index = CellPackIndex(
        format=CELL_PACK_FORMAT,
        format_version=2,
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
        chunks=[tuple(int(v) for v in ch) for ch in rs_cp["chunks"]],  # type: ignore[misc]
        parts=part_refs,
        totals=CellPackTotals(
            cell_count=total_cells,
            cell_area_um2=round(float(rs_cp["total_area"]), 2),
            uncompressed_bytes=total_cells * 6,
            ff_count=int(rs_cp["total_ff"]),
            lat_count=int(rs_cp["total_lat"]),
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
    index_body = zlib.compress(index_json, level=compress_level)
    index_frame = pack_frame(ARTIFACT_TYPE_INDEX, index_body, format_version=2)
    return BuiltCellPack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )
