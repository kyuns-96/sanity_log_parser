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
from ._pack_common import (
    PACK_FRAME_HEADER as CELL_NAME_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as CELL_NAME_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable_text,
    pack_blocks_into_cdc_parts,
    should_cut_cdc_item,
    should_cut_cdc_masked,
)
from ._rust_accel import get_rust_accel
from .classifier import CELL_KIND_FF, CELL_KIND_LAT, CELL_KIND_STD
from .cts_pack import dequantize_coord_u16, quantize_coord_u16

CELL_NAME_PACK_MAGIC = b"DAFPNAME"
CELL_NAME_BLOCK_HEADER = struct.Struct("<III")  # n_cells(u32), n_parents(u32), flags(u32)

CELL_NAME_PACK_FORMAT = "design-atlas.fp-cell-names"
CELL_NAME_PACK_FORMAT_VERSION = 1
CELL_NAME_ARTIFACT_TYPE_INDEX = 1
CELL_NAME_ARTIFACT_TYPE_PART = 2

MAX_CELL_NAME_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB (fits di_design_artifact & 4 MiB temp fallback)
MAX_CELL_NAME_PACK_BODY_BYTES = MAX_CELL_NAME_PACK_ARTIFACT_BYTES - CELL_NAME_PACK_HEADER_SIZE
MAX_CELL_NAME_INDEX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024  # 32 MiB zip-bomb guard

MAX_CELLS_PER_NAME_BLOCK = 32_768
MAX_PARENTS_PER_NAME_BLOCK = 4_096
TARGET_RAW_BYTES_PER_NAME_BLOCK = 2 * 1024 * 1024  # Flush block early if long names exceed 2 MiB raw

_CELL_NAME_FRAME_SPEC = PackFrameSpec(
    magic=CELL_NAME_PACK_MAGIC,
    label="Cell name pack",
    max_artifact_bytes=MAX_CELL_NAME_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_cell_name_pack",
    too_large_code="file_too_large",
)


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


def pack_cell_name_frame(artifact_type: int, body: bytes) -> bytes:
    return _CELL_NAME_FRAME_SPEC.pack(artifact_type, body)


def unpack_cell_name_frame(data: bytes) -> tuple[int, int, bytes]:
    return _CELL_NAME_FRAME_SPEC.unpack(data)


