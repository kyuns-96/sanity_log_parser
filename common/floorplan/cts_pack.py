"""EDA Clock Tree Pack (`DAFPCTS1` v1) codec & strict validator.

DATA & SECURITY CONTRACT (updated 2026-12-09):
- Stores clock tree topology (node_id/parent_id/depth/role/coords/timing/fanout),
  sink-pin coordinates/depth/timing/bound affiliation, sink FF/Latch/Macro instance names
  (front-coded `sink_names` blocks, consistent with `DAFPNAME` v1), Floorplan Bound polygons,
  Hard Macro CLK pin summaries, and clock-net (`+ USE CLOCK`) routed wire geometry.
- NEVER stores library cell master names (Vth / drive), signal net names,
  PG (`SPECIALNETS`) geometry, or raw DEF/LEF text.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB so both `di_design_artifact`
  (`artifact_kind='clock_tree'`) and temporary JSONB fallback accept it with zero schema changes.
"""
from __future__ import annotations

from array import array
from dataclasses import dataclass
from hashlib import sha256
import json
import os
import struct
import sys
from typing import Any, Literal
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    PACK_FRAME_HEADER as CTS_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as CTS_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable,
    pack_blocks_into_cdc_parts,
    should_cut_cdc_item,
)
from ._rust_accel import get_rust_accel

CTS_PACK_MAGIC = b"DAFPCTS1"

CTS_PACK_FORMAT = "design-atlas.fp-cts"
CTS_PACK_FORMAT_VERSION = 1
CTS_ARTIFACT_TYPE_INDEX = 1
CTS_ARTIFACT_TYPE_PART = 2

MAX_CTS_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_CTS_PACK_BODY_BYTES = MAX_CTS_PACK_ARTIFACT_BYTES - CTS_PACK_HEADER_SIZE
MAX_CTS_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024  # 16 MiB zip-bomb guard

_CTS_FRAME_SPEC = PackFrameSpec(
    magic=CTS_PACK_MAGIC,
    label="CTS pack",
    max_artifact_bytes=MAX_CTS_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_cts_pack",
    too_large_code="cts_pack_too_large",
    inflate_overflow_code="invalid_cts_pack",
    inflate_overflow_status=422,
    require_eof=True,
)
MAX_CTS_BLOCK_ITEMS = 120_000  # Keeps every compressed SoA block safely below 3.5 MiB
MAX_CTS_SINK_NAME_LEN = 512
TARGET_RAW_BYTES_PER_SINK_NAME_BLOCK = 2 * 1024 * 1024  # Flush sink_names block early for long paths

CTS_NO_TIMING_I32 = -2_147_483_648
CTS_NO_SKEW_I16 = -32_768
CTS_NO_BOUND = 65_535
CTS_NO_SKEW_GROUP = 65_535

# Role enum stored in u8
CTS_ROLE_ROOT = 0
CTS_ROLE_BUF = 1
CTS_ROLE_INV = 2
CTS_ROLE_ICG = 3
CTS_ROLE_MUX = 4
CTS_ROLE_DIV = 5
CTS_ROLE_LOGIC = 6

CTS_ROLE_NAME_TO_ID: dict[str, int] = {
    "root": CTS_ROLE_ROOT,
    "buf": CTS_ROLE_BUF,
    "buffer": CTS_ROLE_BUF,
    "inv": CTS_ROLE_INV,
    "inverter": CTS_ROLE_INV,
    "icg": CTS_ROLE_ICG,
    "clock_gate": CTS_ROLE_ICG,
    "cg": CTS_ROLE_ICG,
    "mux": CTS_ROLE_MUX,
    "div": CTS_ROLE_DIV,
    "divider": CTS_ROLE_DIV,
    "logic": CTS_ROLE_LOGIC,
}
CTS_ROLE_ID_TO_NAME: tuple[str, ...] = ("root", "buf", "inv", "icg", "mux", "div", "logic")

# Node flags (u8)
CTS_NODE_FLAG_RECONVERGENT = 1 << 0
CTS_NODE_FLAG_OUT_OF_BOUND = 1 << 1
CTS_NODE_FLAG_SLEW_VIOL = 1 << 2

# Sink flags (u8)
CTS_SINK_FLAG_MACRO_CLK = 1 << 0
CTS_SINK_FLAG_LATCH = 1 << 1
CTS_SINK_FLAG_OUT_OF_BOUND = 1 << 2
CTS_SINK_FLAG_SKEW_OUTLIER = 1 << 3
CTS_SINK_FLAG_SLEW_VIOL = 1 << 4

# Route flags (u8)
CTS_ROUTE_FLAG_TRUNK = 1 << 0
CTS_ROUTE_FLAG_LEAF = 1 << 1
CTS_ROUTE_FLAG_NDR = 1 << 2
CTS_ROUTE_FLAG_SHIELD = 1 << 3


