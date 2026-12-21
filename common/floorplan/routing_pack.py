"""Anonymized Routing Density / Congestion Pack (`DAFPRTG1` v1/v2) codec & strict validator.

SECURITY CONTRACT:
- Stores ONLY anonymized spatial routing utilization/congestion rasters (`u8`, 0..255%)
  per metal layer and aggregate channels (`ALL`, `H`, `V`), plus scalar per-layer KPIs.
- v1: single `grid_cols x grid_rows` delta-zlib u8 grid per layer (`max(cols, rows) <= 1024`).
- v2: 2-level spatial tile pyramid for large chips (`max(cols, rows) > 1024`, up to `4096`):
  - L0 overview (`overview_cols x overview_rows`, peak-preserving Max-pool) per layer for instant 1x view.
  - L1 `tile_size x tile_size` (`512x512`) non-empty spatial tiles packed into ECO-stable CDC CAS parts
    for on-demand viewport streaming.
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
import os
from typing import Literal
from uuid import UUID
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    PACK_FRAME_HEADER as ROUTING_PACK_HEADER,
    PACK_FRAME_HEADER_SIZE as ROUTING_PACK_HEADER_SIZE,
    PackFrameSpec,
    compress_zlib_deterministic,
    is_printable_ascii as _is_printable,
    pack_blocks_into_cdc_parts,
)
from ._rust_accel import get_rust_accel

ROUTING_PACK_MAGIC = b"DAFPRTG1"

ROUTING_PACK_FORMAT = "design-atlas.fp-routing"
ROUTING_PACK_FORMAT_VERSION = 1
ROUTING_PACK_SUPPORTED_VERSIONS: tuple[int, ...] = (1, 2)
ROUTING_ARTIFACT_TYPE_INDEX = 1
ROUTING_ARTIFACT_TYPE_PART = 2

DEFAULT_ROUTING_GRID_SIZE = 512
MIN_ROUTING_GRID_SIZE = 16
MAX_ROUTING_GRID_SIZE = 4096
ROUTING_TILE_SIZE = 512
ROUTING_OVERVIEW_LONG_SIDE = 1024

MAX_ROUTING_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_ROUTING_PACK_BODY_BYTES = MAX_ROUTING_PACK_ARTIFACT_BYTES - ROUTING_PACK_HEADER_SIZE
MAX_ROUTING_INDEX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024

_ROUTING_FRAME_SPEC = PackFrameSpec(
    magic=ROUTING_PACK_MAGIC,
    label="Routing pack",
    max_artifact_bytes=MAX_ROUTING_PACK_ARTIFACT_BYTES,
    invalid_code="invalid_routing_pack",
    too_large_code="routing_pack_too_large",
    default_version=1,
    supported_versions=ROUTING_PACK_SUPPORTED_VERSIONS,
    inflate_overflow_code="invalid_routing_pack",
    inflate_overflow_status=422,
    require_eof=True,
)


def compute_adaptive_routing_dims(
    die_bbox_um: tuple[float, float, float, float],
    grid_size: int | Literal["auto"] | None = None,
) -> tuple[int, int]:
    """Compute `(cols, rows)` for routing density extraction.

    - `grid_size=None` or `"auto"`: aspect-ratio-matched square physical bins targeting <= ~2.5 um/bin:
      - <= 1,280 um long side -> 512 (v1)
      - <= 2,560 um long side -> 1024 (v1)
      - <= 5,120 um long side -> 2048 (v2 tiled)
      -  > 5,120 um long side -> 4096 (e.g. 7500x10000 um -> 3072x4096 = 2.44 um/bin, v2 tiled)
    - Explicit integer `grid_size`: preserves exact square `gsize x gsize` (clamped to MIN..MAX) for CLI/API determinism.
    """
    if grid_size is not None and grid_size != "auto":
        g = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(grid_size)))
        return (g, g)
    x0, y0, x1, y1 = die_bbox_um
    dw = max(1e-6, float(x1) - float(x0))
    dh = max(1e-6, float(y1) - float(y0))
    long_um = max(dw, dh)
    if long_um <= 1280.0:
        long_side = 512
    elif long_um <= 2560.0:
        long_side = 1024
    elif long_um <= 5120.0:
        long_side = 2048
    else:
        long_side = MAX_ROUTING_GRID_SIZE
    if dw >= dh:
        cols = long_side
        rows = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(round(long_side * (dh / dw)))))
    else:
        rows = long_side
        cols = max(MIN_ROUTING_GRID_SIZE, min(MAX_ROUTING_GRID_SIZE, int(round(long_side * (dw / dh)))))
    return (cols, rows)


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
    format_version: Literal[1, 2] = ROUTING_PACK_FORMAT_VERSION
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
    # v2 tiled pyramid metadata (None / empty in v1):
    # Each layer's `(part_no, offset, length)` stores its `overview_cols x overview_rows` L0 overview;
    # `tiles` stores non-empty L1 spatial tiles `[layer_id, tx, ty, part_no, offset, length, tw, th]`.
    tile_size: int | None = Field(default=None, ge=64, le=1024)
    overview_cols: int | None = Field(default=None, ge=MIN_ROUTING_GRID_SIZE, le=1024)
    overview_rows: int | None = Field(default=None, ge=MIN_ROUTING_GRID_SIZE, le=1024)
    overview_pool: Literal["max", "mean"] | None = None
    tiles: list[tuple[int, int, int, int, int, int, int, int]] = Field(default_factory=list, max_length=16_384)
    layers: list[RoutingLayerSummary] = Field(default_factory=list, max_length=64)
    parts: list[RoutingPackPartRef] = Field(default_factory=list, max_length=512)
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
        layer_ids: set[int] = set()
        for lay in self.layers:
            layer_ids.add(lay.id)
            if lay.part_no not in part_limits:
                raise ValueError(f"layer {lay.name} references unknown part_no {lay.part_no}.")
            if lay.offset + lay.length > part_limits[lay.part_no]:
                raise ValueError(
                    f"layer {lay.name} slice [{lay.offset}:{lay.offset + lay.length}] exceeds part {lay.part_no}."
                )
        if self.format_version == 2:
            if self.tile_size is None or self.overview_cols is None or self.overview_rows is None:
                raise ValueError("v2 routing pack requires tile_size, overview_cols, and overview_rows.")
            ts = self.tile_size
            n_tx = (self.grid_cols + ts - 1) // ts
            n_ty = (self.grid_rows + ts - 1) // ts
            for lid, tx, ty, pno, off, length, tw, th in self.tiles:
                if lid not in layer_ids:
                    raise ValueError(f"routing tile references unknown layer id {lid}.")
                if not (0 <= tx < n_tx and 0 <= ty < n_ty):
                    raise ValueError(f"routing tile ({tx},{ty}) out of range ({n_tx},{n_ty}).")
                if pno not in part_limits:
                    raise ValueError(f"routing tile references invalid part_no {pno}.")
                if off < 0 or length <= 0 or off + length > part_limits[pno]:
                    raise ValueError(f"routing tile slice [{off}:{off + length}] exceeds part {pno}.")
                if tw <= 0 or th <= 0 or tx * ts + tw > self.grid_cols or ty * ts + th > self.grid_rows:
                    raise ValueError(f"routing tile dims ({tw},{th}) out of grid ({self.grid_cols},{self.grid_rows}).")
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


def pack_routing_frame(artifact_type: int, body: bytes, *, format_version: int = 1) -> bytes:
    return _ROUTING_FRAME_SPEC.pack(artifact_type, body, format_version=format_version)


def unpack_routing_frame(raw: bytes) -> tuple[int, int, bytes]:
    return _ROUTING_FRAME_SPEC.unpack(raw)


def decode_routing_index_artifact(raw: bytes) -> RoutingPackIndex:
    return _ROUTING_FRAME_SPEC.decode_index(
        raw,
        RoutingPackIndex,
        max_uncompressed_bytes=MAX_ROUTING_INDEX_UNCOMPRESSED_BYTES,
    )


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
    return compress_zlib_deterministic(bytes(delta), 6)


def _encode_routing_rect_u8_py(
    grid: bytes | bytearray,
    stride: int,
    x0: int,
    y0: int,
    tw: int,
    th: int,
) -> bytes:
    delta = bytearray(tw * th)
    for ly in range(th):
        src_off = (y0 + ly) * stride + x0
        dst_off = ly * tw
        prev = 0
        for lx in range(tw):
            cur = grid[src_off + lx]
            delta[dst_off + lx] = (cur - prev) & 0xFF
            prev = cur
    return compress_zlib_deterministic(bytes(delta), 6)


def _encode_routing_layer_tiled_py(
    grid: bytes | bytearray,
    cols: int,
    rows: int,
    ov_cols: int,
    ov_rows: int,
    tile_size: int,
) -> tuple[bytes, int, float, int, int, int, list[tuple[int, int, int, int, bytes]]]:
    """Python fallback matching Rust `encode_routing_tiles_rs` (Max-pool L0 + 512x512 L1 tiles)."""
    peak, mean, p95, hotspot, overflow = compute_u8_grid_stats(grid)
    ov = bytearray(ov_cols * ov_rows)
    for oy in range(ov_rows):
        y0 = (oy * rows) // ov_rows
        y1 = min(rows, max(y0 + 1, ((oy + 1) * rows) // ov_rows))
        dst_row = oy * ov_cols
        for ox in range(ov_cols):
            x0 = (ox * cols) // ov_cols
            x1 = min(cols, max(x0 + 1, ((ox + 1) * cols) // ov_cols))
            mx = 0
            for sy in range(y0, y1):
                srow = sy * cols
                for sx in range(x0, x1):
                    v = grid[srow + sx]
                    if v > mx:
                        mx = v
            ov[dst_row + ox] = mx
    ov_comp = encode_routing_layer_u8(ov, ov_cols, ov_rows)
    tiles_out: list[tuple[int, int, int, int, bytes]] = []
    n_tx = (cols + tile_size - 1) // tile_size
    n_ty = (rows + tile_size - 1) // tile_size
    for ty in range(n_ty):
        y0 = ty * tile_size
        th = min(tile_size, rows - y0)
        for tx in range(n_tx):
            x0 = tx * tile_size
            tw = min(tile_size, cols - x0)
            any_nz = False
            for ly in range(th):
                row_slice = grid[(y0 + ly) * cols + x0 : (y0 + ly) * cols + x0 + tw]
                if any(row_slice):
                    any_nz = True
                    break
            if not any_nz:
                continue
            tcomp = _encode_routing_rect_u8_py(grid, cols, x0, y0, tw, th)
            tiles_out.append((tx, ty, tw, th, tcomp))
    return (ov_comp, peak, mean, p95, hotspot, overflow, tiles_out)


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
    workers: int | None = None,
) -> BuiltRoutingPack:
    """Assemble validated `DAFPRTG1` v1 (<=1024) or v2 tiled pyramid (>1024) artifacts (each <= 3.5 MiB)."""
    explicit_pid = (pack_id or "").strip() or None
    x0, y0, x1, y1 = die_bbox_um
    bin_um_w = round(max(1e-6, (x1 - x0) / max(1, grid_cols)), 4)
    bin_um_h = round(max(1e-6, (y1 - y0) / max(1, grid_rows)), 4)

    capped_layers = raw_layers[:64]
    use_tiled_v2 = max(grid_cols, grid_rows) > ROUTING_OVERVIEW_LONG_SIDE
    fmt_ver: Literal[1, 2] = 2 if use_tiled_v2 else 1
    rs_mod = get_rust_accel()
    eff_workers = min(workers or (os.cpu_count() or 4), 16)

    parts_framed: list[tuple[int, bytes, str]] = []
    part_refs: list[RoutingPackPartRef] = []
    layer_summaries: list[RoutingLayerSummary] = []
    tile_entries: list[tuple[int, int, int, int, int, int, int, int]] = []
    uncompressed_total = 0
    ov_cols: int | None = None
    ov_rows: int | None = None
    tile_size_out: int | None = None
    ov_pool_out: Literal["max", "mean"] | None = None

    if use_tiled_v2:
        tile_size_out = ROUTING_TILE_SIZE
        ov_pool_out = "max"
        if grid_cols >= grid_rows:
            ov_cols = ROUTING_OVERVIEW_LONG_SIDE
            ov_rows = max(MIN_ROUTING_GRID_SIZE, int(round(ROUTING_OVERVIEW_LONG_SIDE * (grid_rows / max(1, grid_cols)))))
        else:
            ov_rows = ROUTING_OVERVIEW_LONG_SIDE
            ov_cols = max(MIN_ROUTING_GRID_SIZE, int(round(ROUTING_OVERVIEW_LONG_SIDE * (grid_cols / max(1, grid_rows)))))

        if rs_mod is not None and hasattr(rs_mod, "encode_routing_tiles_rs") and capped_layers:
            rs_res = rs_mod.encode_routing_tiles_rs(
                [bytes(rl.grid_u8) for rl in capped_layers],
                grid_cols,
                grid_rows,
                ov_cols,
                ov_rows,
                tile_size_out,
                6,
                eff_workers,
            )
            encoded_v2 = [
                (
                    bytes(ov_c),
                    int(pk),
                    float(mn),
                    int(p95),
                    int(hot),
                    int(ovf),
                    [(int(tx), int(ty), int(tw), int(th), bytes(tc)) for tx, ty, tw, th, tc in tlist],
                )
                for ov_c, pk, mn, p95, hot, ovf, tlist in rs_res
            ]
        else:
            encoded_v2 = [
                _encode_routing_layer_tiled_py(rl.grid_u8, grid_cols, grid_rows, ov_cols, ov_rows, tile_size_out)
                for rl in capped_layers
            ]

        # Pack per-layer L0 overview + L1 spatial tiles into ECO-stable CDC CAS parts
        # so untouched metal layers and untouched spatial tiles deduplicate cleanly across ECOs.
        pending_blocks: list[tuple[str, str, bytes]] = []
        # kind: 0 = overview (idx = layer_idx), 1 = tile (idx = layer_idx, tx, ty, tw, th)
        pending_meta: list[tuple[int, int, int, int, int, int]] = []
        layer_stats_v2: list[tuple[int, float, int, int, int]] = []
        for idx, (rl, (ov_c, peak, mean, p95, hotspot, overflow, tlist)) in enumerate(zip(capped_layers, encoded_v2)):
            uncompressed_total += len(rl.grid_u8)
            layer_stats_v2.append((peak, mean, p95, hotspot, overflow))
            gkey_ov = f"ov:{rl.name}"
            pending_blocks.append((gkey_ov, f"{gkey_ov}:L0", ov_c))
            pending_meta.append((0, idx, 0, 0, 0, 0))
            gkey_t = f"tile:{rl.name}"
            for tx, ty, tw, th, tcomp in tlist:
                pending_blocks.append((gkey_t, f"{gkey_t}:{tx}:{ty}", tcomp))
                pending_meta.append((1, idx, tx, ty, tw, th))

        locs, part_bodies = pack_blocks_into_cdc_parts(
            pending_blocks,
            max_part_body_bytes=MAX_ROUTING_PACK_BODY_BYTES,
            max_parts=512,
            min_bytes=128 * 1024,
            target_bytes=512 * 1024,
        )
        for pno, pbuf in enumerate(part_bodies):
            framed = pack_routing_frame(ROUTING_ARTIFACT_TYPE_PART, pbuf, format_version=2)
            sha = sha256(framed).hexdigest()
            parts_framed.append((pno, framed, sha))
            part_refs.append(RoutingPackPartRef(part_no=pno, sha256=sha, byte_length=len(framed)))

        ov_loc_by_layer: dict[int, tuple[int, int, int]] = {}
        for (kind_tag, lidx, tx, ty, tw, th), (pno, off, blen) in zip(pending_meta, locs):
            if kind_tag == 0:
                ov_loc_by_layer[lidx] = (pno, off, blen)
            else:
                tile_entries.append((lidx, tx, ty, pno, off, blen, tw, th))

        for idx, rl in enumerate(capped_layers):
            pno, off, blen = ov_loc_by_layer[idx]
            peak, mean, p95, hotspot, overflow = layer_stats_v2[idx]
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
                part_no=pno,
                offset=off,
                length=blen,
                encoding="delta_zlib_u8",
            ))
    else:
        encoded_layers: list[tuple[bytes, int, float, int, int, int]]
        if rs_mod is not None and hasattr(rs_mod, "encode_routing_layers_rs") and capped_layers:
            rs_res = rs_mod.encode_routing_layers_rs(
                [bytes(rl.grid_u8) for rl in capped_layers],
                grid_cols,
                grid_rows,
                6,
                eff_workers,
            )
            encoded_layers = [
                (bytes(c), int(pk), float(mn), int(p95), int(hot), int(ovf))
                for c, pk, mn, p95, hot, ovf in rs_res
            ]
        else:
            encoded_layers = [
                (encode_routing_layer_u8(rl.grid_u8, grid_cols, grid_rows), *compute_u8_grid_stats(rl.grid_u8))
                for rl in capped_layers
            ]

        # v1: 1 layer = 1 CAS part so untouched metal layers deduplicate 100% across metal ECOs!
        for idx, (rl, (comp, peak, mean, p95, hotspot, overflow)) in enumerate(zip(capped_layers, encoded_layers)):
            uncompressed_total += len(rl.grid_u8)
            if len(comp) > MAX_ROUTING_PACK_BODY_BYTES:
                raise DomainError(
                    f"Single routing layer {rl.name} exceeds 3.5 MiB limit ({len(comp)} bytes).",
                    code="routing_pack_too_large",
                    status_code=413,
                )
            part_no = len(parts_framed)
            framed = pack_routing_frame(ROUTING_ARTIFACT_TYPE_PART, comp, format_version=1)
            sha = sha256(framed).hexdigest()
            parts_framed.append((part_no, framed, sha))
            part_refs.append(RoutingPackPartRef(part_no=part_no, sha256=sha, byte_length=len(framed)))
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
                offset=0,
                length=len(comp),
                encoding="delta_zlib_u8",
            ))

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
        format_version=fmt_ver,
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
        tile_size=tile_size_out,
        overview_cols=ov_cols,
        overview_rows=ov_rows,
        overview_pool=ov_pool_out,
        tiles=tile_entries,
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
    idx_comp = compress_zlib_deterministic(idx_json, 6)
    idx_framed = pack_routing_frame(ROUTING_ARTIFACT_TYPE_INDEX, idx_comp, format_version=fmt_ver)
    idx_sha = sha256(idx_framed).hexdigest()
    return BuiltRoutingPack(index=index, index_bytes=idx_framed, index_sha256=idx_sha, parts=parts_framed)
