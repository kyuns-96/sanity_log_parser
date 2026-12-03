"""Anonymized 512x512 Routing Density / Congestion Pack (`DAFPRTG1` v1) codec & strict validator.

SECURITY CONTRACT:
- Stores ONLY anonymized spatial routing utilization/congestion rasters (`u8`, 0..255%)
  per metal layer and aggregate channels (`ALL`, `H`, `V`), plus scalar per-layer KPIs.
- NEVER stores signal net names, std-cell instance names, library masters, PG (`SPECIALNETS`)
  geometry, or raw DEF/LEF text.
- Index JSON is strictly validated with Pydantic `extra="forbid"`.
- Every artifact (index or data part) is strictly <= 3.5 MiB so both `di_design_artifact`
  (`artifact_kind='routing'`) and temporary JSONB fallback accept it with zero schema changes.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import struct
from typing import Literal
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError

ROUTING_PACK_MAGIC = b"DAFPRTG1"
ROUTING_PACK_HEADER = struct.Struct("<8sHHI")  # magic(8), format_version(u16), artifact_type(u16), body_length(u32)
ROUTING_PACK_HEADER_SIZE = ROUTING_PACK_HEADER.size  # 16 bytes

ROUTING_PACK_FORMAT = "design-atlas.fp-routing"
ROUTING_PACK_FORMAT_VERSION = 1
ROUTING_ARTIFACT_TYPE_INDEX = 1
ROUTING_ARTIFACT_TYPE_PART = 2

DEFAULT_ROUTING_GRID_SIZE = 512
MIN_ROUTING_GRID_SIZE = 16
MAX_ROUTING_GRID_SIZE = 1024

MAX_ROUTING_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_ROUTING_PACK_BODY_BYTES = MAX_ROUTING_PACK_ARTIFACT_BYTES - ROUTING_PACK_HEADER_SIZE
MAX_ROUTING_INDEX_UNCOMPRESSED_BYTES = 8 * 1024 * 1024
MAX_ROUTING_LAYER_UNCOMPRESSED_BYTES = MAX_ROUTING_GRID_SIZE * MAX_ROUTING_GRID_SIZE + 64


def _is_printable(value: str) -> bool:
    return all(ord(ch) >= 32 and ord(ch) != 127 for ch in value)


class RoutingLayerSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=0, le=255)
    name: str = Field(min_length=1, max_length=64)
    kind: Literal["all", "horizontal", "vertical", "metal"] = "metal"
    direction: Literal["H", "V", "BOTH"] = "BOTH"
    pitch_um: float | None = Field(default=None, gt=0)
    segment_count: int = Field(ge=0, default=0)
    wirelength_um: float = Field(ge=0.0, default=0.0)
    peak_pct: int = Field(ge=0, le=255, default=0)
    mean_pct: float = Field(ge=0.0, le=255.0, default=0.0)
    p95_pct: int = Field(ge=0, le=255, default=0)
    hotspot_bins: int = Field(ge=0, default=0)   # >= 85%
    overflow_bins: int = Field(ge=0, default=0)  # > 100%
    part_no: int = Field(ge=0, le=65_535)
    offset: int = Field(ge=0)
    length: int = Field(gt=0)
    encoding: Literal["delta_zlib_u8"] = "delta_zlib_u8"

    @model_validator(mode="after")
    def _check_name(self) -> "RoutingLayerSummary":
        if not _is_printable(self.name):
            raise ValueError("Routing layer name must contain only printable characters.")
        return self


class RoutingPackPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0, le=65_535)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=ROUTING_PACK_HEADER_SIZE, le=MAX_ROUTING_PACK_ARTIFACT_BYTES)


class RoutingPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    layer_count: int = Field(ge=0)
    metal_layer_count: int = Field(ge=0)
    total_segments: int = Field(ge=0)
    total_wirelength_um: float = Field(ge=0.0)
    peak_pct: int = Field(ge=0, le=255, default=0)
    mean_pct: float = Field(ge=0.0, le=255.0, default=0.0)
    p95_pct: int = Field(ge=0, le=255, default=0)
    hotspot_bins: int = Field(ge=0, default=0)
    overflow_bins: int = Field(ge=0, default=0)
    uncompressed_bytes: int = Field(ge=0)


class RoutingPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-routing"] = ROUTING_PACK_FORMAT
    format_version: Literal[1] = ROUTING_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"] = "def"
    metric_kind: Literal["track_util_pct", "congestion_pct"] = "track_util_pct"
    die_bbox_um: tuple[float, float, float, float]
    grid_cols: int = Field(ge=MIN_ROUTING_GRID_SIZE, le=MAX_ROUTING_GRID_SIZE)
    grid_rows: int = Field(ge=MIN_ROUTING_GRID_SIZE, le=MAX_ROUTING_GRID_SIZE)
    bin_um_w: float = Field(gt=0.0)
    bin_um_h: float = Field(gt=0.0)
    layers: list[RoutingLayerSummary] = Field(default_factory=list, max_length=64)
    parts: list[RoutingPackPartRef] = Field(default_factory=list, max_length=64)
    totals: RoutingPackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "RoutingPackIndex":
        if not _is_printable(self.fp_ver) or not _is_printable(self.design_name):
            raise ValueError("fp_ver and design_name must be printable.")
        if self.design_stage is not None and not _is_printable(self.design_stage):
            raise ValueError("design_stage must be printable.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        part_limits: dict[int, int] = {}
        for idx, pref in enumerate(self.parts):
            if pref.part_no != idx:
                raise ValueError(f"parts[{idx}].part_no must equal {idx}.")
            part_limits[pref.part_no] = pref.byte_length - ROUTING_PACK_HEADER_SIZE
        for lay in self.layers:
            if lay.part_no not in part_limits:
                raise ValueError(f"layer {lay.name} references unknown part_no {lay.part_no}.")
            if lay.offset + lay.length > part_limits[lay.part_no]:
                raise ValueError(
                    f"layer {lay.name} slice [{lay.offset}:{lay.offset + lay.length}] exceeds part {lay.part_no}."
                )
        return self


@dataclass(frozen=True)
class BuiltRoutingPack:
    index: RoutingPackIndex
    index_bytes: bytes
    index_sha256: str
    parts: list[tuple[int, bytes, str]]  # (part_no, raw_framed_bytes, sha256_hex)

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(b) for _, b, _ in self.parts)


def pack_routing_frame(artifact_type: int, body: bytes) -> bytes:
    if artifact_type not in (ROUTING_ARTIFACT_TYPE_INDEX, ROUTING_ARTIFACT_TYPE_PART):
        raise ValueError(f"Invalid routing pack artifact_type: {artifact_type}")
    if len(body) > MAX_ROUTING_PACK_BODY_BYTES:
        raise DomainError(
            f"Routing pack artifact exceeds 3.5 MiB limit ({len(body) + ROUTING_PACK_HEADER_SIZE} bytes).",
            code="routing_pack_too_large",
            status_code=413,
        )
    return ROUTING_PACK_HEADER.pack(ROUTING_PACK_MAGIC, ROUTING_PACK_FORMAT_VERSION, artifact_type, len(body)) + body


def unpack_routing_frame(raw: bytes) -> tuple[int, int, bytes]:
    if len(raw) < ROUTING_PACK_HEADER_SIZE:
        raise DomainError("Routing pack artifact is truncated.", code="invalid_routing_pack", status_code=422)
    if len(raw) > MAX_ROUTING_PACK_ARTIFACT_BYTES:
        raise DomainError("Routing pack artifact exceeds 3.5 MiB limit.", code="routing_pack_too_large", status_code=413)
    magic, version, atype, body_len = ROUTING_PACK_HEADER.unpack_from(raw, 0)
    if magic != ROUTING_PACK_MAGIC:
        raise DomainError("Invalid routing pack magic header.", code="invalid_routing_pack", status_code=422)
    if version != ROUTING_PACK_FORMAT_VERSION:
        raise DomainError(
            f"Unsupported routing pack format_version {version}.",
            code="invalid_routing_pack",
            status_code=422,
        )
    if atype not in (ROUTING_ARTIFACT_TYPE_INDEX, ROUTING_ARTIFACT_TYPE_PART):
        raise DomainError("Invalid routing pack artifact type.", code="invalid_routing_pack", status_code=422)
    if body_len != len(raw) - ROUTING_PACK_HEADER_SIZE:
        raise DomainError("Routing pack body length mismatch.", code="invalid_routing_pack", status_code=422)
    return version, atype, raw[ROUTING_PACK_HEADER_SIZE:]


def _decompress_bounded(data: bytes, max_bytes: int) -> bytes:
    decomp = zlib.decompressobj()
    out = decomp.decompress(data, max_bytes + 1)
    if len(out) > max_bytes or not decomp.eof:
        raise DomainError("Routing pack block exceeds decompression limit.", code="invalid_routing_pack", status_code=422)
    return out + decomp.flush()


def decode_routing_index_artifact(raw: bytes) -> RoutingPackIndex:
    _, atype, body = unpack_routing_frame(raw)
    if atype != ROUTING_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected routing pack index artifact.", code="invalid_routing_pack", status_code=422)
    try:
        unpacked = _decompress_bounded(body, MAX_ROUTING_INDEX_UNCOMPRESSED_BYTES)
        parsed = json.loads(unpacked.decode("utf-8"))
        return RoutingPackIndex.model_validate(parsed)
    except DomainError:
        raise
    except Exception as exc:
        raise DomainError(f"Invalid routing pack index payload: {exc}", code="invalid_routing_pack", status_code=422) from exc


def encode_routing_layer_u8(grid: bytes | bytearray, cols: int, rows: int) -> bytes:
    """Row-wise Sub-delta filter + zlib compression for a single `cols * rows` u8 raster."""
    expected = cols * rows
    if len(grid) != expected:
        raise ValueError(f"Expected {expected} bytes for {cols}x{rows} routing grid, got {len(grid)}.")
    delta = bytearray(expected)
    for y in range(rows):
        off = y * cols
        prev = 0
        for x in range(cols):
            cur = grid[off + x]
            delta[off + x] = (cur - prev) & 0xFF
            prev = cur
    return zlib.compress(bytes(delta), level=6)


def decode_routing_layer_u8(comp: bytes, cols: int, rows: int) -> bytearray:
    """Inflate and reverse row-wise Sub-delta filter into a `cols * rows` u8 raster."""
    expected = cols * rows
    delta = _decompress_bounded(comp, min(MAX_ROUTING_LAYER_UNCOMPRESSED_BYTES, expected + 64))
    if len(delta) != expected:
        raise DomainError(
            f"Routing layer payload size mismatch: expected {expected}, got {len(delta)}.",
            code="invalid_routing_pack",
            status_code=422,
        )
    out = bytearray(expected)
    for y in range(rows):
        off = y * cols
        acc = 0
        for x in range(cols):
            acc = (acc + delta[off + x]) & 0xFF
            out[off + x] = acc
    return out


def compute_u8_grid_stats(grid: bytes | bytearray) -> tuple[int, float, int, int, int]:
    """Return `(peak_pct, mean_pct, p95_pct, hotspot_bins_ge85, overflow_bins_gt100)` over a u8 grid."""
    if not grid:
        return (0, 0.0, 0, 0, 0)
    hist = [0] * 256
    for v in grid:
        hist[v] += 1
    non_zero = len(grid) - hist[0]
    if non_zero == 0:
        return (0, 0.0, 0, 0, 0)
    peak = 0
    total = 0
    hotspot = 0
    overflow = 0
    for v in range(1, 256):
        cnt = hist[v]
        if cnt:
            peak = v
            total += v * cnt
            if v >= 85:
                hotspot += cnt
            if v > 100:
                overflow += cnt
    # P95 over non-zero routed bins so macro/empty regions do not artificially squash P95
    target = max(1, int((non_zero * 95 + 99) // 100))
    acc = 0
    p95 = peak
    for v in range(1, 256):
        acc += hist[v]
        if acc >= target:
            p95 = v
            break
    return (peak, round(total / non_zero, 1), p95, hotspot, overflow)


@dataclass(slots=True)
class RawRoutingLayerGrid:
    name: str
    kind: Literal["all", "horizontal", "vertical", "metal"]
    direction: Literal["H", "V", "BOTH"]
    grid_u8: bytearray
    pitch_um: float | None = None
    segment_count: int = 0
    wirelength_um: float = 0.0


def build_routing_pack_artifacts(
    *,
    fp_ver: str,
    design_name: str,
    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"],
    metric_kind: Literal["track_util_pct", "congestion_pct"],
    die_bbox_um: tuple[float, float, float, float],
    grid_cols: int,
    grid_rows: int,
    raw_layers: list[RawRoutingLayerGrid],
    design_stage: str | None = None,
    pack_id: str | None = None,
) -> BuiltRoutingPack:
    """Assemble validated `DAFPRTG1` v1 index + data part artifacts (each <= 3.5 MiB)."""
    explicit_pid = (pack_id or "").strip() or None
    x0, y0, x1, y1 = die_bbox_um
    bin_um_w = round(max(1e-6, (x1 - x0) / max(1, grid_cols)), 4)
    bin_um_h = round(max(1e-6, (y1 - y0) / max(1, grid_rows)), 4)

    part_bodies: list[bytearray] = [bytearray()]
    layer_summaries: list[RoutingLayerSummary] = []
    uncompressed_total = 0

    for idx, rl in enumerate(raw_layers[:64]):
        comp = encode_routing_layer_u8(rl.grid_u8, grid_cols, grid_rows)
        uncompressed_total += len(rl.grid_u8)
        if len(comp) > MAX_ROUTING_PACK_BODY_BYTES:
            raise DomainError(
                f"Single routing layer {rl.name} exceeds 3.5 MiB limit ({len(comp)} bytes).",
                code="routing_pack_too_large",
                status_code=413,
            )
        cur = part_bodies[-1]
        if cur and len(cur) + len(comp) > MAX_ROUTING_PACK_BODY_BYTES:
            cur = bytearray()
            part_bodies.append(cur)
        part_no = len(part_bodies) - 1
        off = len(cur)
        cur.extend(comp)
        peak, mean, p95, hotspot, overflow = compute_u8_grid_stats(rl.grid_u8)
        layer_summaries.append(RoutingLayerSummary(
            id=idx,
            name=rl.name[:64],
            kind=rl.kind,
            direction=rl.direction,
            pitch_um=round(rl.pitch_um, 4) if (rl.pitch_um is not None and rl.pitch_um > 0) else None,
            segment_count=max(0, int(rl.segment_count)),
            wirelength_um=round(max(0.0, float(rl.wirelength_um)), 2),
            peak_pct=peak,
            mean_pct=mean,
            p95_pct=p95,
            hotspot_bins=hotspot,
            overflow_bins=overflow,
            part_no=part_no,
            offset=off,
            length=len(comp),
            encoding="delta_zlib_u8",
        ))

    parts_framed: list[tuple[int, bytes, str]] = []
    part_refs: list[RoutingPackPartRef] = []
    for pno, body_ba in enumerate(part_bodies):
        if not body_ba:
            continue
        framed = pack_routing_frame(ROUTING_ARTIFACT_TYPE_PART, bytes(body_ba))
        sha = sha256(framed).hexdigest()
        parts_framed.append((pno, framed, sha))
        part_refs.append(RoutingPackPartRef(part_no=pno, sha256=sha, byte_length=len(framed)))

    metal_layers = [l for l in layer_summaries if l.kind == "metal"]
    all_layer = next((l for l in layer_summaries if l.kind == "all"), None)
    if all_layer is not None:
        tot_peak = all_layer.peak_pct
        tot_mean = all_layer.mean_pct
        tot_p95 = all_layer.p95_pct
        tot_hot = all_layer.hotspot_bins
        tot_ovf = all_layer.overflow_bins
    else:
        tot_peak = max((l.peak_pct for l in layer_summaries), default=0)
        tot_mean = round(sum(l.mean_pct for l in layer_summaries) / max(1, len(layer_summaries)), 1)
        tot_p95 = max((l.p95_pct for l in layer_summaries), default=0)
        tot_hot = sum(l.hotspot_bins for l in metal_layers)
        tot_ovf = sum(l.overflow_bins for l in metal_layers)

    tot_segs = sum(l.segment_count for l in metal_layers) if metal_layers else sum(l.segment_count for l in layer_summaries)
    tot_wl = round(sum(l.wirelength_um for l in metal_layers) if metal_layers else sum(l.wirelength_um for l in layer_summaries), 2)

    index = RoutingPackIndex(
        pack_id=explicit_pid or "00000000-0000-0000-0000-000000000000",
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        source_tool=source_tool,
        metric_kind=metric_kind,
        die_bbox_um=die_bbox_um,
        grid_cols=grid_cols,
        grid_rows=grid_rows,
        bin_um_w=bin_um_w,
        bin_um_h=bin_um_h,
        layers=layer_summaries,
        parts=part_refs,
        totals=RoutingPackTotals(
            layer_count=len(layer_summaries),
            metal_layer_count=len(metal_layers),
            total_segments=tot_segs,
            total_wirelength_um=tot_wl,
            peak_pct=tot_peak,
            mean_pct=tot_mean,
            p95_pct=tot_p95,
            hotspot_bins=tot_hot,
            overflow_bins=tot_ovf,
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
        pid = str(UUID(bytes=sha256(b"design-atlas.routing-pack.v1:" + canonical).digest()[:16], version=5))
        index = index.model_copy(update={"pack_id": pid})
    idx_json = json.dumps(index.model_dump(mode="python"), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    idx_comp = zlib.compress(idx_json, level=6)
    idx_framed = pack_routing_frame(ROUTING_ARTIFACT_TYPE_INDEX, idx_comp)
    idx_sha = sha256(idx_framed).hexdigest()
    return BuiltRoutingPack(index=index, index_bytes=idx_framed, index_sha256=idx_sha, parts=parts_framed)