def _sanitize_sink_name(value: str) -> str:
    s = value.strip()
    if not s:
        return ""
    if not _is_printable(s):
        s = "".join(ch for ch in s if ord(ch) >= 32 and ord(ch) != 127)
    return s[:MAX_CTS_SINK_NAME_LEN]


def quantize_coord_u16(val: float, lo: float, hi: float) -> int:
    span = hi - lo
    if span <= 1e-9:
        return 0
    q = int(round(((val - lo) / span) * 65535.0))
    return 0 if q < 0 else (65535 if q > 65535 else q)


def dequantize_coord_u16(q: int, lo: float, hi: float) -> float:
    return lo + (float(q) / 65535.0) * (hi - lo)


CtsClockOrigin = Literal[
    "sdc",
    "def",
    "inferred_port",
    "inferred_macro",
    "inferred_pll",
    "inferred_divider",
    "inferred_source",
]
CtsClockPolicyMode = Literal["sdc_strict", "include_inferred", "def_infer"]
CtsUnmatchedClockKind = Literal[
    "unmatched_port",
    "inferred_macro",
    "inferred_pll",
    "inferred_divider",
    "inferred_source",
]


class CtsHistogram(BaseModel):
    model_config = ConfigDict(extra="forbid")
    min_val: float
    bin_width: float = Field(gt=0)
    counts: list[int] = Field(default_factory=list, max_length=256)


class CtsClockSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=65_534)
    name: str = Field(min_length=1, max_length=256)
    root_pin: str = Field(default="", max_length=256)
    root_x: float
    root_y: float
    is_generated: bool = False
    clock_origin: CtsClockOrigin = "sdc"
    parent_clock_id: int | None = Field(default=None, ge=0, le=65_534)
    parent_clock_ids: list[int] = Field(default_factory=list, max_length=64)
    master_clock_id: int | None = Field(default=None, ge=0, le=65_534)
    gen_rule: str = Field(default="", max_length=32)
    period_ns: float | None = Field(default=None, gt=0)
    source_tool: Literal["icc2", "fc", "innovus", "def", "mixed"] = "def"
    corner: str = Field(default="", max_length=120)
    has_timing: bool = False
    cell_count: int = Field(ge=0)
    sink_count: int = Field(ge=0)
    macro_sink_count: int = Field(ge=0, default=0)
    route_seg_count: int = Field(ge=0, default=0)
    trunk_seg_count: int = Field(ge=0, default=0)
    min_depth: int = Field(ge=0, le=255, default=0)
    max_depth: int = Field(ge=0, le=255, default=0)
    min_latency_ps: float | None = None
    median_latency_ps: float | None = None
    max_latency_ps: float | None = None
    global_skew_ps: float | None = None
    max_slew_ps: float | None = None
    out_of_bound_sinks: int = Field(ge=0, default=0)
    depth_hist: list[int] = Field(default_factory=list, max_length=128)
    latency_hist: CtsHistogram | None = None
    skew_hist: CtsHistogram | None = None
    skew_groups: list[str] = Field(default_factory=list, max_length=128)

    @model_validator(mode="after")
    def _check_strings(self) -> "CtsClockSummary":
        if (
            not _is_printable(self.name)
            or not _is_printable(self.root_pin)
            or not _is_printable(self.corner)
            or not _is_printable(self.gen_rule)
        ):
            raise ValueError("Clock summary text fields must contain only printable characters.")
        for sg in self.skew_groups:
            if not _is_printable(sg):
                raise ValueError("Skew group name must be printable.")
        return self


class CtsUnmatchedClockSummary(BaseModel):
    """Anonymized physical/unmatched `+ USE CLOCK` net diagnostic preserved without creating bogus SDC clocks.

    SECURITY BOUNDARY: `source_label` stores ONLY top-level DEF port names, Hard Macro `inst/pin` labels,
    or anonymized labels (`inferred_div_#N` / `inferred_src_#N`) — never std-cell/FF leaf instance names
    or arbitrary DEF signal net names.
    """
    model_config = ConfigDict(extra="forbid")
    kind: CtsUnmatchedClockKind
    source_label: str = Field(min_length=1, max_length=256)
    root_x: float
    root_y: float
    bbox_um: tuple[float, float, float, float] | None = None
    parent_clock_ids: list[int] = Field(default_factory=list, max_length=64)
    net_count: int = Field(ge=0, default=1)
    cell_count: int = Field(ge=0, default=0)
    sink_count: int = Field(ge=0, default=0)
    macro_sink_count: int = Field(ge=0, default=0)
    route_seg_count: int = Field(ge=0, default=0)
    wirelength_um: float = Field(ge=0.0, default=0.0)
    metal_layers: list[str] = Field(default_factory=list, max_length=32)
    promoted_clock_id: int | None = Field(default=None, ge=0, le=65_534)

    @model_validator(mode="after")
    def _check_unmatched_strings(self) -> "CtsUnmatchedClockSummary":
        if not _is_printable(self.source_label):
            raise ValueError("Unmatched clock source_label must be printable.")
        for lay in self.metal_layers:
            if not _is_printable(lay):
                raise ValueError("Unmatched clock metal_layers must be printable.")
        return self


