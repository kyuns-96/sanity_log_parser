"""Std-cell instance name, coordinate, and functional-kind (`STD`/`FF`/`LAT`) pack (`DAFPNAME` v1).

DATA & SECURITY BOUNDARY (approved 2026-12-03):
- Stores ONLY std-cell instance hierarchy path (`parent_path` + `leaf_name`), quantized die coordinates
  (`u16 x_q`, `u16 y_q`), and 2-bit functional cell kind (`0=std`, `1=ff`, `2=lat`).
- NEVER stores library master names, Vth/drive strength, nets/connectivity, pin names, routing,
  vias, PG (`SPECIALNETS`), orient, timing/power numbers, or raw DEF/LEF text.
- Blocks are sorted lexicographically by `(parent_path, leaf_name)` and front-coded + zlib-compressed
  via native Rust (`encode_cell_name_blocks_rs`) into <= 32,768-cell blocks packed inside <= 3.5 MiB
  artifacts, and searched via native Rust (`search_cell_name_blocks_rs`).
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
from hashlib import sha256
import json
import os
import struct
import sys
from typing import Any, Iterable, Literal
from uuid import UUID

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
from ._rust_accel import require_rust_accel
from .classifier import CELL_KIND_FF, CELL_KIND_LAT, CELL_KIND_STD
from .cts_pack import dequantize_coord_u16, quantize_coord_u16

CELL_NAME_PACK_MAGIC = b"DAFPNAME"
CELL_NAME_BLOCK_HEADER = struct.Struct("<III")  # n_cells(u32), n_parents(u32), flags(u32)
CELL_NAME_HIER_TREE_MAGIC = b"HTR1"
CELL_NAME_HIER_TREE_VERSION = 1
CELL_NAME_HIER_TREE_HEADER = struct.Struct("<4sIII")  # magic(4), version(u32), node_count(u32), flags(u32)

CELL_NAME_PACK_FORMAT = "design-atlas.fp-cell-names"
CELL_NAME_PACK_FORMAT_VERSION = 1
CELL_NAME_ARTIFACT_TYPE_INDEX = 1
CELL_NAME_ARTIFACT_TYPE_PART = 2

MAX_CELL_NAME_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB (fits di_design_artifact & 4 MiB temp fallback)
MAX_CELL_NAME_PACK_BODY_BYTES = MAX_CELL_NAME_PACK_ARTIFACT_BYTES - CELL_NAME_PACK_HEADER_SIZE
MAX_CELL_NAME_INDEX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024  # 32 MiB zip-bomb guard

MAX_CELLS_PER_NAME_BLOCK = 32_768
MAX_PARENTS_PER_NAME_BLOCK = 4_096
TARGET_RAW_BYTES_PER_NAME_BLOCK = 2 * 1024 * 1024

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


class CellNameHierTreeRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    offset: int = Field(ge=0)
    length: int = Field(gt=0)
    node_count: int = Field(gt=0)
    max_depth: int = Field(ge=0, le=512)
    uncompressed_bytes: int = Field(gt=0)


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
    hier_tree: CellNameHierTreeRef | None = None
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
        if self.hier_tree is not None:
            ht = self.hier_tree
            if ht.part_no not in part_limits:
                raise ValueError(f"hier_tree references unknown part_no {ht.part_no}.")
            if ht.offset + ht.length > part_limits[ht.part_no]:
                raise ValueError(f"hier_tree slice [{ht.offset}:{ht.offset + ht.length}] exceeds part {ht.part_no}.")
        if self.totals.ff_count + self.totals.lat_count + self.totals.std_count != self.totals.cell_count:
            raise ValueError("totals kind counts must sum to cell_count.")
        return self


@dataclass(slots=True)
class BuiltCellNamePack:
    index: CellNamePackIndex
    index_bytes: bytes
    index_sha256: str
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


def encode_cell_name_block(
    parent_runs: list[tuple[str, list[bytes], array, array, bytearray]],
    *,
    compress_level: int = 6,
) -> tuple[bytes, int, int, int, int, tuple[int, int, int, int]]:
    """Encode sorted `(parent_path, leaves_utf8, xs_u16, ys_u16, kinds_u8)` runs via native Rust."""
    n_parents = len(parent_runs)
    n_cells = sum(len(leaves) for _, leaves, _, _, _ in parent_runs)
    if n_cells == 0 or n_parents == 0:
        raise ValueError("Cannot encode an empty cell name block.")
    rs_mod = require_rust_accel()
    rs_runs = [
        (p_str, l_b, _arr_to_le_bytes(xs), _arr_to_le_bytes(ys), bytes(ks))
        for p_str, l_b, xs, ys, ks in parent_runs
    ]
    comp, raw_len, out_cells, ff_cnt, lat_cnt, bbox_q = rs_mod.encode_cell_name_blocks_rs(
        [rs_runs],
        compress_level,
        1,
    )[0]
    return bytes(comp), int(raw_len), int(out_cells), int(ff_cnt), int(lat_cnt), (
        int(bbox_q[0]),
        int(bbox_q[1]),
        int(bbox_q[2]),
        int(bbox_q[3]),
    )


def encode_cell_name_hier_tree(
    parent_stats: list[tuple[str, int, int, int, int, int, int, int]],
    *,
    hier_separator: str = "/",
    compress_level: int = 6,
) -> tuple[bytes, int, int, int] | None:
    """Encode full-depth hierarchy tree (`HTR1` v1) matching Rust `encode_cell_name_hier_tree_pub` bit-for-bit."""
    if not parent_stats:
        return None
    eff_sep = hier_separator or "/"

    names: list[str] = [""]
    cells: list[int] = [0]
    ffs: list[int] = [0]
    lats: list[int] = [0]
    bx0: list[int] = [65535]
    by0: list[int] = [65535]
    bx1: list[int] = [0]
    by1: list[int] = [0]
    children_of: list[list[int]] = [[]]
    child_lookup: dict[tuple[int, str], int] = {}
    max_depth = 0

    for p_str, cnt, ff, lat, x0, y0, x1, y1 in parent_stats:
        if cnt <= 0:
            continue
        segs = [s for s in p_str.split(eff_sep) if s] if p_str else []
        is_top = not segs
        if not is_top and len(segs) > max_depth:
            max_depth = len(segs)
        cur = 0
        for raw_seg in ("(top)",) if is_top else segs:
            clean_seg = raw_seg.replace("\0", "") if "\0" in raw_seg else raw_seg
            if not clean_seg:
                continue
            key = (cur, clean_seg)
            nid = child_lookup.get(key)
            if nid is None:
                nid = len(names)
                names.append(clean_seg)
                cells.append(0)
                ffs.append(0)
                lats.append(0)
                bx0.append(65535)
                by0.append(65535)
                bx1.append(0)
                by1.append(0)
                children_of.append([])
                children_of[cur].append(nid)
                child_lookup[key] = nid
            cells[nid] = min(0xFFFF_FFFF, cells[nid] + cnt)
            ffs[nid] = min(0xFFFF_FFFF, ffs[nid] + ff)
            lats[nid] = min(0xFFFF_FFFF, lats[nid] + lat)
            if x0 < bx0[nid]:
                bx0[nid] = x0
            if y0 < by0[nid]:
                by0[nid] = y0
            if x1 > bx1[nid]:
                bx1[nid] = x1
            if y1 > by1[nid]:
                by1[nid] = y1
            cur = nid

    n_total = len(names) - 1
    if n_total <= 0:
        return None

    name_bytes = [nm.encode("utf-8") for nm in names]
    for kids in children_of:
        if len(kids) > 1:
            kids.sort(key=lambda cid: (-cells[cid], name_bytes[cid]))

    out_parent = array("i")
    out_cells = array("I")
    out_ff = array("I")
    out_lat = array("I")
    out_x0 = array("H")
    out_y0 = array("H")
    out_x1 = array("H")
    out_y1 = array("H")
    name_blob = bytearray()

    stack: list[tuple[int, int]] = [(rc, -1) for rc in reversed(children_of[0])]
    while stack:
        tid, par_out = stack.pop()
        out_id = len(out_parent)
        out_parent.append(par_out)
        out_cells.append(cells[tid])
        out_ff.append(ffs[tid])
        out_lat.append(lats[tid])
        if bx0[tid] <= bx1[tid] and by0[tid] <= by1[tid]:
            out_x0.append(bx0[tid])
            out_y0.append(by0[tid])
            out_x1.append(bx1[tid])
            out_y1.append(by1[tid])
        else:
            out_x0.append(0)
            out_y0.append(0)
            out_x1.append(0)
            out_y1.append(0)
        if out_id > 0:
            name_blob.append(0)
        name_blob.extend(name_bytes[tid])
        kids = children_of[tid]
        if kids:
            for cid in reversed(kids):
                stack.append((cid, out_id))

    n_emit = len(out_parent)
    if n_emit == 0:
        return None
    raw = b"".join([
        CELL_NAME_HIER_TREE_HEADER.pack(CELL_NAME_HIER_TREE_MAGIC, CELL_NAME_HIER_TREE_VERSION, n_emit, 0),
        _arr_to_le_bytes(out_parent),
        _arr_to_le_bytes(out_cells),
        _arr_to_le_bytes(out_ff),
        _arr_to_le_bytes(out_lat),
        _arr_to_le_bytes(out_x0),
        _arr_to_le_bytes(out_y0),
        _arr_to_le_bytes(out_x1),
        _arr_to_le_bytes(out_y1),
        struct.pack("<I", len(name_blob)),
        bytes(name_blob),
    ])
    comp = compress_zlib_deterministic(raw, compress_level)
    if len(comp) > MAX_CELL_NAME_PACK_BODY_BYTES:
        return None
    return comp, len(raw), n_emit, min(512, max_depth)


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
    """Stream sorted `(parent_path, sorted_leaves_utf8, xs_u16, ys_u16, kinds_u8)` into `DAFPNAME` v1 via Rust."""
    rs_mod = require_rust_accel()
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
    parent_stats: list[tuple[str, int, int, int, int, int, int, int]] = []

    _NAME_CDC_MIN_RAW = 48 * 1024
    _NAME_CDC_TARGET_RAW = 192 * 1024
    _NAME_CDC_MAX_RAW = 512 * 1024
    _NAME_CDC_MAX_CELLS = MAX_CELLS_PER_NAME_BLOCK

    eff_workers = min(workers or (os.cpu_count() or 1), 16)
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
        nonlocal pending_runs, pending_cells, pending_raw_est
        if not pending_runs:
            return
        first_p, first_leaves, _, _, _ = pending_runs[0]
        last_p, last_leaves, _, _, _ = pending_runs[-1]
        first_leaf_s = first_leaves[0].decode("utf-8", "replace")
        last_leaf_s = last_leaves[-1].decode("utf-8", "replace")
        rs_runs = [
            (p_str, l_b, _arr_to_le_bytes(xs), _arr_to_le_bytes(ys), bytes(ks))
            for p_str, l_b, xs, ys, ks in pending_runs
        ]
        rs_batch.append((rs_runs, first_p, first_leaf_s, last_p, last_leaf_s))
        if len(rs_batch) >= rs_batch_cap:
            _drain_rs_batch()
        pending_runs = []
        pending_cells = 0
        pending_raw_est = 0

    for parent_path, leaves_b, xs, ys, kinds in sorted_parent_runs:
        n = len(leaves_b)
        if n == 0:
            continue
        total_parents += 1
        p_ff = kinds.count(CELL_KIND_FF)
        p_lat = kinds.count(CELL_KIND_LAT)
        parent_stats.append((parent_path, n, p_ff, p_lat, min(xs), min(ys), max(xs), max(ys)))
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

    if total_cells == 0:
        return None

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

    hier_tree_ref: CellNameHierTreeRef | None = None
    if len(built_parts) < 4096 and parent_stats:
        ht_enc = encode_cell_name_hier_tree(
            parent_stats,
            hier_separator=hier_separator,
            compress_level=compress_level,
        )
        if ht_enc is not None:
            ht_comp, ht_raw_len, ht_nodes, ht_max_depth = ht_enc
            ht_pno = len(built_parts)
            ht_frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_PART, ht_comp)
            ht_sha = sha256(ht_frame).hexdigest()
            built_parts.append((ht_pno, ht_frame, ht_sha))
            part_refs.append(CellNamePartRef(part_no=ht_pno, sha256=ht_sha, byte_length=len(ht_frame)))
            hier_tree_ref = CellNameHierTreeRef(
                part_no=ht_pno,
                offset=0,
                length=len(ht_comp),
                node_count=ht_nodes,
                max_depth=ht_max_depth,
                uncompressed_bytes=ht_raw_len,
            )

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
        hier_tree=hier_tree_ref,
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
    index_body = compress_zlib_deterministic(index_json, compress_level)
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
    raw_ht = rs_np.get("hier_tree")
    hier_tree_ref = (
        CellNameHierTreeRef(
            part_no=int(raw_ht[0]),
            offset=int(raw_ht[1]),
            length=int(raw_ht[2]),
            node_count=int(raw_ht[3]),
            max_depth=int(raw_ht[4]),
            uncompressed_bytes=int(raw_ht[5]),
        )
        if raw_ht is not None
        else None
    )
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
        hier_tree=hier_tree_ref,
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
    index_body = compress_zlib_deterministic(index_json, compress_level)
    index_frame = pack_cell_name_frame(CELL_NAME_ARTIFACT_TYPE_INDEX, index_body)
    return BuiltCellNamePack(
        index=index,
        index_bytes=index_frame,
        index_sha256=sha256(index_frame).hexdigest(),
        parts=built_parts,
    )


CELL_NAME_KIND_BY_CODE: tuple[str, ...] = ("std", "ff", "lat")
CELL_NAME_KIND_TO_MASK: dict[str, int] = {
    "all": 7,
    "std": 1 << CELL_KIND_STD,
    "ff": 1 << CELL_KIND_FF,
    "lat": 1 << CELL_KIND_LAT,
    "seq": (1 << CELL_KIND_FF) | (1 << CELL_KIND_LAT),
}


def block_can_match_kind_mask(blk: CellNameBlockRef, kind_mask: int) -> bool:
    mask = kind_mask & 7
    if mask == 7:
        return True
    if mask == 0:
        return False
    if (mask & (1 << CELL_KIND_FF)) and blk.ff_count > 0:
        return True
    if (mask & (1 << CELL_KIND_LAT)) and blk.lat_count > 0:
        return True
    if (mask & (1 << CELL_KIND_STD)) and (blk.cell_count - blk.ff_count - blk.lat_count) > 0:
        return True
    return False


def _block_overlaps_parent_leaf_prefix(
    blk: CellNameBlockRef,
    prefix: str,
    sep: str,
    *,
    case_insensitive_envelope: bool = False,
) -> bool:
    """Exact `(parent_path, leaf_name)` range overlap test matching DAFPNAME sort order."""
    p = prefix.strip()
    if sep:
        while p.endswith(sep):
            p = p[: -len(sep)]
    if not p:
        return False
    if case_insensitive_envelope:
        p_lo = p.upper()
        p_hi = p.lower() + "\uffff"
    else:
        p_lo = p
        p_hi = p + "\uffff"

    if blk.last_parent >= p_lo and blk.first_parent <= p_hi:
        return True

    if blk.first_parent == "" and (blk.last_parent > "" or blk.last_leaf >= p_lo) and blk.first_leaf <= p_hi:
        return True

    if sep and sep in p:
        cut = p.rfind(sep)
        p_part = p[:cut]
        l_part = p[cut + len(sep) :]
        if p_part:
            if case_insensitive_envelope:
                pair_lo = (p_part.upper(), l_part.upper())
                pair_hi = (p_part.lower(), l_part.lower() + "\uffff")
            else:
                pair_lo = (p_part, l_part)
                pair_hi = (p_part, l_part + "\uffff")
            if (blk.last_parent, blk.last_leaf) >= pair_lo and (blk.first_parent, blk.first_leaf) <= pair_hi:
                return True
    return False


def select_cell_name_blocks_for_query(
    index: CellNamePackIndex,
    *,
    query: str = "",
    kind_mask: int = 7,
    scope_prefix: str = "",
    bbox_q: tuple[int, int, int, int] | None = None,
) -> tuple[list[int], list[int]]:
    """Partition eligible block indices into `(priority_indices, rest_indices)` with zero false pruning."""
    blocks = index.blocks
    if not blocks:
        return [], []
    sep = index.hier_separator or "/"
    clean_q = query.strip().replace("\\", "")
    clean_scope = scope_prefix.strip().replace("\\", "")
    if sep:
        clean_scope = clean_scope.strip(sep)

    first_tok = ""
    for part in clean_q.split():
        p = part
        while sep and p.startswith(sep):
            p = p[len(sep) :]
        if p and p != "*":
            first_tok = p
            break
    if first_tok:
        wpos = min((pos for pos in (first_tok.find("*"), first_tok.find("?")) if pos >= 0), default=-1)
        prefix_hint = first_tok[:wpos] if wpos >= 0 else first_tok
        if sep:
            prefix_hint = prefix_hint.rstrip(sep)
    else:
        prefix_hint = ""
    sub_hint = prefix_hint.lower() if len(prefix_hint) >= 2 else ""
    if sep and sub_hint and sep in sub_hint:
        cut = sub_hint.rfind(sep)
        tail = sub_hint[:cut]
        if len(tail) >= 2:
            sub_hint = tail

    priority: list[int] = []
    rest: list[int] = []
    scope_lo = clean_scope.lower()

    for i, blk in enumerate(blocks):
        if not block_can_match_kind_mask(blk, kind_mask):
            continue
        if bbox_q is not None:
            bx0, by0, bx1, by1 = blk.bbox_q
            if bx1 < bbox_q[0] or bx0 > bbox_q[2] or by1 < bbox_q[1] or by0 > bbox_q[3]:
                continue
        if clean_scope:
            in_env = _block_overlaps_parent_leaf_prefix(blk, clean_scope, sep, case_insensitive_envelope=True)
            if not in_env:
                if not (blk.first_parent.lower().startswith(scope_lo) or blk.last_parent.lower().startswith(scope_lo)):
                    continue
            if _block_overlaps_parent_leaf_prefix(blk, clean_scope, sep, case_insensitive_envelope=False):
                priority.append(i)
            else:
                rest.append(i)
            continue

        is_prio = False
        if prefix_hint:
            if _block_overlaps_parent_leaf_prefix(blk, prefix_hint, sep, case_insensitive_envelope=False):
                is_prio = True
            elif prefix_hint[0].isalpha():
                alt = (prefix_hint[0].swapcase()) + prefix_hint[1:]
                if _block_overlaps_parent_leaf_prefix(blk, alt, sep, case_insensitive_envelope=False):
                    is_prio = True
        if not is_prio and sub_hint:
            if sub_hint in blk.first_parent.lower() or sub_hint in blk.last_parent.lower():
                is_prio = True
        if is_prio:
            priority.append(i)
        else:
            rest.append(i)

    priority.sort(key=lambda idx: (blocks[idx].part_no, blocks[idx].offset))
    rest.sort(key=lambda idx: (blocks[idx].part_no, blocks[idx].offset))
    return priority, rest


def search_cell_name_blocks(
    compressed_blocks: list[bytes],
    *,
    query: str = "",
    hier_sep: str = "/",
    scope_prefix: str = "",
    kind_mask: int = 7,
    bbox_q: tuple[int, int, int, int] | None = None,
    limit: int = 80,
    max_per_parent_desc: int = 8,
    collect_modules: bool = True,
    num_threads: int | None = None,
) -> tuple[dict[str, Any], str]:
    """Search compressed `DAFPNAME` v1 blocks via native Rust kernel (`search_cell_name_blocks_rs`)."""
    if not compressed_blocks:
        return (
            {"items": [], "modules": [], "total_matches": 0, "high_tier_matches": 0, "failed_blocks": 0},
            "none",
        )
    rs_mod = require_rust_accel()
    eff_threads = max(1, min(4, num_threads if num_threads is not None else (os.cpu_count() or 1)))
    res = rs_mod.search_cell_name_blocks_rs(
        compressed_blocks,
        query,
        hier_sep or "/",
        scope_prefix or "",
        int(kind_mask) & 7,
        bbox_q,
        int(limit),
        int(max_per_parent_desc),
        bool(collect_modules),
        eff_threads,
    )
    return res, "rust"


__all__ = [
    "BuiltCellNamePack",
    "CELL_KIND_FF",
    "CELL_KIND_LAT",
    "CELL_KIND_STD",
    "CELL_NAME_ARTIFACT_TYPE_INDEX",
    "CELL_NAME_ARTIFACT_TYPE_PART",
    "CELL_NAME_KIND_BY_CODE",
    "CELL_NAME_KIND_TO_MASK",
    "CELL_NAME_PACK_FORMAT",
    "CELL_NAME_PACK_FORMAT_VERSION",
    "CELL_NAME_PACK_HEADER_SIZE",
    "CELL_NAME_PACK_MAGIC",
    "CELL_NAME_HIER_TREE_MAGIC",
    "CELL_NAME_HIER_TREE_VERSION",
    "CellNameBlockRef",
    "CellNameHierTreeRef",
    "CellNamePackIndex",
    "CellNamePackTotals",
    "CellNamePartRef",
    "MAX_CELLS_PER_NAME_BLOCK",
    "MAX_CELL_NAME_PACK_ARTIFACT_BYTES",
    "block_can_match_kind_mask",
    "build_cell_name_pack_from_parent_stream",
    "decode_cell_name_index_artifact",
    "dequantize_coord_u16",
    "encode_cell_name_block",
    "encode_cell_name_hier_tree",
    "pack_cell_name_frame",
    "quantize_coord_u16",
    "search_cell_name_blocks",
    "select_cell_name_blocks_for_query",
    "unpack_cell_name_frame",
]