def decode_cell_name_index_artifact(data: bytes) -> CellNamePackIndex:
    return _CELL_NAME_FRAME_SPEC.decode_index(
        data,
        CellNamePackIndex,
        max_uncompressed_bytes=MAX_CELL_NAME_INDEX_UNCOMPRESSED_BYTES,
    )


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
    return compress_zlib_deterministic(raw, compress_level), len(raw), n_cells, ff_count, lat_count, (min_x, min_y, max_x, max_y)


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
    encoded_blocks: list[tuple[bytes, int, int, int, tuple[int, int, int, int], str, str, str, str]] = []

    pending_runs: list[tuple[str, list[bytes], array, array, bytearray]] = []
    pending_cells = 0
    pending_raw_est = 0

    total_cells = 0
    total_ff = 0
    total_lat = 0
    total_parents = 0
    total_uncompressed = 0

    _NAME_CDC_MIN_RAW = 48 * 1024
    _NAME_CDC_TARGET_RAW = 192 * 1024
    _NAME_CDC_MAX_RAW = 512 * 1024
    _NAME_CDC_MAX_CELLS = MAX_CELLS_PER_NAME_BLOCK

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
        if len(comp) > MAX_CELL_NAME_PACK_BODY_BYTES:
            raise DomainError(
                f"Single cell name block ({len(comp)} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        encoded_blocks.append((comp, n_cells, ff_cnt, lat_cnt, bbox_q, first_p, first_leaf, last_p, last_leaf))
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
            run_raw = len(parent_path) + 8 + sum(len(lb) + 10 for lb in leaves_b)
            if pending_runs:
                hit_hard = (
                    pending_cells + n > _NAME_CDC_MAX_CELLS
                    or len(pending_runs) >= MAX_PARENTS_PER_NAME_BLOCK
                    or pending_raw_est + run_raw > _NAME_CDC_MAX_RAW
                )
                hit_cdc = should_cut_cdc_masked(
                    parent_path.encode("utf-8"),
                    pending_raw_est,
                    _NAME_CDC_MIN_RAW,
                    _NAME_CDC_TARGET_RAW,
                    _NAME_CDC_MAX_RAW,
                    0x3F,
                    0x0F,
                )
                if hit_hard or hit_cdc:
                    _flush_block()

            if n <= _NAME_CDC_MAX_CELLS and run_raw <= _NAME_CDC_MAX_RAW:
                pending_runs.append((parent_path, leaves_b, xs, ys, kinds))
                pending_cells += n
                pending_raw_est += run_raw
            else:
                # Huge single parent: deterministic leaf-level CDC cuts (matches Rust def_components.rs)
                start = 0
                while start < n:
                    acc_cells = 0
                    acc_raw = len(parent_path) + 8
                    end = start
                    while end < n:
                        leaf_cost = len(leaves_b[end]) + 10
                        if acc_cells > 0 and (
                            acc_cells >= _NAME_CDC_MAX_CELLS
                            or acc_raw + leaf_cost > _NAME_CDC_MAX_RAW
                            or should_cut_cdc_item(leaves_b[end], acc_cells, 2048, 8192, _NAME_CDC_MAX_CELLS)
                        ):
                            break
                        acc_cells += 1
                        acc_raw += leaf_cost
                        end += 1
                    if end == start:
                        end = start + 1
                    pending_runs.append((parent_path, leaves_b[start:end], xs[start:end], ys[start:end], kinds[start:end]))
                    pending_cells += end - start
                    pending_raw_est += acc_raw
                    _flush_block()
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

    # 1 CDC block = 1 CAS part when <= 2048 blocks (zero cross-ECO shift); else CDC-group into <= 2048 parts
    block_refs: list[CellNameBlockRef] = []
    if len(encoded_blocks) <= 2048:
        part_bodies = [eb[0] for eb in encoded_blocks]
        locs = [(pno, 0, len(eb[0])) for pno, eb in enumerate(encoded_blocks)]
    else:
        locs, part_bodies = pack_blocks_into_cdc_parts(
            [(eb[5], f"{eb[5]}:{eb[6]}", eb[0]) for eb in encoded_blocks],
            max_part_body_bytes=MAX_CELL_NAME_PACK_BODY_BYTES,
            max_parts=2048,
        )
    for (comp, n_cells, ff_cnt, lat_cnt, bbox_q, first_p, first_leaf, last_p, last_leaf), (pno, off, blen) in zip(
        encoded_blocks, locs
    ):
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

    built_parts: list[tuple[int, bytes, str]] = []
    part_refs: list[CellNamePartRef] = []
    for pno, pbuf in enumerate(part_bodies):
        frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_PART, pbuf)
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


def assemble_cell_name_pack_from_rust(
    rs_np: dict[str, Any],
    *,
    fp_ver: str,
    design_name: str,
    hier_separator: str,
    die_bbox_um: tuple[float, float, float, float],
    design_stage: str | None = None,
    pack_id: str | None = None,
    compress_level: int = 6,
) -> BuiltCellNamePack | None:
    """Wrap pre-encoded Rust CDC `DAFPNAME` v1 parts & blocks into a validated `BuiltCellNamePack`."""
    total_cells = int(rs_np["total_cells"])
    if total_cells <= 0:
        return None
    explicit_pid = (pack_id or "").strip() or None
    block_refs = [
        CellNameBlockRef(
            part_no=int(b[0]),
            offset=int(b[1]),
            length=int(b[2]),
            cell_count=int(b[3]),
            ff_count=int(b[4]),
            lat_count=int(b[5]),
            first_parent=str(b[6])[:1024],
            first_leaf=str(b[7])[:1024],
            last_parent=str(b[8])[:1024],
            last_leaf=str(b[9])[:1024],
            bbox_q=(int(b[10][0]), int(b[10][1]), int(b[10][2]), int(b[10][3])),
        )
        for b in rs_np["blocks"]
    ]
    built_parts: list[tuple[int, bytes, str]] = [
        (int(pno), bytes(frame), str(digest)) for pno, frame, digest in rs_np["parts"]
    ]
    part_refs = [
        CellNamePartRef(part_no=pno, sha256=digest, byte_length=len(frame))
        for pno, frame, digest in built_parts
    ]
    total_ff = int(rs_np["total_ff"])
    total_lat = int(rs_np["total_lat"])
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
            parent_count=int(rs_np["total_parents"]),
            block_count=len(block_refs),
            uncompressed_bytes=int(rs_np["uncompressed_bytes"]),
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
    "MAX_CELLS_PER_NAME_BLOCK",
    "MAX_CELL_NAME_PACK_ARTIFACT_BYTES",
    "build_cell_name_pack_from_parent_stream",
    "decode_cell_name_index_artifact",
    "dequantize_coord_u16",
    "encode_cell_name_block",
    "pack_cell_name_frame",
    "quantize_coord_u16",
    "unpack_cell_name_frame",
]