class CtsClockSet(BaseModel):
    """Multi-clock ownership group for shared MUX/reconvergent subtrees.

    Nodes, sinks, routes, and macro_sinks whose `clock_id` equals `CtsClockSet.id`
    belong simultaneously to every real clock listed in `clock_ids` without duplicating
    SoA rows. `id` is allocated strictly disjoint from `CtsClockSummary.id`.
    Optional `depth_offsets` (1-to-1 with `clock_ids`) records each member clock's exact
    constant depth offset relative to `primary_clock_id` (`depth(v, c) = base_depth(v) + offset`),
    preserving exact per-clock depth with 0 extra bytes in the binary SoA.
    """
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=65_534)
    clock_ids: list[int] = Field(min_length=2, max_length=256)
    primary_clock_id: int = Field(ge=0, le=65_534)
    depth_offsets: list[int] = Field(default_factory=list, max_length=256)


class CtsBoundSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=65_534)
    name: str = Field(min_length=1, max_length=256)
    bound_type: Literal["fence", "guide", "soft", "exclusive", "movebound", "region"] = "region"
    polygons: list[list[tuple[float, float]]] = Field(min_length=1, max_length=64)
    member_patterns: list[str] = Field(default_factory=list, max_length=64)
    sink_count: int = Field(ge=0, default=0)
    violation_sink_count: int = Field(ge=0, default=0)
    clock_cell_count: int = Field(ge=0, default=0)

    @model_validator(mode="after")
    def _check_bound(self) -> "CtsBoundSummary":
        if not _is_printable(self.name):
            raise ValueError("Bound name must be printable.")
        for poly in self.polygons:
            if len(poly) < 3 or len(poly) > 256:
                raise ValueError("Bound polygon must have 3..256 vertices.")
        return self


class CtsMacroSink(BaseModel):
    model_config = ConfigDict(extra="forbid")
    macro_inst: str = Field(min_length=1, max_length=512)
    pin_name: str = Field(default="CLK", max_length=128)
    clock_id: int = Field(ge=0, le=65_534)
    parent_node_id: int = Field(ge=-1)
    depth: int = Field(ge=0, le=255)
    x: float
    y: float
    arrival_ps: float | None = None
    skew_ps: float | None = None
    slew_ps: float | None = None
    bound_id: int = Field(ge=0, le=CTS_NO_BOUND, default=CTS_NO_BOUND)
    out_of_bound: bool = False


class CtsPackBlockRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["nodes", "sinks", "routes", "sink_names"]
    part_no: int = Field(ge=0, le=65_535)
    offset: int = Field(ge=0)
    length: int = Field(gt=0)
    item_count: int = Field(ge=0)


class CtsPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=CTS_PACK_HEADER_SIZE, le=MAX_CTS_PACK_ARTIFACT_BYTES)


class CtsPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    clock_count: int = Field(ge=0)
    bound_count: int = Field(ge=0)
    node_count: int = Field(ge=0)
    sink_count: int = Field(ge=0)
    macro_sink_count: int = Field(ge=0)
    route_seg_count: int = Field(ge=0)
    trunk_seg_count: int = Field(ge=0)
    max_depth: int = Field(ge=0, le=255)
    global_worst_skew_ps: float | None = None
    out_of_bound_sinks: int = Field(ge=0, default=0)
    uncompressed_bytes: int = Field(ge=0)


class CtsPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-cts"] = CTS_PACK_FORMAT
    format_version: Literal[1] = CTS_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    source_tool: Literal["icc2", "fc", "innovus", "def", "mixed"] = "def"
    routing_mode: Literal["full", "trunk", "none"] = "full"
    corner: str = Field(default="", max_length=120)
    die_bbox_um: tuple[float, float, float, float]
    metal_layers: list[str] = Field(default_factory=list, max_length=64)
    wire_widths_um: list[float] = Field(default_factory=list, max_length=256)
    skew_groups: list[str] = Field(default_factory=list, max_length=512)
    clocks: list[CtsClockSummary] = Field(default_factory=list, max_length=256)
    clock_sets: list[CtsClockSet] = Field(default_factory=list, max_length=2048)
    clock_policy: CtsClockPolicyMode | None = None
    unmatched_clock_nets: list[CtsUnmatchedClockSummary] = Field(default_factory=list, max_length=512)
    bounds: list[CtsBoundSummary] = Field(default_factory=list, max_length=1000)
    macro_sinks: list[CtsMacroSink] = Field(default_factory=list, max_length=4000)
    blocks: list[CtsPackBlockRef] = Field(default_factory=list, max_length=4096)
    parts: list[CtsPackPartRef] = Field(default_factory=list, max_length=1024)
    totals: CtsPackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "CtsPackIndex":
        if not _is_printable(self.fp_ver) or not _is_printable(self.design_name) or not _is_printable(self.corner):
            raise ValueError("fp_ver, design_name, and corner must be printable.")
        if self.design_stage is not None and not _is_printable(self.design_stage):
            raise ValueError("design_stage must be printable.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        for lay in self.metal_layers:
            if not _is_printable(lay):
                raise ValueError("metal_layers entries must be printable.")
        real_clock_ids = {c.id for c in self.clocks}
        for c in self.clocks:
            if c.parent_clock_ids:
                if len(set(c.parent_clock_ids)) != len(c.parent_clock_ids):
                    raise ValueError(f"clock {c.id} has duplicate parent_clock_ids.")
                for pid in c.parent_clock_ids:
                    if pid == c.id or pid not in real_clock_ids:
                        raise ValueError(f"clock {c.id} has invalid parent_clock_id {pid} in parent_clock_ids.")
        seen_set_ids: set[int] = set()
        for cs in self.clock_sets:
            if cs.id in real_clock_ids or cs.id in seen_set_ids:
                raise ValueError(f"clock_set id {cs.id} collides with an existing clock or clock_set id.")
            seen_set_ids.add(cs.id)
            if len(set(cs.clock_ids)) != len(cs.clock_ids):
                raise ValueError(f"clock_set {cs.id} has duplicate member clock_ids.")
            for mid in cs.clock_ids:
                if mid not in real_clock_ids:
                    raise ValueError(f"clock_set {cs.id} references unknown clock_id {mid}.")
            if cs.primary_clock_id not in cs.clock_ids:
                raise ValueError(f"clock_set {cs.id} primary_clock_id {cs.primary_clock_id} must be in clock_ids.")
            if cs.depth_offsets:
                if len(cs.depth_offsets) != len(cs.clock_ids):
                    raise ValueError(f"clock_set {cs.id} depth_offsets length must match clock_ids.")
                for off in cs.depth_offsets:
                    if off < -255 or off > 255:
                        raise ValueError(f"clock_set {cs.id} depth_offset {off} out of range [-255, 255].")
        for um in self.unmatched_clock_nets:
            if len(set(um.parent_clock_ids)) != len(um.parent_clock_ids):
                raise ValueError(f"unmatched clock {um.source_label} has duplicate parent_clock_ids.")
            for pid in um.parent_clock_ids:
                if pid not in real_clock_ids:
                    raise ValueError(f"unmatched clock {um.source_label} references unknown parent_clock_id {pid}.")
            if um.promoted_clock_id is not None and um.promoted_clock_id not in real_clock_ids:
                raise ValueError(
                    f"unmatched clock {um.source_label} references unknown promoted_clock_id {um.promoted_clock_id}."
                )
        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - CTS_PACK_HEADER_SIZE
        for blk in self.blocks:
            if blk.part_no not in part_limits:
                raise ValueError(f"block references unknown part_no {blk.part_no}.")
            if blk.offset + blk.length > part_limits[blk.part_no]:
                raise ValueError(f"block slice [{blk.offset}:{blk.offset + blk.length}] exceeds part {blk.part_no}.")
        sink_block_items = sum(blk.item_count for blk in self.blocks if blk.kind == "sinks")
        sink_name_block_items = sum(blk.item_count for blk in self.blocks if blk.kind == "sink_names")
        if sink_name_block_items > 0 and sink_name_block_items != sink_block_items:
            raise ValueError(
                f"sink_names block item_count ({sink_name_block_items}) must equal sinks item_count ({sink_block_items})."
            )
        return self


@dataclass(frozen=True)
class BuiltCtsPack:
    index: CtsPackIndex
    index_bytes: bytes
    index_sha256: str
    parts: list[tuple[int, bytes, str]]  # (part_no, raw_framed_bytes, sha256_hex)

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(b) for _, b, _ in self.parts)


def pack_cts_frame(artifact_type: int, body: bytes) -> bytes:
    return _CTS_FRAME_SPEC.pack(artifact_type, body)


def unpack_cts_frame(raw: bytes) -> tuple[int, int, bytes]:
    return _CTS_FRAME_SPEC.unpack(raw)


def decode_cts_index_artifact(raw: bytes) -> CtsPackIndex:
    return _CTS_FRAME_SPEC.decode_index(
        raw,
        CtsPackIndex,
        max_uncompressed_bytes=MAX_CTS_INDEX_UNCOMPRESSED_BYTES,
    )


def _arr_to_le_bytes(arr: array) -> bytes:
    if sys.byteorder != "little" and arr.itemsize > 1:
        cp = array(arr.typecode, arr)
        cp.byteswap()
        return cp.tobytes()
    return arr.tobytes()


