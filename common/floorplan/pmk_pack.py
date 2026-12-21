"""Power Management Kit (PMK) cell overlay pack (`DAFPPMK1` v1) codec & strict validator.

SECURITY CONTRACT:
- Stores ONLY PMK std-cell instance hierarchy path (`parent_path` + `leaf_name`), quantized die
  placement coordinates (`u16 x_q`, `u16 y_q`), exact physical size index (`size_table_um`), and
  abstract PMK category code (`1=ls`, `2=els`, `3=iso`, `4=aon`, `5=ret`, `6=psw`, `7=other`).
- NEVER stores foundry/PDK library master names, Vth/drive strength, nets/connectivity, PG nets,
  timing/power numbers, or raw DEF/LEF text.
- PMK cells remain included in normal std-cell totals/area/density/`DAFPCELL`/`DAFPNAME`; this
  pack is an orthogonal on-demand overlay loaded only during Floorplan low-power review.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB so both `di_design_artifact`
  (`artifact_kind='placement'`) and temporary JSONB fallback accept it with zero schema changes.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
from hashlib import sha256
import json
import os
import struct
import sys
from typing import Any, Literal, Sequence
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    PACK_FRAME_HEADER as PMK_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as PMK_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable,
    pack_blocks_into_cdc_parts,
    should_cut_cdc_masked,
)
from ._rust_accel import get_rust_accel
from .classifier import (
    PMK_KIND_AON,
    PMK_KIND_ELS,
    PMK_KIND_FROM_CODE,
    PMK_KIND_ISO,
    PMK_KIND_LS,
    PMK_KIND_ORDER,
    PMK_KIND_OTHER,
    PMK_KIND_PSW,
    PMK_KIND_RET,
    PMK_KIND_TO_CODE,
    PmkKind,
)
from .cts_pack import dequantize_coord_u16, quantize_coord_u16

PMK_PACK_MAGIC = b"DAFPPMK1"
PMK_BLOCK_HEADER = struct.Struct("<III")  # n_cells(u32), n_parents(u32), flags(u32)

PMK_PACK_FORMAT = "design-atlas.fp-pmk"
PMK_PACK_FORMAT_VERSION = 1
PMK_ARTIFACT_TYPE_INDEX = 1
PMK_ARTIFACT_TYPE_PART = 2

MAX_PMK_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_PMK_PACK_BODY_BYTES = MAX_PMK_PACK_ARTIFACT_BYTES - PMK_PACK_HEADER_SIZE
MAX_PMK_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024  # 16 MiB zip-bomb guard

MAX_PMK_CELLS_PER_BLOCK = 32_768
MAX_PMK_PARENTS_PER_BLOCK = 4_096
TARGET_RAW_BYTES_PER_PMK_BLOCK = 2 * 1024 * 1024
MAX_PMK_SIZE_TABLE = 65_535

_PMK_FRAME_SPEC = PackFrameSpec(
    magic=PMK_PACK_MAGIC,
    label="PMK pack",
    max_artifact_bytes=MAX_PMK_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_pmk_pack",
    too_large_code="pmk_pack_too_large",
    inflate_overflow_code="invalid_pmk_pack",
    inflate_overflow_status=422,
    require_eof=True,
)


def _arr_to_le_bytes(arr: array) -> bytes:
    if sys.byteorder != "little" and arr.itemsize > 1:
        cp = array(arr.typecode, arr)
        cp.byteswap()
        return cp.tobytes()
    return arr.tobytes()


class PmkTypeSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: PmkKind
    count: int = Field(ge=0)
    area_um2: float = Field(ge=0.0)
    bbox_um: tuple[float, float, float, float] | None = None


class PmkPackBlockRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    offset: int = Field(ge=0)
    length: int = Field(gt=0)
    cell_count: int = Field(gt=0)
    kind_counts: dict[str, int] = Field(default_factory=dict)
    bbox_q: tuple[int, int, int, int]  # (min_x_q, min_y_q, max_x_q, max_y_q)

    @model_validator(mode="after")
    def _validate_block(self) -> "PmkPackBlockRef":
        total = 0
        for k, v in self.kind_counts.items():
            if k not in PMK_KIND_TO_CODE:
                raise ValueError(f"Unknown PMK kind {k!r} in block kind_counts.")
            if v < 0:
                raise ValueError("PMK block kind_counts must be non-negative.")
            total += v
        if total != self.cell_count:
            raise ValueError("PMK block kind_counts sum must equal cell_count.")
        x0, y0, x1, y1 = self.bbox_q
        if not (0 <= x0 <= x1 <= 65535 and 0 <= y0 <= y1 <= 65535):
            raise ValueError("PMK block bbox_q out of u16 bounds.")
        return self


class PmkPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=PMK_PACK_HEADER_SIZE, le=MAX_PMK_PACK_ARTIFACT_BYTES)


class PmkPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cell_count: int = Field(ge=0)
    area_um2: float = Field(ge=0.0)
    uncompressed_bytes: int = Field(ge=0)


class PmkPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-pmk"] = PMK_PACK_FORMAT
    format_version: Literal[1] = PMK_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    hier_separator: str = Field(default="/", min_length=1, max_length=4)
    die_bbox_um: tuple[float, float, float, float]
    size_table_um: list[tuple[float, float]] = Field(default_factory=list, max_length=MAX_PMK_SIZE_TABLE)
    type_summaries: list[PmkTypeSummary] = Field(default_factory=list, max_length=16)
    blocks: list[PmkPackBlockRef] = Field(default_factory=list, max_length=4096)
    parts: list[PmkPackPartRef] = Field(default_factory=list, max_length=1024)
    totals: PmkPackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "PmkPackIndex":
        if not _is_printable(self.fp_ver) or not _is_printable(self.design_name):
            raise ValueError("fp_ver and design_name must be printable.")
        if self.design_stage is not None and not _is_printable(self.design_stage):
            raise ValueError("design_stage must be printable.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        for w, h in self.size_table_um:
            if w <= 0.0 or h <= 0.0:
                raise ValueError("size_table_um dimensions must be positive.")
        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - PMK_PACK_HEADER_SIZE
        for b in self.blocks:
            if b.part_no not in part_limits:
                raise ValueError(f"PMK block references unknown part_no {b.part_no}.")
            if b.offset + b.length > part_limits[b.part_no]:
                raise ValueError(f"PMK block slice [{b.offset}:{b.offset + b.length}] exceeds part {b.part_no}.")
        return self


@dataclass(frozen=True)
class BuiltPmkPack:
    index: PmkPackIndex
    index_bytes: bytes
    index_sha256: str
    parts: list[tuple[int, bytes, str]]  # (part_no, raw_framed_bytes, sha256_hex)

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(b) for _, b, _ in self.parts)


@dataclass(frozen=True)
class DecodedPmkBlock:
    parents: list[str]
    parent_ids: list[int]
    leaves: list[str]
    xs_q: list[int]
    ys_q: list[int]
    size_indices: list[int]
    kinds: list[int]


class PmkCellCollector:
    """Per-worker lightweight collector for PMK std-cell instances (zero cost when 0 PMK cells)."""

    __slots__ = ("records", "counts_by_code", "area_by_code")

    def __init__(self) -> None:
        # Each record: (pmk_code: int, clean_inst_bytes: bytes, x_um: float, y_um: float, w_um: float, h_um: float)
        self.records: list[tuple[int, bytes, float, float, float, float]] = []
        self.counts_by_code: list[int] = [0] * 8
        self.area_by_code: list[float] = [0.0] * 8

    def add(
        self,
        pmk_code: int,
        inst_b: bytes,
        x_um: float,
        y_um: float,
        w_um: float,
        h_um: float,
    ) -> None:
        if pmk_code <= 0 or pmk_code >= 8:
            return
        self.records.append((pmk_code, inst_b, x_um, y_um, w_um, h_um))
        self.counts_by_code[pmk_code] += 1
        self.area_by_code[pmk_code] += w_um * h_um

    def merge_from(self, other: "PmkCellCollector") -> None:
        if not other.records:
            return
        self.records.extend(other.records)
        for idx in range(1, 8):
            self.counts_by_code[idx] += other.counts_by_code[idx]
            self.area_by_code[idx] += other.area_by_code[idx]

    @property
    def total_count(self) -> int:
        return len(self.records)


def pack_pmk_frame(artifact_type: int, body: bytes) -> bytes:
    return _PMK_FRAME_SPEC.pack(artifact_type, body)


def unpack_pmk_frame(raw: bytes) -> tuple[int, int, bytes]:
    return _PMK_FRAME_SPEC.unpack(raw)


def decode_pmk_index_artifact(raw: bytes) -> PmkPackIndex:
    return _PMK_FRAME_SPEC.decode_index(
        raw,
        PmkPackIndex,
        max_uncompressed_bytes=MAX_PMK_INDEX_UNCOMPRESSED_BYTES,
    )


def _encode_pmk_block(
    parents: list[bytes],
    parent_ids: array,
    leaves: list[bytes],
    xs_q: array,
    ys_q: array,
    size_indices: array,
    kinds: bytearray,
) -> tuple[bytes, int]:
    n_cells = len(leaves)
    n_parents = len(parents)
    parts: list[bytes] = [PMK_BLOCK_HEADER.pack(n_cells, n_parents, 0)]
    for pb in parents:
        parts.append(struct.pack("<H", len(pb)))
        parts.append(pb)
    parts.append(_arr_to_le_bytes(parent_ids))
    prev = b""
    leaf_chunks: list[bytes] = []
    for lb in leaves:
        max_p = min(len(prev), len(lb), 65535)
        plen = 0
        while plen < max_p and prev[plen] == lb[plen]:
            plen += 1
        suffix = lb[plen:]
        leaf_chunks.append(struct.pack("<HH", plen, len(suffix)))
        leaf_chunks.append(suffix)
        prev = lb
    parts.extend(leaf_chunks)
    parts.append(_arr_to_le_bytes(xs_q))
    parts.append(_arr_to_le_bytes(ys_q))
    parts.append(_arr_to_le_bytes(size_indices))
    parts.append(bytes(kinds))
    raw = b"".join(parts)
    compressed = compress_zlib_deterministic(raw, 6)
    return compressed, len(raw)


def decode_pmk_block(raw_slice: bytes) -> DecodedPmkBlock:
    try:
        data = zlib.decompress(raw_slice)
    except zlib.error as exc:
        raise DomainError("Failed to decompress PMK pack block.", code="invalid_pmk_pack", status_code=422) from exc
    if len(data) < PMK_BLOCK_HEADER.size:
        raise DomainError("PMK pack block truncated.", code="invalid_pmk_pack", status_code=422)
    n_cells, n_parents, _flags = PMK_BLOCK_HEADER.unpack_from(data, 0)
    pos = PMK_BLOCK_HEADER.size
    parents: list[str] = []
    for _ in range(n_parents):
        if pos + 2 > len(data):
            raise DomainError("PMK pack parent table truncated.", code="invalid_pmk_pack", status_code=422)
        plen = struct.unpack_from("<H", data, pos)[0]
        pos += 2
        if pos + plen > len(data):
            raise DomainError("PMK pack parent string truncated.", code="invalid_pmk_pack", status_code=422)
        parents.append(data[pos : pos + plen].decode("utf-8", "replace"))
        pos += plen

    pid_bytes = n_cells * 2
    if pos + pid_bytes > len(data):
        raise DomainError("PMK pack parent_ids truncated.", code="invalid_pmk_pack", status_code=422)
    pid_arr = array("H")
    pid_arr.frombytes(data[pos : pos + pid_bytes])
    if sys.byteorder != "little":
        pid_arr.byteswap()
    pos += pid_bytes

    leaves: list[str] = []
    prev = b""
    for _ in range(n_cells):
        if pos + 4 > len(data):
            raise DomainError("PMK pack leaf table truncated.", code="invalid_pmk_pack", status_code=422)
        pfx, sfx = struct.unpack_from("<HH", data, pos)
        pos += 4
        if pos + sfx > len(data) or pfx > len(prev):
            raise DomainError("PMK pack leaf entry corrupted.", code="invalid_pmk_pack", status_code=422)
        cur = prev[:pfx] + data[pos : pos + sfx]
        pos += sfx
        leaves.append(cur.decode("utf-8", "replace"))
        prev = cur

    tail_needed = n_cells * (2 + 2 + 2 + 1)
    if pos + tail_needed > len(data):
        raise DomainError("PMK pack coordinates truncated.", code="invalid_pmk_pack", status_code=422)

    xs_arr = array("H")
    xs_arr.frombytes(data[pos : pos + n_cells * 2])
    pos += n_cells * 2
    ys_arr = array("H")
    ys_arr.frombytes(data[pos : pos + n_cells * 2])
    pos += n_cells * 2
    sid_arr = array("H")
    sid_arr.frombytes(data[pos : pos + n_cells * 2])
    pos += n_cells * 2
    if sys.byteorder != "little":
        xs_arr.byteswap()
        ys_arr.byteswap()
        sid_arr.byteswap()
    kinds = list(data[pos : pos + n_cells])
    return DecodedPmkBlock(
        parents=parents,
        parent_ids=list(pid_arr),
        leaves=leaves,
        xs_q=list(xs_arr),
        ys_q=list(ys_arr),
        size_indices=list(sid_arr),
        kinds=kinds,
    )


def build_pmk_pack(
    collector: PmkCellCollector,
    *,
    fp_ver: str,
    design_name: str,
    die_bbox_um: tuple[float, float, float, float],
    hier_separator: str = "/",
    design_stage: str | None = None,
    pack_id: str | None = None,
    seed_size_table_um: Sequence[tuple[float, float]] | None = None,
    workers: int | None = None,
) -> BuiltPmkPack | None:
    """Deterministically pack collected PMK cells into ECO-stable CDC `DAFPPMK1` v1 index + part artifacts."""
    if not collector.records:
        return None

    x0, y0, x1, y1 = die_bbox_um
    sep_b = (hier_separator or "/").encode("utf-8")

    # 1. Build ECO-stable LEF-seeded size table and normalized records
    size_to_idx: dict[tuple[float, float], int] = {}
    size_table_um: list[tuple[float, float]] = []
    for w_s, h_s in seed_size_table_um or ():
        skey = (max(0.0001, round(float(w_s), 4)), max(0.0001, round(float(h_s), 4)))
        if skey not in size_to_idx and len(size_table_um) < MAX_PMK_SIZE_TABLE:
            size_to_idx[skey] = len(size_table_um)
            size_table_um.append(skey)

    extra_sizes: set[tuple[float, float]] = set()
    for _pmk_code, _inst_b, _x_um, _y_um, w_um, h_um in collector.records:
        skey = (max(0.0001, round(float(w_um), 4)), max(0.0001, round(float(h_um), 4)))
        if skey not in size_to_idx:
            extra_sizes.add(skey)
    for skey in sorted(extra_sizes):
        if len(size_table_um) < MAX_PMK_SIZE_TABLE:
            size_to_idx[skey] = len(size_table_um)
            size_table_um.append(skey)

    # (parent_b, leaf_b, x_q, y_q, size_idx, pmk_code)
    normalized: list[tuple[bytes, bytes, int, int, int, int]] = []

    type_counts: dict[str, int] = {k: 0 for k in PMK_KIND_ORDER}
    type_areas: dict[str, float] = {k: 0.0 for k in PMK_KIND_ORDER}
    type_bboxes: dict[str, list[float]] = {}

    for pmk_code, inst_b, x_um, y_um, w_um, h_um in collector.records:
        kind_str = PMK_KIND_FROM_CODE[pmk_code] if 1 <= pmk_code < len(PMK_KIND_FROM_CODE) else "other"
        rw = max(0.0001, round(float(w_um), 4))
        rh = max(0.0001, round(float(h_um), 4))
        sidx = size_to_idx.get((rw, rh), 0)

        clean_b = inst_b.strip(sep_b)
        sep_pos = clean_b.rfind(sep_b)
        if sep_pos >= 0:
            parent_b = clean_b[:sep_pos][:1024]
            leaf_b = clean_b[sep_pos + len(sep_b) :][:1024] or clean_b[:1024]
        else:
            parent_b = b""
            leaf_b = clean_b[:1024] or b"pmk"

        xq = quantize_coord_u16(x_um, x0, x1)
        yq = quantize_coord_u16(y_um, y0, y1)
        normalized.append((parent_b, leaf_b, xq, yq, sidx, pmk_code))

        type_counts[kind_str] += 1
        type_areas[kind_str] += rw * rh
        bb = type_bboxes.get(kind_str)
        if bb is None:
            type_bboxes[kind_str] = [x_um, y_um, x_um + rw, y_um + rh]
        else:
            if x_um < bb[0]:
                bb[0] = x_um
            if y_um < bb[1]:
                bb[1] = y_um
            if x_um + rw > bb[2]:
                bb[2] = x_um + rw
            if y_um + rh > bb[3]:
                bb[3] = y_um + rh

    # Deterministic parent-first sort for cross-ECO parent-level CDC stability
    normalized.sort()

    # 2. Cut deterministic CDC blocks on `parent_path`
    _PMK_CDC_MIN_RAW = 32 * 1024
    _PMK_CDC_TARGET_RAW = 128 * 1024
    _PMK_CDC_MAX_RAW = 512 * 1024

    staged_blocks: list[tuple[list[bytes], array, list[bytes], array, array, array, bytearray, dict[str, int], tuple[int, int, int, int], bytes]] = []
    b_parents: list[bytes] = []
    b_parent_map: dict[bytes, int] = {}
    b_pids = array("H")
    b_leaves: list[bytes] = []
    b_xs = array("H")
    b_ys = array("H")
    b_sids = array("H")
    b_kinds = bytearray()
    b_kind_counts: dict[str, int] = {}
    b_bbox = [65535, 65535, 0, 0]
    b_raw_est = 12

    def _stage_block() -> None:
        nonlocal b_parents, b_parent_map, b_pids, b_leaves, b_xs, b_ys, b_sids, b_kinds, b_kind_counts, b_bbox, b_raw_est
        if not b_leaves:
            return
        staged_blocks.append(
            (b_parents, b_pids, b_leaves, b_xs, b_ys, b_sids, b_kinds, dict(b_kind_counts), (b_bbox[0], b_bbox[1], b_bbox[2], b_bbox[3]), b_parents[0])
        )
        b_parents = []
        b_parent_map = {}
        b_pids = array("H")
        b_leaves = []
        b_xs = array("H")
        b_ys = array("H")
        b_sids = array("H")
        b_kinds = bytearray()
        b_kind_counts = {}
        b_bbox = [65535, 65535, 0, 0]
        b_raw_est = 12

    for parent_b, leaf_b, xq, yq, sidx, pmk_code in normalized:
        need_new_parent = parent_b not in b_parent_map
        est = len(leaf_b) + 13 + (len(parent_b) + 2 if need_new_parent else 0)
        if b_leaves:
            hit_hard = (
                len(b_leaves) >= MAX_PMK_CELLS_PER_BLOCK
                or (need_new_parent and len(b_parents) >= MAX_PMK_PARENTS_PER_BLOCK)
                or b_raw_est + est > _PMK_CDC_MAX_RAW
            )
            hit_cdc = need_new_parent and should_cut_cdc_masked(
                parent_b, b_raw_est, _PMK_CDC_MIN_RAW, _PMK_CDC_TARGET_RAW, _PMK_CDC_MAX_RAW, 0x1F, 0x07
            )
            if hit_hard or hit_cdc:
                _stage_block()
                need_new_parent = True
        if need_new_parent:
            pid = len(b_parents)
            b_parent_map[parent_b] = pid
            b_parents.append(parent_b)
        else:
            pid = b_parent_map[parent_b]
        b_pids.append(pid)
        b_leaves.append(leaf_b)
        b_xs.append(xq)
        b_ys.append(yq)
        b_sids.append(sidx)
        b_kinds.append(pmk_code)
        kind_str = PMK_KIND_FROM_CODE[pmk_code] if 1 <= pmk_code < len(PMK_KIND_FROM_CODE) else "other"
        b_kind_counts[kind_str] = b_kind_counts.get(kind_str, 0) + 1
        if xq < b_bbox[0]:
            b_bbox[0] = xq
        if yq < b_bbox[1]:
            b_bbox[1] = yq
        if xq > b_bbox[2]:
            b_bbox[2] = xq
        if yq > b_bbox[3]:
            b_bbox[3] = yq
        b_raw_est += est
    _stage_block()

    # 3. Encode all CDC blocks (Rust Rayon or Python fallback)
    rs_mod = get_rust_accel()
    eff_workers = min(workers or (os.cpu_count() or 4), 16)
    encoded_pairs: list[tuple[bytes, int]]
    if rs_mod is not None and hasattr(rs_mod, "encode_pmk_blocks_rs"):
        rs_in = [
            (bp, _arr_to_le_bytes(bpids), bl, _arr_to_le_bytes(bxs), _arr_to_le_bytes(bys), _arr_to_le_bytes(bsids), bytes(bk))
            for bp, bpids, bl, bxs, bys, bsids, bk, _kc, _bb, _fp in staged_blocks
        ]
        encoded_pairs = [(bytes(c), int(rl)) for c, rl in rs_mod.encode_pmk_blocks_rs(rs_in, 6, eff_workers)]
    else:
        encoded_pairs = [
            _encode_pmk_block(bp, bpids, bl, bxs, bys, bsids, bk)
            for bp, bpids, bl, bxs, bys, bsids, bk, _kc, _bb, _fp in staged_blocks
        ]

    total_uncompressed = sum(rl for _, rl in encoded_pairs)
    # 1 CDC block = 1 CAS part when <= 1024 blocks; else CDC-group
    if len(encoded_pairs) <= 1024:
        part_bodies = [c for c, _ in encoded_pairs]
        locs = [(pno, 0, len(c)) for pno, (c, _) in enumerate(encoded_pairs)]
    else:
        cdc_in = [
            (fp.decode("utf-8", "replace"), f"{fp.decode('utf-8', 'replace')}:{i}", encoded_pairs[i][0])
            for i, (*_, fp) in enumerate(staged_blocks)
        ]
        locs, part_bodies = pack_blocks_into_cdc_parts(
            cdc_in,
            max_part_body_bytes=MAX_PMK_PACK_BODY_BYTES,
            max_parts=1024,
        )

    block_refs: list[PmkPackBlockRef] = []
    for i, (_bp, _bpids, bl, _bxs, _bys, _bsids, _bk, kc, bbq, _fp) in enumerate(staged_blocks):
        pno, off, blen = locs[i]
        block_refs.append(
            PmkPackBlockRef(
                part_no=pno,
                offset=off,
                length=blen,
                cell_count=len(bl),
                kind_counts=kc,
                bbox_q=bbq,
            )
        )

    part_refs: list[PmkPackPartRef] = []
    built_parts: list[tuple[int, bytes, str]] = []
    for pno, body_b in enumerate(part_bodies):
        framed = pack_pmk_frame(PMK_ARTIFACT_TYPE_PART, body_b)
        digest = sha256(framed).hexdigest()
        part_refs.append(PmkPackPartRef(part_no=pno, sha256=digest, byte_length=len(framed)))
        built_parts.append((pno, framed, digest))

    type_summaries: list[PmkTypeSummary] = []
    total_area = 0.0
    for k in PMK_KIND_ORDER:
        cnt = type_counts[k]
        if cnt <= 0:
            continue
        area_v = round(type_areas[k], 2)
        total_area += type_areas[k]
        bb = type_bboxes.get(k)
        type_summaries.append(
            PmkTypeSummary(
                kind=k,
                count=cnt,
                area_um2=area_v,
                bbox_um=(round(bb[0], 3), round(bb[1], 3), round(bb[2], 3), round(bb[3], 3)) if bb else None,
            )
        )

    pid_str = pack_id
    if not pid_str:
        h = sha256()
        h.update(fp_ver.encode("utf-8"))
        h.update(b"|")
        h.update((design_stage or "").encode("utf-8"))
        h.update(b"|")
        for _, _, d in built_parts:
            h.update(d.encode("ascii"))
        pid_str = str(UUID(bytes=h.digest()[:16]))

    index = PmkPackIndex(
        pack_id=pid_str,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        hier_separator=hier_separator or "/",
        die_bbox_um=(round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)),
        size_table_um=size_table_um,
        type_summaries=type_summaries,
        blocks=block_refs,
        parts=part_refs,
        totals=PmkPackTotals(
            cell_count=len(normalized),
            area_um2=round(total_area, 2),
            uncompressed_bytes=total_uncompressed,
        ),
    )
    idx_json = json.dumps(index.model_dump(mode="json"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_comp = compress_zlib_deterministic(idx_json, 6)
    idx_framed = pack_pmk_frame(PMK_ARTIFACT_TYPE_INDEX, idx_comp)
    idx_sha = sha256(idx_framed).hexdigest()
    return BuiltPmkPack(
        index=index,
        index_bytes=idx_framed,
        index_sha256=idx_sha,
        parts=built_parts,
    )


def assemble_pmk_pack_from_rust(
    rs_pmk: dict[str, Any],
    *,
    fp_ver: str,
    design_name: str,
    die_bbox_um: tuple[float, float, float, float],
    hier_separator: str = "/",
    design_stage: str | None = None,
    pack_id: str | None = None,
) -> tuple[BuiltPmkPack | None, dict[str, Any]]:
    """Wrap pre-encoded Rust CDC `DAFPPMK1` parts into `(BuiltPmkPack | None, scene_pmk_stats)`."""
    total_cells = int(rs_pmk.get("total_cells") or 0)
    if total_cells <= 0:
        return None, {}
    x0, y0, x1, y1 = die_bbox_um
    tc_arr = rs_pmk["type_counts"]
    ta_arr = rs_pmk["type_areas"]
    tb_arr = rs_pmk["type_bboxes"]

    counts_map: dict[str, int] = {}
    areas_map: dict[str, float] = {}
    type_summaries: list[PmkTypeSummary] = []
    total_area = 0.0
    for code in range(1, len(PMK_KIND_FROM_CODE)):
        cnt = int(tc_arr[code])
        if cnt <= 0:
            continue
        k = PMK_KIND_FROM_CODE[code]
        a = float(ta_arr[code])
        counts_map[k] = cnt
        areas_map[k] = round(a, 2)
        total_area += a
        bb = tb_arr[code]
        type_summaries.append(
            PmkTypeSummary(
                kind=k,
                count=cnt,
                area_um2=round(a, 2),
                bbox_um=(round(float(bb[0]), 3), round(float(bb[1]), 3), round(float(bb[2]), 3), round(float(bb[3]), 3))
                if bb is not None
                else None,
            )
        )
    pmk_stats: dict[str, Any] = {
        "pmk_total_count": total_cells,
        "pmk_total_area_um2": round(total_area, 2),
        "pmk_counts": counts_map,
        "pmk_area_um2": areas_map,
    }

    block_refs: list[PmkPackBlockRef] = []
    for pno, off, blen, cnt, kc_arr, bbq in rs_pmk["blocks"]:
        kc_dict: dict[str, int] = {}
        for code in range(1, len(PMK_KIND_FROM_CODE)):
            cv = int(kc_arr[code])
            if cv > 0:
                kc_dict[PMK_KIND_FROM_CODE[code]] = cv
        block_refs.append(
            PmkPackBlockRef(
                part_no=int(pno),
                offset=int(off),
                length=int(blen),
                cell_count=int(cnt),
                kind_counts=kc_dict,
                bbox_q=(int(bbq[0]), int(bbq[1]), int(bbq[2]), int(bbq[3])),
            )
        )

    built_parts: list[tuple[int, bytes, str]] = [
        (int(pno), bytes(frame), str(digest)) for pno, frame, digest in rs_pmk["parts"]
    ]
    part_refs = [
        PmkPackPartRef(part_no=pno, sha256=digest, byte_length=len(frame))
        for pno, frame, digest in built_parts
    ]

    pid_str = pack_id
    if not pid_str:
        h = sha256()
        h.update(fp_ver.encode("utf-8"))
        h.update(b"|")
        h.update((design_stage or "").encode("utf-8"))
        h.update(b"|")
        for _, _, d in built_parts:
            h.update(d.encode("ascii"))
        pid_str = str(UUID(bytes=h.digest()[:16]))

    index = PmkPackIndex(
        pack_id=pid_str,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        hier_separator=hier_separator or "/",
        die_bbox_um=(round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)),
        size_table_um=[(float(w), float(h)) for w, h in rs_pmk["size_table_um"]],
        type_summaries=type_summaries,
        blocks=block_refs,
        parts=part_refs,
        totals=PmkPackTotals(
            cell_count=total_cells,
            area_um2=round(total_area, 2),
            uncompressed_bytes=int(rs_pmk["uncompressed_bytes"]),
        ),
    )
    idx_json = json.dumps(index.model_dump(mode="json"), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    idx_comp = compress_zlib_deterministic(idx_json, 6)
    idx_framed = pack_pmk_frame(PMK_ARTIFACT_TYPE_INDEX, idx_comp)
    idx_sha = sha256(idx_framed).hexdigest()
    return (
        BuiltPmkPack(
            index=index,
            index_bytes=idx_framed,
            index_sha256=idx_sha,
            parts=built_parts,
        ),
        pmk_stats,
    )


def build_pmk_scene_stats(collector: PmkCellCollector) -> dict[str, Any]:
    """Build compact FloorplanScene.stats PMK summary keys (empty dict when 0 PMK cells)."""
    if not collector.records:
        return {}
    counts: dict[str, int] = {}
    areas: dict[str, float] = {}
    total_cnt = 0
    total_area = 0.0
    for code in range(1, len(PMK_KIND_FROM_CODE)):
        cnt = collector.counts_by_code[code]
        if cnt <= 0:
            continue
        k = PMK_KIND_FROM_CODE[code]
        a = collector.area_by_code[code]
        counts[k] = cnt
        areas[k] = round(a, 2)
        total_cnt += cnt
        total_area += a
    if total_cnt <= 0:
        return {}
    return {
        "pmk_total_count": total_cnt,
        "pmk_total_area_um2": round(total_area, 2),
        "pmk_counts": counts,
        "pmk_area_um2": areas,
    }


__all__ = [
    "BuiltPmkPack",
    "DecodedPmkBlock",
    "MAX_PMK_CELLS_PER_BLOCK",
    "MAX_PMK_INDEX_UNCOMPRESSED_BYTES",
    "MAX_PMK_PACK_ARTIFACT_BYTES",
    "MAX_PMK_PACK_BODY_BYTES",
    "PMK_ARTIFACT_TYPE_INDEX",
    "PMK_ARTIFACT_TYPE_PART",
    "PMK_BLOCK_HEADER",
    "PMK_KIND_AON",
    "PMK_KIND_ELS",
    "PMK_KIND_FROM_CODE",
    "PMK_KIND_ISO",
    "PMK_KIND_LS",
    "PMK_KIND_ORDER",
    "PMK_KIND_OTHER",
    "PMK_KIND_PSW",
    "PMK_KIND_RET",
    "PMK_KIND_TO_CODE",
    "PMK_PACK_FORMAT",
    "PMK_PACK_FORMAT_VERSION",
    "PMK_PACK_HEADER",
    "PMK_PACK_HEADER_SIZE",
    "PMK_PACK_MAGIC",
    "PmkCellCollector",
    "PmkPackBlockRef",
    "PmkPackIndex",
    "PmkPackPartRef",
    "PmkPackTotals",
    "PmkTypeSummary",
    "build_pmk_pack",
    "build_pmk_scene_stats",
    "decode_pmk_block",
    "decode_pmk_index_artifact",
    "dequantize_coord_u16",
    "pack_pmk_frame",
    "quantize_coord_u16",
    "unpack_pmk_frame",
]
