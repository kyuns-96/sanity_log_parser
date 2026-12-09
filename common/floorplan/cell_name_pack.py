"""Std-cell instance name, coordinate, and functional-kind (`STD`/`FF`/`LAT`) pack (`DAFPNAME` v1).

DATA & SECURITY BOUNDARY (approved 2026-12-03):
- Stores ONLY std-cell instance hierarchy path (`parent_path` + `leaf_name`), quantized die coordinates
  (`u16 x_q`, `u16 y_q`), and 2-bit functional cell kind (`0=std`, `1=ff`, `2=lat`).
- NEVER stores library master names, Vth/drive strength, nets/connectivity, pin names, routing,
  vias, PG (`SPECIALNETS`), orient, timing/power numbers, or raw DEF/LEF text.
- Blocks are sorted lexicographically by `(parent_path, leaf_name)` and front-coded + zlib-compressed
  into <= 32,768-cell blocks packed inside <= 3.5 MiB artifacts so browsers perform on-demand
  HTTP slice/Range lookups with zero server-side decompression overhead and bounded client RAM.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
"""
from __future__ import annotations

from array import array
from collections import deque
from dataclasses import dataclass
from hashlib import sha256
import json
import multiprocessing as mp
import os
import struct
import sys
from typing import Any, Iterable, Literal
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._rust_accel import get_rust_accel
from .classifier import CELL_KIND_FF, CELL_KIND_LAT, CELL_KIND_STD
from .cts_pack import dequantize_coord_u16, quantize_coord_u16

CELL_NAME_PACK_MAGIC = b"DAFPNAME"
CELL_NAME_PACK_HEADER = struct.Struct("<8sHHI")  # magic(8), format_version(u16), artifact_type(u16), body_length(u32)
CELL_NAME_PACK_HEADER_SIZE = CELL_NAME_PACK_HEADER.size  # 16 bytes
CELL_NAME_BLOCK_HEADER = struct.Struct("<III")  # n_cells(u32), n_parents(u32), flags(u32)

CELL_NAME_PACK_FORMAT = "design-atlas.fp-cell-names"
CELL_NAME_PACK_FORMAT_VERSION = 1
CELL_NAME_ARTIFACT_TYPE_INDEX = 1
CELL_NAME_ARTIFACT_TYPE_PART = 2

MAX_CELL_NAME_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB (fits di_design_artifact & 4 MiB temp fallback)
MAX_CELL_NAME_PACK_BODY_BYTES = MAX_CELL_NAME_PACK_ARTIFACT_BYTES - CELL_NAME_PACK_HEADER_SIZE
MAX_CELL_NAME_INDEX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024  # 32 MiB zip-bomb guard
MAX_CELL_NAME_BLOCK_UNCOMPRESSED_BYTES = 16 * 1024 * 1024  # 16 MiB per-block inflate guard

MAX_CELLS_PER_NAME_BLOCK = 32_768
MAX_PARENTS_PER_NAME_BLOCK = 4_096
TARGET_RAW_BYTES_PER_NAME_BLOCK = 2 * 1024 * 1024  # Flush block early if long names exceed 2 MiB raw


def _is_printable_text(value: str) -> bool:
    return all(ord(ch) >= 32 and ord(ch) != 127 for ch in value)


def _arr_to_le_bytes(arr: array) -> bytes:
    if sys.byteorder != "little" and arr.itemsize > 1:
        cp = array(arr.typecode, arr)
        cp.byteswap()
        return cp.tobytes()
    return arr.tobytes()


class CellNameBlockRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    offset: int = Field(ge=0)
    length: int = Field(gt=0)
    cell_count: int = Field(gt=0)
    ff_count: int = Field(ge=0)
    lat_count: int = Field(ge=0)
    first_parent: str = Field(max_length=1024)
    first_leaf: str = Field(min_length=1, max_length=1024)
    last_parent: str = Field(max_length=1024)
    last_leaf: str = Field(min_length=1, max_length=1024)
    bbox_q: tuple[int, int, int, int]  # (min_x_q, min_y_q, max_x_q, max_y_q)

    @model_validator(mode="after")
    def _validate_block(self) -> "CellNameBlockRef":
        if (
            not _is_printable_text(self.first_parent)
            or not _is_printable_text(self.first_leaf)
            or not _is_printable_text(self.last_parent)
            or not _is_printable_text(self.last_leaf)
        ):
            raise ValueError("Cell name block boundary strings must be printable.")
        if self.ff_count + self.lat_count > self.cell_count:
            raise ValueError("ff_count + lat_count cannot exceed cell_count.")
        if (self.first_parent, self.first_leaf) > (self.last_parent, self.last_leaf):
            raise ValueError("Cell name block key range is inverted.")
        x0, y0, x1, y1 = self.bbox_q
        if not (0 <= x0 <= x1 <= 65535 and 0 <= y0 <= y1 <= 65535):
            raise ValueError("Cell name block bbox_q out of u16 bounds.")
        return self


class CellNamePartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=CELL_NAME_PACK_HEADER_SIZE, le=MAX_CELL_NAME_PACK_ARTIFACT_BYTES)


class CellNamePackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cell_count: int = Field(ge=0)
    ff_count: int = Field(ge=0)
    lat_count: int = Field(ge=0)
    std_count: int = Field(ge=0)
    parent_count: int = Field(ge=0)
    block_count: int = Field(ge=0)
    uncompressed_bytes: int = Field(ge=0)


class CellNamePackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-cell-names"] = CELL_NAME_PACK_FORMAT
    format_version: Literal[1] = CELL_NAME_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    hier_separator: str = Field(min_length=1, max_length=4)
    die_bbox_um: tuple[float, float, float, float]
    blocks: list[CellNameBlockRef] = Field(default_factory=list, max_length=65_535)
    parts: list[CellNamePartRef] = Field(default_factory=list, max_length=4_096)
    totals: CellNamePackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "CellNamePackIndex":
        if not _is_printable_text(self.fp_ver) or not _is_printable_text(self.design_name):
            raise ValueError("fp_ver and design_name must contain only printable characters.")
        if self.design_stage is not None and not _is_printable_text(self.design_stage):
            raise ValueError("design_stage must contain only printable characters.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - CELL_NAME_PACK_HEADER_SIZE
        prev_last: tuple[str, str] | None = None
        for blk in self.blocks:
            if blk.part_no not in part_limits:
                raise ValueError(f"block references unknown part_no {blk.part_no}.")
            if blk.offset + blk.length > part_limits[blk.part_no]:
                raise ValueError(f"block slice [{blk.offset}:{blk.offset + blk.length}] exceeds part {blk.part_no}.")
            cur_first = (blk.first_parent, blk.first_leaf)
            if prev_last is not None and cur_first < prev_last:
                raise ValueError("Cell name pack blocks must be sorted by (parent, leaf).")
            prev_last = (blk.last_parent, blk.last_leaf)
        if self.totals.ff_count + self.totals.lat_count + self.totals.std_count != self.totals.cell_count:
            raise ValueError("totals kind counts must sum to cell_count.")
        return self


@dataclass(slots=True)
class BuiltCellNamePack:
    index: CellNamePackIndex
    index_bytes: bytes
    index_sha256: str
    # list of (part_no, frame_bytes, sha256_hex)
    parts: list[tuple[int, bytes, str]]

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(pb) for _, pb, _ in self.parts)


@dataclass(slots=True)
class DecodedCellNameBlock:
    parents: list[str]
    parent_counts: list[int]
    leaves: list[str]
    x_q: array
    y_q: array
    kinds: bytearray  # 1 byte per cell (0=std, 1=ff, 2=lat)