def encode_cts_nodes_block(rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int, int, int, int]]) -> tuple[bytes, int]:
    """Encode clock tree cell nodes (alignment-ordered SoA) into zlib bytes.

    Row tuple: (node_id, parent_id, arrival_0p1ps, sink_count,
                clock_id, skew_group_id, x_q, y_q, slew_0p1ps, fanout, bound_id,
                depth, role, flags)
    """
    n = len(rows)
    node_id = array("I")
    parent_id = array("i")
    arrival = array("i")
    sink_count = array("I")
    clock_id = array("H")
    skew_gid = array("H")
    xq = array("H")
    yq = array("H")
    slew = array("H")
    fanout = array("H")
    bound_id = array("H")
    depth = array("B")
    role = array("B")
    flags = array("B")
    for r in rows:
        node_id.append(r[0])
        parent_id.append(r[1])
        arrival.append(r[2])
        sink_count.append(r[3])
        clock_id.append(r[4])
        skew_gid.append(r[5])
        xq.append(r[6])
        yq.append(r[7])
        slew.append(r[8])
        fanout.append(r[9])
        bound_id.append(r[10])
        depth.append(r[11])
        role.append(r[12])
        flags.append(r[13])
    raw = b"".join([
        struct.pack("<I", n),
        _arr_to_le_bytes(node_id),
        _arr_to_le_bytes(parent_id),
        _arr_to_le_bytes(arrival),
        _arr_to_le_bytes(sink_count),
        _arr_to_le_bytes(clock_id),
        _arr_to_le_bytes(skew_gid),
        _arr_to_le_bytes(xq),
        _arr_to_le_bytes(yq),
        _arr_to_le_bytes(slew),
        _arr_to_le_bytes(fanout),
        _arr_to_le_bytes(bound_id),
        _arr_to_le_bytes(depth),
        _arr_to_le_bytes(role),
        _arr_to_le_bytes(flags),
    ])
    return compress_zlib_deterministic(raw, 6), len(raw)


def encode_cts_sinks_block(rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int]]) -> tuple[bytes, int]:
    """Encode clock sink pins (alignment-ordered SoA) into zlib bytes.

    Row tuple: (parent_node_id, arrival_0p1ps,
                clock_id, skew_group_id, x_q, y_q, skew_0p1ps, slew_0p1ps, bound_id,
                depth, flags)
    """
    n = len(rows)
    parent_id = array("i")
    arrival = array("i")
    clock_id = array("H")
    skew_gid = array("H")
    xq = array("H")
    yq = array("H")
    skew = array("h")
    slew = array("H")
    bound_id = array("H")
    depth = array("B")
    flags = array("B")
    for r in rows:
        parent_id.append(r[0])
        arrival.append(r[1])
        clock_id.append(r[2])
        skew_gid.append(r[3])
        xq.append(r[4])
        yq.append(r[5])
        skew.append(r[6])
        slew.append(r[7])
        bound_id.append(r[8])
        depth.append(r[9])
        flags.append(r[10])
    raw = b"".join([
        struct.pack("<I", n),
        _arr_to_le_bytes(parent_id),
        _arr_to_le_bytes(arrival),
        _arr_to_le_bytes(clock_id),
        _arr_to_le_bytes(skew_gid),
        _arr_to_le_bytes(xq),
        _arr_to_le_bytes(yq),
        _arr_to_le_bytes(skew),
        _arr_to_le_bytes(slew),
        _arr_to_le_bytes(bound_id),
        _arr_to_le_bytes(depth),
        _arr_to_le_bytes(flags),
    ])
    return compress_zlib_deterministic(raw, 6), len(raw)


def encode_cts_routes_block(rows: list[tuple[int, int, int, int, int, int, int, int, int]]) -> tuple[bytes, int]:
    """Encode clock routed wire segments (alignment-ordered SoA) into zlib bytes.

    Row tuple: (clock_id, x0_q, y0_q, x1_q, y1_q, depth, layer_idx, width_idx, flags)
    """
    n = len(rows)
    clock_id = array("H")
    x0q = array("H")
    y0q = array("H")
    x1q = array("H")
    y1q = array("H")
    depth = array("B")
    layer_idx = array("B")
    width_idx = array("B")
    flags = array("B")
    for r in rows:
        clock_id.append(r[0])
        x0q.append(r[1])
        y0q.append(r[2])
        x1q.append(r[3])
        y1q.append(r[4])
        depth.append(r[5])
        layer_idx.append(r[6])
        width_idx.append(r[7])
        flags.append(r[8])
    raw = b"".join([
        struct.pack("<I", n),
        _arr_to_le_bytes(clock_id),
        _arr_to_le_bytes(x0q),
        _arr_to_le_bytes(y0q),
        _arr_to_le_bytes(x1q),
        _arr_to_le_bytes(y1q),
        _arr_to_le_bytes(depth),
        _arr_to_le_bytes(layer_idx),
        _arr_to_le_bytes(width_idx),
        _arr_to_le_bytes(flags),
    ])
    return compress_zlib_deterministic(raw, 6), len(raw)