def pack_cell_name_frame(artifact_type: int, body: bytes) -> bytes:
    if artifact_type not in (CELL_NAME_ARTIFACT_TYPE_INDEX, CELL_NAME_ARTIFACT_TYPE_PART):
        raise ValueError(f"Unsupported cell name pack artifact_type: {artifact_type}")
    frame = CELL_NAME_PACK_HEADER.pack(CELL_NAME_PACK_MAGIC, CELL_NAME_PACK_FORMAT_VERSION, artifact_type, len(body)) + body
    if len(frame) > MAX_CELL_NAME_PACK_ARTIFACT_BYTES:
        raise DomainError(
            f"Cell name pack artifact exceeds 3.5 MiB limit ({len(frame)} bytes).",
            code="file_too_large",
            status_code=413,
        )
    return frame


def unpack_cell_name_frame(data: bytes) -> tuple[int, int, bytes]:
    if not data or len(data) < CELL_NAME_PACK_HEADER_SIZE:
        raise DomainError("Cell name pack artifact is truncated.", code="invalid_cell_name_pack", status_code=422)
    if len(data) > MAX_CELL_NAME_PACK_ARTIFACT_BYTES:
        raise DomainError("Cell name pack artifact exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
    magic, version, artifact_type, body_len = CELL_NAME_PACK_HEADER.unpack_from(data, 0)
    if magic != CELL_NAME_PACK_MAGIC:
        raise DomainError("Invalid cell name pack magic header.", code="invalid_cell_name_pack", status_code=422)
    if version != CELL_NAME_PACK_FORMAT_VERSION:
        raise DomainError(
            f"Unsupported cell name pack format_version={version}.",
            code="invalid_cell_name_pack",
            status_code=422,
        )
    if artifact_type not in (CELL_NAME_ARTIFACT_TYPE_INDEX, CELL_NAME_ARTIFACT_TYPE_PART):
        raise DomainError(
            f"Invalid cell name pack artifact_type={artifact_type}.",
            code="invalid_cell_name_pack",
            status_code=422,
        )
    if body_len != len(data) - CELL_NAME_PACK_HEADER_SIZE:
        raise DomainError("Cell name pack body_length header mismatch.", code="invalid_cell_name_pack", status_code=422)
    return version, artifact_type, data[CELL_NAME_PACK_HEADER_SIZE:]


def _bounded_inflate(compressed: bytes, max_bytes: int) -> bytes:
    dobj = zlib.decompressobj()
    try:
        out = dobj.decompress(compressed, max_bytes + 1)
        if len(out) > max_bytes or dobj.unconsumed_tail:
            raise DomainError("Cell name pack compressed payload exceeds safety limit.", code="file_too_large", status_code=413)
        tail = dobj.flush(max_bytes - len(out) + 1)
        if len(out) + len(tail) > max_bytes:
            raise DomainError("Cell name pack compressed payload exceeds safety limit.", code="file_too_large", status_code=413)
        return out + tail
    except zlib.error as exc:
        raise DomainError("Cell name pack zlib stream is corrupt.", code="invalid_cell_name_pack", status_code=422) from exc


def decode_cell_name_index_artifact(data: bytes) -> CellNamePackIndex:
    _, artifact_type, body = unpack_cell_name_frame(data)
    if artifact_type != CELL_NAME_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected cell name pack index artifact (artifact_type=1).", code="invalid_cell_name_pack", status_code=422)
    raw_json = _bounded_inflate(body, MAX_CELL_NAME_INDEX_UNCOMPRESSED_BYTES)
    try:
        parsed = json.loads(raw_json.decode("utf-8"))
        return CellNamePackIndex.model_validate(parsed)
    except Exception as exc:
        raise DomainError(f"Cell name pack index schema validation failed: {exc}", code="invalid_cell_name_pack", status_code=422) from exc


def _common_prefix_len(a: bytes, b: bytes, max_len: int) -> int:
    lim = min(len(a), len(b), max_len)
    i = 0
    while i < lim and a[i] == b[i]:
        i += 1
    return i


def encode_cell_name_block(
    parent_runs: list[tuple[str, list[bytes], array, array, bytearray]],
    *,
    compress_level: int = 6,
) -> tuple[bytes, int, int, int, int, tuple[int, int, int, int]]:
    """Encode sorted `(parent_path, leaves_utf8, xs_u16, ys_u16, kinds_u8)` runs into a zlib block.

    Returns `(compressed_bytes, raw_bytes_len, n_cells, ff_count, lat_count, bbox_q)`.
    """
    n_parents = len(parent_runs)
    n_cells = sum(len(leaves) for _, leaves, _, _, _ in parent_runs)
    if n_cells == 0 or n_parents == 0:
        raise ValueError("Cannot encode an empty cell name block.")

    p_buf = bytearray()
    prev_p = b""
    counts = array("I")
    leaf_buf = bytearray()
    all_xs = array("H")
    all_ys = array("H")
    kind_packed = bytearray((n_cells + 3) // 4)

    min_x = 65535
    min_y = 65535
    max_x = 0
    max_y = 0
    ff_count = 0
    lat_count = 0
    cell_idx = 0
    pack_uu = struct.Struct("<HH").pack
    pack_bu = struct.Struct("<BH").pack

    for p_str, leaves_b, xs, ys, kinds in parent_runs:
        p_b = p_str.encode("utf-8")
        if len(p_b) > 65535:
            p_b = p_b[:65535]
        lcp_p = _common_prefix_len(prev_p, p_b, 65535)
        suf_p = p_b[lcp_p:]
        p_buf.extend(pack_uu(lcp_p, len(suf_p)))
        p_buf.extend(suf_p)
        prev_p = p_b

        cnt = len(leaves_b)
        counts.append(cnt)
        all_xs.extend(xs)
        all_ys.extend(ys)
        lx_min = min(xs)
        lx_max = max(xs)
        ly_min = min(ys)
        ly_max = max(ys)
        if lx_min < min_x:
            min_x = lx_min
        if lx_max > max_x:
            max_x = lx_max
        if ly_min < min_y:
            min_y = ly_min
        if ly_max > max_y:
            max_y = ly_max

        prev_l = b""
        for i in range(cnt):
            lb = leaves_b[i]
            if len(lb) > 65535:
                lb = lb[:65535]
            lcp_l = _common_prefix_len(prev_l, lb, 255)
            suf_l = lb[lcp_l:]
            leaf_buf.extend(pack_bu(lcp_l, len(suf_l)))
            leaf_buf.extend(suf_l)
            prev_l = lb

            kv = kinds[i] & 3
            if kv:
                if kv == CELL_KIND_FF:
                    ff_count += 1
                elif kv == CELL_KIND_LAT:
                    lat_count += 1
                kind_packed[cell_idx >> 2] |= kv << ((cell_idx & 3) * 2)
            cell_idx += 1

    raw = b"".join([
        CELL_NAME_BLOCK_HEADER.pack(n_cells, n_parents, 0),
        bytes(p_buf),
        _arr_to_le_bytes(counts),
        bytes(leaf_buf),
        _arr_to_le_bytes(all_xs),
        _arr_to_le_bytes(all_ys),
        bytes(kind_packed),
    ])
    return zlib.compress(raw, level=compress_level), len(raw), n_cells, ff_count, lat_count, (min_x, min_y, max_x, max_y)


def decode_cell_name_block(compressed: bytes) -> DecodedCellNameBlock:
    """Decode one compressed `DAFPNAME` v1 block back into parents, counts, leaves, coords, and cell kinds."""
    raw = _bounded_inflate(compressed, MAX_CELL_NAME_BLOCK_UNCOMPRESSED_BYTES)
    if len(raw) < CELL_NAME_BLOCK_HEADER.size:
        raise DomainError("Cell name block header is truncated.", code="invalid_cell_name_pack", status_code=422)
    mv = memoryview(raw)
    n_cells, n_parents, _ = CELL_NAME_BLOCK_HEADER.unpack_from(mv, 0)
    off = CELL_NAME_BLOCK_HEADER.size

    parents: list[str] = []
    prev_p = b""
    for _ in range(n_parents):
        lcp_p, suf_len = struct.unpack_from("<HH", mv, off)
        off += 4
        suf_p = bytes(mv[off : off + suf_len])
        off += suf_len
        cur_p = prev_p[:lcp_p] + suf_p
        parents.append(cur_p.decode("utf-8", "replace"))
        prev_p = cur_p

    counts = array("I")
    cnt_bytes = n_parents * 4
    counts.frombytes(mv[off : off + cnt_bytes])
    if sys.byteorder != "little":
        counts.byteswap()
    off += cnt_bytes
    parent_counts = list(counts)

    leaves: list[str] = []
    for cnt in parent_counts:
        prev_l = b""
        for _ in range(cnt):
            lcp_l, suf_len = struct.unpack_from("<BH", mv, off)
            off += 3
            suf_l = bytes(mv[off : off + suf_len])
            off += suf_len
            cur_l = prev_l[:lcp_l] + suf_l
            leaves.append(cur_l.decode("utf-8", "replace"))
            prev_l = cur_l

    coord_bytes = n_cells * 2
    xs = array("H")
    xs.frombytes(mv[off : off + coord_bytes])
    off += coord_bytes
    ys = array("H")
    ys.frombytes(mv[off : off + coord_bytes])
    off += coord_bytes
    if sys.byteorder != "little":
        xs.byteswap()
        ys.byteswap()

    kind_len = (n_cells + 3) // 4
    kind_packed = mv[off : off + kind_len]
    kinds = bytearray(n_cells)
    for i in range(n_cells):
        kinds[i] = (kind_packed[i >> 2] >> ((i & 3) * 2)) & 3

    return DecodedCellNameBlock(
        parents=parents,
        parent_counts=parent_counts,
        leaves=leaves,
        x_q=xs,
        y_q=ys,
        kinds=kinds,
    )


def _fork_encode_name_block(
    args: tuple[list[tuple[str, list[bytes], array, array, bytearray]], int],
) -> tuple[bytes, int, int, int, int, tuple[int, int, int, int]]:
    runs, compress_level = args
    return encode_cell_name_block(runs, compress_level=compress_level)


def build_cell_name_pack_from_parent_stream(
    *,
    fp_ver: str,
    design_name: str,
    hier_separator: str,
    die_bbox_um: tuple[float, float, float, float],
    sorted_parent_runs: Iterable[tuple[str, list[bytes], array, array, bytearray]],
    design_stage: str | None = None,
    pack_id: str | None = None,
    compress_level: int = 6,
    workers: int | None = None,
) -> BuiltCellNamePack | None:
    """Stream sorted `(parent_path, sorted_leaves_utf8, xs_u16, ys_u16, kinds_u8)` into `DAFPNAME` v1 artifacts.

    Memory-bounded: flushes & zlib-compresses blocks as soon as cell count, parent count, or raw byte target is hit.
    """
    explicit_pid = (pack_id or "").strip() or None
    part_buffers: list[bytearray] = []
    cur_part = bytearray()
    block_refs: list[CellNameBlockRef] = []

    pending_runs: list[tuple[str, list[bytes], array, array, bytearray]] = []
    pending_cells = 0
    pending_raw_est = 0

    total_cells = 0
    total_ff = 0
    total_lat = 0
    total_parents = 0
    total_uncompressed = 0

    def _append_to_parts(comp_bytes: bytes) -> tuple[int, int, int]:
        nonlocal cur_part
        blen = len(comp_bytes)
        if blen > MAX_CELL_NAME_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell name block ({blen} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        if cur_part and len(cur_part) + blen > MAX_CELL_NAME_PACK_BODY_BYTES:
            part_buffers.append(cur_part)
            cur_part = bytearray()
        pno = len(part_buffers)
        off = len(cur_part)
        cur_part.extend(comp_bytes)
        return pno, off, blen

    eff_workers = min(workers or (os.cpu_count() or 1), 16)
    rs_mod = get_rust_accel()
    use_fork = (
        rs_mod is None
        and eff_workers >= 2
        and sys.platform.startswith("linux")
        and "fork" in mp.get_all_start_methods()
    )
    enc_pool: Any = None
    in_flight: deque[tuple[Any, str, str, str, str]] = deque()
    max_inflight = max(2, eff_workers * 2)
    rs_batch: list[tuple[list[tuple[str, list[bytes], bytes, bytes, bytes]], str, str, str, str]] = []
    rs_batch_cap = max(4, eff_workers * 2)

    def _consume_encoded(
        res: tuple[bytes, int, int, int, int, tuple[int, int, int, int]],
        first_p: str,
        first_leaf: str,
        last_p: str,
        last_leaf: str,
    ) -> None:
        nonlocal total_cells, total_ff, total_lat, total_uncompressed
        comp, raw_len, n_cells, ff_cnt, lat_cnt, bbox_q = res
        pno, off, blen = _append_to_parts(comp)
        block_refs.append(
            CellNameBlockRef(
                part_no=pno,
                offset=off,
                length=blen,
                cell_count=n_cells,
                ff_count=ff_cnt,
                lat_count=lat_cnt,
                first_parent=first_p[:1024],
                first_leaf=first_leaf[:1024],
                last_parent=last_p[:1024],
                last_leaf=last_leaf[:1024],
                bbox_q=bbox_q,
            )
        )
        total_cells += n_cells
        total_ff += ff_cnt
        total_lat += lat_cnt
        total_uncompressed += raw_len

    def _drain_rs_batch() -> None:
        if not rs_batch:
            return
        outs = rs_mod.encode_cell_name_blocks_rs(
            [item[0] for item in rs_batch],
            compress_level,
            eff_workers,
        )
        for res, (_, fp0, fl0, lp0, ll0) in zip(outs, rs_batch):
            _consume_encoded(res, fp0, fl0, lp0, ll0)
        rs_batch.clear()

    def _flush_block() -> None:
        nonlocal pending_runs, pending_cells, pending_raw_est, enc_pool
        if not pending_runs:
            return
        first_p, first_leaves, _, _, _ = pending_runs[0]
        last_p, last_leaves, _, _, _ = pending_runs[-1]
        first_leaf_s = first_leaves[0].decode("utf-8", "replace")
        last_leaf_s = last_leaves[-1].decode("utf-8", "replace")
        if rs_mod is not None:
            rs_runs = [
                (p_str, l_b, _arr_to_le_bytes(xs), _arr_to_le_bytes(ys), bytes(ks))
                for p_str, l_b, xs, ys, ks in pending_runs
            ]
            rs_batch.append((rs_runs, first_p, first_leaf_s, last_p, last_leaf_s))
            if len(rs_batch) >= rs_batch_cap:
                _drain_rs_batch()
        elif use_fork:
            if enc_pool is None:
                enc_pool = mp.get_context("fork").Pool(processes=eff_workers)
            fut = enc_pool.apply_async(_fork_encode_name_block, ((pending_runs, compress_level),))
            in_flight.append((fut, first_p, first_leaf_s, last_p, last_leaf_s))
            while len(in_flight) >= max_inflight:
                f0, fp0, fl0, lp0, ll0 = in_flight.popleft()
                _consume_encoded(f0.get(), fp0, fl0, lp0, ll0)
        else:
            res = encode_cell_name_block(pending_runs, compress_level=compress_level)
            _consume_encoded(res, first_p, first_leaf_s, last_p, last_leaf_s)
        pending_runs = []
        pending_cells = 0
        pending_raw_est = 0

    try:
        for parent_path, leaves_b, xs, ys, kinds in sorted_parent_runs:
            n = len(leaves_b)
            if n == 0:
                continue
            total_parents += 1
            start = 0
            while start < n:
                if pending_runs and (
                    pending_cells >= MAX_CELLS_PER_NAME_BLOCK
                    or len(pending_runs) >= MAX_PARENTS_PER_NAME_BLOCK
                    or pending_raw_est >= TARGET_RAW_BYTES_PER_NAME_BLOCK
                ):
                    _flush_block()
                avail = max(1, MAX_CELLS_PER_NAME_BLOCK - pending_cells)
                take = min(avail, n - start)
                # Also bound by raw byte estimate (~32 B/cell + leaf bytes) so super-long MBIT names never exceed 2 MiB raw
                if take > 2048:
                    slice_raw = sum(len(leaves_b[i]) + 8 for i in range(start, start + take))
                    if pending_raw_est + slice_raw > TARGET_RAW_BYTES_PER_NAME_BLOCK:
                        if pending_runs:
                            _flush_block()
                            continue
                        # Split this single parent into smaller chunks
                        acc_raw = 0
                        end_i = start
                        while end_i < start + take and acc_raw < TARGET_RAW_BYTES_PER_NAME_BLOCK:
                            acc_raw += len(leaves_b[end_i]) + 8
                            end_i += 1
                        take = max(1, end_i - start)
                end = start + take
                sub_leaves = leaves_b[start:end] if (start > 0 or end < n) else leaves_b
                sub_xs = xs[start:end] if (start > 0 or end < n) else xs
                sub_ys = ys[start:end] if (start > 0 or end < n) else ys
                sub_kinds = kinds[start:end] if (start > 0 or end < n) else kinds
                pending_runs.append((parent_path, sub_leaves, sub_xs, sub_ys, sub_kinds))
                pending_cells += take
                pending_raw_est += len(parent_path) + take * 16
                start = end

        _flush_block()
        _drain_rs_batch()
        while in_flight:
            f0, fp0, fl0, lp0, ll0 = in_flight.popleft()
            _consume_encoded(f0.get(), fp0, fl0, lp0, ll0)
    finally:
        if enc_pool is not None:
            enc_pool.close()
            enc_pool.join()

    if total_cells == 0:
        return None
    if cur_part:
        part_buffers.append(cur_part)

    built_parts: list[tuple[int, bytes, str]] = []
    part_refs: list[CellNamePartRef] = []
    for pno, pbuf in enumerate(part_buffers):
        frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_PART, bytes(pbuf))
        digest_hex = sha256(frame).hexdigest()
        built_parts.append((pno, frame, digest_hex))
        part_refs.append(CellNamePartRef(part_no=pno, sha256=digest_hex, byte_length=len(frame)))

    index = CellNamePackIndex(
        format=CELL_NAME_PACK_FORMAT,
        format_version=CELL_NAME_PACK_FORMAT_VERSION,
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        hier_separator=hier_separator,
        die_bbox_um=die_bbox_um,
        blocks=block_refs,
        parts=part_refs,
        totals=CellNamePackTotals(
            cell_count=total_cells,
            ff_count=total_ff,
            lat_count=total_lat,
            std_count=total_cells - total_ff - total_lat,
            parent_count=total_parents,
            block_count=len(block_refs),
            uncompressed_bytes=total_uncompressed,
        ),
    )
    if explicit_pid is None:
        canonical = json.dumps(
            index.model_dump(mode="python"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        pid = str(UUID(bytes=sha256(b"design-atlas.cell-name-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    index_json = json.dumps(index.model_dump(mode="python"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    index_body = zlib.compress(index_json, level=compress_level)
    index_frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_INDEX, index_body)
    return BuiltCellNamePack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )


__all__ = [
    "BuiltCellNamePack",
    "CELL_KIND_FF",
    "CELL_KIND_LAT",
    "CELL_KIND_STD",
    "CELL_NAME_ARTIFACT_TYPE_INDEX",
    "CELL_NAME_ARTIFACT_TYPE_PART",
    "CELL_NAME_PACK_FORMAT",
    "CELL_NAME_PACK_FORMAT_VERSION",
    "CELL_NAME_PACK_HEADER_SIZE",
    "CELL_NAME_PACK_MAGIC",
    "CellNameBlockRef",
    "CellNamePackIndex",
    "CellNamePackTotals",
    "CellNamePartRef",
    "DecodedCellNameBlock",
    "MAX_CELLS_PER_NAME_BLOCK",
    "MAX_CELL_NAME_PACK_ARTIFACT_BYTES",
    "build_cell_name_pack_from_parent_stream",
    "decode_cell_name_block",
    "decode_cell_name_index_artifact",
    "dequantize_coord_u16",
    "encode_cell_name_block",
    "pack_cell_name_frame",
    "quantize_coord_u16",
    "unpack_cell_name_frame",
]