def encode_cts_sink_names_block(names: list[str]) -> tuple[bytes, int]:
    """Encode front-coded UTF-8 sink instance names (1-to-1 with `sinks` order) into zlib bytes.

    Layout:
      u32 LE n
      repeat n times:
        u16 LE prefix_len (shared UTF-8 byte prefix with previous non-empty entry)
        u16 LE suffix_len
        bytes[suffix_len]
    """
    n = len(names)
    out = bytearray()
    out.extend(struct.pack("<I", n))
    prev = b""
    for raw_name in names:
        clean = _sanitize_sink_name(raw_name)
        cur = clean.encode("utf-8") if clean else b""
        if not cur:
            out.extend(b"\x00\x00\x00\x00")
            continue
        lim = min(len(prev), len(cur), 65_535)
        plen = 0
        while plen < lim and prev[plen] == cur[plen]:
            plen += 1
        suffix = cur[plen:]
        if len(suffix) > 65_535:
            suffix = suffix[:65_535]
            cur = prev[:plen] + suffix
        out.extend(struct.pack("<HH", plen, len(suffix)))
        out.extend(suffix)
        prev = cur
    raw = bytes(out)
    return compress_zlib_deterministic(raw, 6), len(raw)


def build_cts_pack_artifacts(
    *,
    fp_ver: str,
    design_name: str,
    source_tool: Literal["icc2", "fc", "innovus", "def", "mixed"],
    routing_mode: Literal["full", "trunk", "none"],
    corner: str,
    die_bbox_um: tuple[float, float, float, float],
    metal_layers: list[str],
    wire_widths_um: list[float],
    skew_groups: list[str],
    clocks: list[CtsClockSummary],
    bounds: list[CtsBoundSummary],
    macro_sinks: list[CtsMacroSink],
    node_rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int, int, int, int]],
    sink_rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int]],
    route_rows: list[tuple[int, int, int, int, int, int, int, int, int]],
    sink_names: list[str] | None = None,
    clock_sets: list[CtsClockSet] | None = None,
    clock_policy: CtsClockPolicyMode | None = None,
    unmatched_clock_nets: list[CtsUnmatchedClockSummary] | None = None,
    design_stage: str | None = None,
    pack_id: str | None = None,
    unique_sink_count: int | None = None,
    unique_macro_sink_count: int | None = None,
    unique_oob_sinks: int | None = None,
    workers: int | None = None,
) -> BuiltCtsPack:
    """Assemble validated `DAFPCTS1` v1 index + per-clock CDC CAS data part artifacts (each <= 3.5 MiB)."""
    explicit_pid = (pack_id or "").strip() or None
    _CTS_CDC_MIN = 4_096
    _CTS_CDC_TARGET = 12_288
    _CTS_CDC_MAX = 32_768

    def _cdc_partition_by_clock(
        rows: list[Any],
        *,
        clock_idx: int,
        key_fn: Any,
        max_items: int = _CTS_CDC_MAX,
    ) -> list[tuple[int, int, int]]:
        """Return `(clock_id, start, end)` slices isolated per `clock_id` with deterministic CDC boundaries."""
        n = len(rows)
        if n == 0:
            return []
        out: list[tuple[int, int, int]] = []
        cur_clk = rows[0][clock_idx]
        cur_start = 0
        for i in range(1, n):
            r = rows[i]
            clk = r[clock_idx]
            cur_len = i - cur_start
            if clk != cur_clk or should_cut_cdc_item(key_fn(r), cur_len, _CTS_CDC_MIN, _CTS_CDC_TARGET, max_items):
                out.append((cur_clk, cur_start, i))
                cur_clk = clk
                cur_start = i
        out.append((cur_clk, cur_start, n))
        return out

    # Sort for maximum zlib locality and deterministic per-clock CDC boundaries
    sorted_nodes = sorted(node_rows, key=lambda r: (r[4], r[11], r[1], r[0]))
    node_slices = _cdc_partition_by_clock(
        sorted_nodes,
        clock_idx=4,
        key_fn=lambda r: f"n:{r[4]}:{r[6]}:{r[7]}:{r[11]}".encode("ascii"),
    )
    node_chunks = [sorted_nodes[s:e] for _, s, e in node_slices]

    if sink_names is not None:
        if len(sink_names) != len(sink_rows):
            raise ValueError(f"sink_names length ({len(sink_names)}) must match sink_rows length ({len(sink_rows)}).")
        norm_sink_names = [_sanitize_sink_name(nm) for nm in sink_names]
        has_any_sink_name = any(norm_sink_names)
        sink_order = sorted(
            range(len(sink_rows)),
            key=lambda idx: (
                sink_rows[idx][2],
                sink_rows[idx][0],
                sink_rows[idx][9],
                sink_rows[idx][8],
                norm_sink_names[idx],
            ),
        )
        sorted_sinks = [sink_rows[idx] for idx in sink_order]
        sorted_sink_names = [norm_sink_names[idx] for idx in sink_order]
    else:
        has_any_sink_name = False
        sorted_sinks = sorted(sink_rows, key=lambda r: (r[2], r[0], r[9], r[8]))
        sorted_sink_names = []

    if has_any_sink_name:
        # Partition sinks & sink_names together per clock_id using sink_name CDC key so both stay 1:1 aligned
        sink_slices: list[tuple[int, int, int]] = []
        if sorted_sinks:
            cur_clk = sorted_sinks[0][2]
            cur_start = 0
            cur_name_raw = 4 + 4 + len(sorted_sink_names[0])
            for i in range(1, len(sorted_sinks)):
                clk = sorted_sinks[i][2]
                cur_len = i - cur_start
                est = 4 + len(sorted_sink_names[i])
                key_b = sorted_sink_names[i].encode("utf-8") if sorted_sink_names[i] else f"s:{clk}:{sorted_sinks[i][4]}:{sorted_sinks[i][5]}".encode("ascii")
                if (
                    clk != cur_clk
                    or cur_name_raw + est > TARGET_RAW_BYTES_PER_SINK_NAME_BLOCK
                    or should_cut_cdc_item(key_b, cur_len, _CTS_CDC_MIN, _CTS_CDC_TARGET, _CTS_CDC_MAX)
                ):
                    sink_slices.append((cur_clk, cur_start, i))
                    cur_clk = clk
                    cur_start = i
                    cur_name_raw = 4
                cur_name_raw += est
            sink_slices.append((cur_clk, cur_start, len(sorted_sinks)))
        sink_chunks = [sorted_sinks[s:e] for _, s, e in sink_slices]
        sink_name_chunks = [sorted_sink_names[s:e] for _, s, e in sink_slices]
    else:
        sink_slices = _cdc_partition_by_clock(
            sorted_sinks,
            clock_idx=2,
            key_fn=lambda r: f"s:{r[2]}:{r[4]}:{r[5]}:{r[9]}".encode("ascii"),
        )
        sink_chunks = [sorted_sinks[s:e] for _, s, e in sink_slices]
        sink_name_chunks = []

    sorted_routes = sorted(route_rows, key=lambda r: (r[0], r[6], r[5], r[8], r[1], r[2]))
    route_slices = _cdc_partition_by_clock(
        sorted_routes,
        clock_idx=0,
        key_fn=lambda r: f"r:{r[0]}:{r[6]}:{r[1]}:{r[2]}:{r[3]}:{r[4]}".encode("ascii"),
    )
    route_chunks = [sorted_routes[s:e] for _, s, e in route_slices]

    # Parallel block encoding via Rust Rayon (transparent Python fallback)
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "encode_cts_blocks_rs"):
        eff_workers = min(workers or (os.cpu_count() or 4), 16)
        enc_nodes, enc_sinks, enc_snames, enc_routes = rs_mod.encode_cts_blocks_rs(
            node_chunks,
            sink_chunks,
            sink_name_chunks,
            route_chunks,
            6,
            eff_workers,
        )
    else:
        enc_nodes = [encode_cts_nodes_block(ch) for ch in node_chunks]
        enc_sinks = [encode_cts_sinks_block(ch) for ch in sink_chunks]
        enc_snames = [encode_cts_sink_names_block(ch) for ch in sink_name_chunks]
        enc_routes = [encode_cts_routes_block(ch) for ch in route_chunks]

    # Collect (kind, clock_id, block_idx_in_kind, comp_bytes, item_count)
    staged: list[tuple[Literal["nodes", "sinks", "routes", "sink_names"], int, int, bytes, int]] = []
    uncompressed_total = 0
    for idx, ((comp, raw_len), (clk, s, e)) in enumerate(zip(enc_nodes, node_slices)):
        cb = bytes(comp)
        if len(cb) > MAX_CTS_PACK_BODY_BYTES:
            raise DomainError(f"Single CTS nodes block exceeds 3.5 MiB limit ({len(cb)} bytes).", code="cts_pack_too_large", status_code=413)
        uncompressed_total += int(raw_len)
        staged.append(("nodes", clk, idx, cb, e - s))
    for idx, ((comp, raw_len), (clk, s, e)) in enumerate(zip(enc_sinks, sink_slices)):
        cb = bytes(comp)
        if len(cb) > MAX_CTS_PACK_BODY_BYTES:
            raise DomainError(f"Single CTS sinks block exceeds 3.5 MiB limit ({len(cb)} bytes).", code="cts_pack_too_large", status_code=413)
        uncompressed_total += int(raw_len)
        staged.append(("sinks", clk, idx, cb, e - s))
    for idx, ((comp, raw_len), (clk, s, e)) in enumerate(zip(enc_snames, sink_slices)):
        cb = bytes(comp)
        if len(cb) > MAX_CTS_PACK_BODY_BYTES:
            raise DomainError(f"Single CTS sink_names block exceeds 3.5 MiB limit ({len(cb)} bytes).", code="cts_pack_too_large", status_code=413)
        uncompressed_total += int(raw_len)
        staged.append(("sink_names", clk, idx, cb, e - s))
    for idx, ((comp, raw_len), (clk, s, e)) in enumerate(zip(enc_routes, route_slices)):
        cb = bytes(comp)
        if len(cb) > MAX_CTS_PACK_BODY_BYTES:
            raise DomainError(f"Single CTS routes block exceeds 3.5 MiB limit ({len(cb)} bytes).", code="cts_pack_too_large", status_code=413)
        uncompressed_total += int(raw_len)
        staged.append(("routes", clk, idx, cb, e - s))

    # Pack into per-clock CDC CAS parts (1 block = 1 CAS part when <= 1024 blocks so untouched clocks reuse 100%)
    blocks_meta: list[CtsPackBlockRef] = []
    part_bodies: list[bytes] = []
    if len(staged) <= 1024:
        for pno, (kind, _clk, _bi, cb, cnt) in enumerate(staged):
            part_bodies.append(cb)
            blocks_meta.append(CtsPackBlockRef(kind=kind, part_no=pno, offset=0, length=len(cb), item_count=cnt))
    else:
        locs, part_bodies = pack_blocks_into_cdc_parts(
            [(f"{kind}:{clk}", f"{kind}:{clk}:{bi}", cb) for kind, clk, bi, cb, _cnt in staged],
            max_part_body_bytes=MAX_CTS_PACK_BODY_BYTES,
            max_parts=1024,
        )
        for (kind, _clk, _bi, _cb, cnt), (pno, off, blen) in zip(staged, locs):
            blocks_meta.append(CtsPackBlockRef(kind=kind, part_no=pno, offset=off, length=blen, item_count=cnt))

    parts_framed: list[tuple[int, bytes, str]] = []
    part_refs: list[CtsPackPartRef] = []
    for pno, body_b in enumerate(part_bodies):
        framed = pack_cts_frame(CTS_ARTIFACT_TYPE_PART, body_b)
        sha = sha256(framed).hexdigest()
        parts_framed.append((pno, framed, sha))
        part_refs.append(CtsPackPartRef(part_no=pno, sha256=sha, byte_length=len(framed)))

    max_depth = max((c.max_depth for c in clocks), default=0)
    skews = [c.global_skew_ps for c in clocks if c.global_skew_ps is not None]
    worst_skew = round(max(skews), 2) if skews else None
    trunk_segs = sum(1 for r in route_rows if r[8] & CTS_ROUTE_FLAG_TRUNK)
    oob_sinks = unique_oob_sinks if unique_oob_sinks is not None else sum(c.out_of_bound_sinks for c in clocks)
    total_sinks = unique_sink_count if unique_sink_count is not None else len(sink_rows)
    total_macro_sinks = unique_macro_sink_count if unique_macro_sink_count is not None else len(macro_sinks)

    index = CtsPackIndex(
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        source_tool=source_tool,
        routing_mode=routing_mode,
        corner=corner,
        die_bbox_um=die_bbox_um,
        metal_layers=metal_layers[:64],
        wire_widths_um=wire_widths_um[:256],
        skew_groups=skew_groups[:512],
        clocks=clocks[:256],
        clock_sets=list(clock_sets or [])[:2048],
        clock_policy=clock_policy,
        unmatched_clock_nets=list(unmatched_clock_nets or [])[:512],
        bounds=bounds[:1000],
        macro_sinks=macro_sinks[:4000],
        blocks=blocks_meta,
        parts=part_refs,
        totals=CtsPackTotals(
            clock_count=len(clocks),
            bound_count=len(bounds),
            node_count=len(node_rows),
            sink_count=total_sinks,
            macro_sink_count=total_macro_sinks,
            route_seg_count=len(route_rows),
            trunk_seg_count=trunk_segs,
            max_depth=max_depth,
            global_worst_skew_ps=worst_skew,
            out_of_bound_sinks=oob_sinks,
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
        pid = str(UUID(bytes=sha256(b"design-atlas.cts-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    idx_json = json.dumps(index.model_dump(mode="python"), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    idx_comp = compress_zlib_deterministic(idx_json, 6)
    idx_framed = pack_cts_frame(CTS_ARTIFACT_TYPE_INDEX, idx_comp)
    idx_sha = sha256(idx_framed).hexdigest()
    return BuiltCtsPack(index=index, index_bytes=idx_framed, index_sha256=idx_sha, parts=parts_framed)
