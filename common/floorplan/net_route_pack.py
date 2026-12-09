"""Canonical Content-Defined Chunked Data-Route Pack (`DAFPNET1` v1) codec, query & ECO diff engine.

Architecture:
- Stores full DEF signal/data net routing geometry (`+ ROUTED` / `+ FIXED` / `+ COVER`)
  without duplicating clock routes already in `DAFPCTS1` (configurable) and never storing `SPECIALNETS`.
- **Canonical ordering (100% DEF-order independent, zero sequential IDs)**:
  - Nets sorted lexicographically by UTF-8 `net_name` (front-coded inside each chunk) for:
    1) High ECO dedup locality (hierarchy-clustered changes touch only 1-few chunks instead of scattering
       across all chunks like random hash sorting).
    2) Compact net names (~1.5-2.5 B/net vs ~5.4-8 B/net irreducible entropy of 64-bit random hashes).
    3) O(1) single-chunk exact & prefix net lookup via manifest `[first_net, last_net]`.
  - Segments collinear-merged and canonically sorted per net by `(layer_idx, track, start, len)` and split
    into Manhattan Horizontal `(y, x0, len)`, Vertical `(x, y0, len)`, and rare Diagonal fallback.
  - Lossless per-chunk coordinate divisor (`chunk_coord_gcd` inside Stream 0, isolated from other chunks
    so an off-grid ECO in one chunk never invalidates unchanged chunk SHA-256s) and shared per-net
    `(min_x, min_y)` anchor deltas shrink H/V/Diag/via varints before bounded-dict LZMA.
  - Width/NDR stored per-net in a sparse NDR index table (0 per-segment width field), with an optional
    0-byte-when-empty `taper_exceptions` escape hatch for rare per-segment `TAPER`/`TAPERRULE` overrides.
  - Vias use an index-level default `(from_layer, to_layer) -> via_master` table: standard adjacent-layer
    wire-endpoint corner vias are implicitly reconstructed on decode (0 bytes stored), while stacked vias,
    pin-landing vias, mid-segment T-vias, and non-default multi-cut vias are preserved losslessly in a
    compact columnar `via_exceptions` stream.
- **Content-Defined Chunking (CDC on net boundaries)**:
  - Deterministic net-key cut decisions (`blake2b(net_name)` with power-of-2 size weighting,
    min 64 KiB / target 256 KiB / max 1 MiB raw per chunk) resync chunk boundaries immediately after
    ECO net insertions/deletions while keeping every net wholly inside one chunk.
  - Chunks are framed with `DAFPNET1` (codec=`lzma` with `dict_size` capped to chunk size for 2-3x faster
    compression/decompression and 8x lower RAM, or `zlib`), keyed by framed SHA-256 for cross-version CAS dedup.
"""
from __future__ import annotations

from array import array
import base64
from bisect import bisect_left, bisect_right
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from hashlib import blake2b, sha256
import json
import logging
import lzma
import math
import multiprocessing
import os
import struct
import sys
import threading
from typing import Any, Iterable, Literal, Sequence
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError

logger = logging.getLogger(__name__)

NET_ROUTE_PACK_MAGIC = b"DAFPNET1"
# magic(8), format_version(u8), artifact_type(u8), codec(u8), reserved(u8), body_length(u32)
NET_ROUTE_PACK_HEADER = struct.Struct("<8sBBBBI")
NET_ROUTE_PACK_HEADER_SIZE = NET_ROUTE_PACK_HEADER.size  # 16 bytes

NET_ROUTE_BATCH_MAGIC = b"DAFPBAT1"
# magic(8), version(u32), chunk_count(u32)
NET_ROUTE_BATCH_HEADER = struct.Struct("<8sII")
NET_ROUTE_BATCH_ENTRY_HEADER = struct.Struct("<32sI")  # sha256(32B), byte_length(u32)

NET_ROUTE_CHUNK_BODY_MAGIC = b"NETC"
NET_ROUTE_CHUNK_BODY_VERSION = 4
NET_ROUTE_CHUNK_BODY_HEADER = struct.Struct("<4sIIIIIIII")  # magic, ver, nets, h, v, diag, via_exc, ndr_exc, taper_exc

# Zero-copy WebGL2 SoA render payload (`DAFPNRB1` v1)
# Header (40 bytes, LE): magic(8), version(u32), flags(u32), seg_count(u32), via_count(u32),
#   net_count(u32), chunks_read(u32), chunks_total(u32), meta_json_len(u32)
# Body:
#   - segments: seg_count * 6 float32  [x0, y0, x1, y1, width_um, layer_idx | (tag << 8)]
#   - vias:     via_count * 4 float32  [x, y, from_layer_idx, to_layer_idx | (tag << 8)]
#   - meta:     UTF-8 JSON (meta_json_len bytes)
NET_ROUTE_RENDER_BIN_MAGIC = b"DAFPNRB1"
NET_ROUTE_RENDER_BIN_HEADER = struct.Struct("<8sIIIIIIII")
NET_ROUTE_RENDER_FLAG_TRUNCATED = 1
NET_ROUTE_TAG_NORMAL = 0
NET_ROUTE_TAG_ADDED = 1
NET_ROUTE_TAG_REMOVED = 2
NET_ROUTE_TAG_MODIFIED_NEW = 3
NET_ROUTE_TAG_MODIFIED_OLD = 4
NET_ROUTE_TAG_NDR = 5

NET_ROUTE_PACK_FORMAT = "design-atlas.fp-net-route"
NET_ROUTE_PACK_FORMAT_VERSION = 1
NET_ROUTE_ARTIFACT_TYPE_INDEX = 1
NET_ROUTE_ARTIFACT_TYPE_CHUNK = 2

NET_ROUTE_CODEC_RAW = 0
NET_ROUTE_CODEC_ZLIB = 1
NET_ROUTE_CODEC_LZMA = 2

DEFAULT_CDC_MIN_RAW_BYTES = 64 * 1024
DEFAULT_CDC_AVG_RAW_BYTES = 256 * 1024
DEFAULT_CDC_MAX_RAW_BYTES = 1024 * 1024

MAX_NET_ROUTE_ARTIFACT_BYTES = 16 * 1024 * 1024  # 16 MiB (matches di_design_artifact / di_design_cas_chunk)
MAX_NET_ROUTE_BODY_BYTES = MAX_NET_ROUTE_ARTIFACT_BYTES - NET_ROUTE_PACK_HEADER_SIZE
MAX_NET_ROUTE_INDEX_RAW_BYTES = 32 * 1024 * 1024
MAX_NET_ROUTE_CHUNK_RAW_BYTES = 16 * 1024 * 1024
MAX_NET_ROUTE_BATCH_BYTES = 15 * 1024 * 1024  # Safe under 16 MiB upload limit


def _is_printable(value: str) -> bool:
    return all(ord(ch) >= 32 and ord(ch) != 127 for ch in value)


# ── Varint & ZigZag Codec Helpers ────────────────────────────────────────────


def _encode_uvarints(values: Sequence[int]) -> bytes:
    if not values:
        return b""
    # Fast C-level path when all values fit in 1 byte (very common for counts, deltas, spec_ids, ep_refs)
    if min(values) >= 0 and max(values) < 0x80:
        return bytes(values)
    out = bytearray()
    append = out.append
    for v in values:
        if 0 <= v < 0x80:
            append(v)
        elif v < 0:
            raise ValueError(f"uvarint cannot encode negative value {v}")
        else:
            while v >= 0x80:
                append((v & 0x7F) | 0x80)
                v >>= 7
            append(v)
    return bytes(out)


def _encode_svarints(values: Sequence[int]) -> bytes:
    if not values:
        return b""
    out = bytearray()
    append = out.append
    for v in values:
        u = (v << 1) if v >= 0 else ((-v << 1) - 1)
        if u < 0x80:
            append(u)
        else:
            while u >= 0x80:
                append((u & 0x7F) | 0x80)
                u >>= 7
            append(u)
    return bytes(out)


def _decode_uvarints(buf: bytes | bytearray | memoryview, pos: int, count: int) -> tuple[list[int], int]:
    data = buf if isinstance(buf, (bytes, bytearray)) else bytes(buf)
    out: list[int] = [0] * count
    n = len(data)
    for i in range(count):
        if pos >= n:
            raise DomainError("Truncated uvarint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        b = data[pos]
        pos += 1
        if b < 0x80:
            out[i] = b
            continue
        val = b & 0x7F
        shift = 7
        while True:
            if pos >= n:
                raise DomainError("Truncated uvarint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            b = data[pos]
            pos += 1
            val |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
            if shift > 63:
                raise DomainError("Corrupt uvarint overflow in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        out[i] = val
    return out, pos


def _skip_uvarints(buf: bytes | bytearray | memoryview, pos: int, count: int) -> int:
    """Advance `pos` past `count` varints without allocating a Python list."""
    data = buf if isinstance(buf, (bytes, bytearray)) else bytes(buf)
    n = len(data)
    for _ in range(count):
        if pos >= n:
            raise DomainError("Truncated varint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        b = data[pos]
        pos += 1
        if b < 0x80:
            continue
        steps = 1
        while True:
            if pos >= n:
                raise DomainError("Truncated varint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            b = data[pos]
            pos += 1
            if b < 0x80:
                break
            steps += 1
            if steps > 10:
                raise DomainError("Corrupt varint overflow in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
    return pos


def _decode_svarints(buf: bytes | bytearray | memoryview, pos: int, count: int) -> tuple[list[int], int]:
    data = buf if isinstance(buf, (bytes, bytearray)) else bytes(buf)
    out: list[int] = [0] * count
    n = len(data)
    for i in range(count):
        if pos >= n:
            raise DomainError("Truncated svarint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        b = data[pos]
        pos += 1
        if b < 0x80:
            out[i] = (b >> 1) ^ -(b & 1)
            continue
        u = b & 0x7F
        shift = 7
        while True:
            if pos >= n:
                raise DomainError("Truncated svarint stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            b = data[pos]
            pos += 1
            u |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
            if shift > 63:
                raise DomainError("Corrupt svarint overflow in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        out[i] = (u >> 1) ^ -(u & 1)
    return out, pos


# ── Spatial Hilbert Curve & Compact Chunk Bloom Filters ──────────────────────

_BLOOM_NET_BYTES = 256   # 2048 bits (k=2) for exact net-name pruning in spatial chunks
_BLOOM_NET_BITS = _BLOOM_NET_BYTES * 8
_BLOOM_PFX_BYTES = 64    # 512 bits (k=3) for depth-1..3 hierarchy prefix pruning
_BLOOM_PFX_BITS = _BLOOM_PFX_BYTES * 8
_SPATIAL_GLOBAL_BUCKET = 256


def _hilbert_16(x: int, y: int) -> int:
    """Map 16x16 grid cell `(x, y)` in `[0..15]x[0..15]` to 1D Hilbert index `[0..255]`."""
    d = 0
    s = 8
    while s > 0:
        rx = 1 if (x & s) else 0
        ry = 1 if (y & s) else 0
        d += s * s * ((3 * rx) ^ ry)
        if ry == 0:
            if rx == 1:
                x = 15 - x
                y = 15 - y
            x, y = y, x
        s >>= 1
    return d


def _extract_hier_prefixes(name: str) -> tuple[str, ...]:
    """Return up to 3 leading `/`-terminated hierarchy prefixes of `name` (empty tuple if flat)."""
    p1 = name.find("/")
    if p1 <= 0:
        return ()
    s1 = name[: p1 + 1]
    p2 = name.find("/", p1 + 1)
    if p2 <= 0:
        return (s1,)
    s2 = name[: p2 + 1]
    p3 = name.find("/", p2 + 1)
    if p3 <= 0:
        return (s1, s2)
    return (s1, s2, name[: p3 + 1])


def _bloom_add_net(bits: bytearray, name_bytes: bytes) -> None:
    h = blake2b(name_bytes, digest_size=4).digest()
    i1 = ((h[0] | (h[1] << 8)) & (_BLOOM_NET_BITS - 1))
    i2 = ((h[2] | (h[3] << 8)) & (_BLOOM_NET_BITS - 1))
    bits[i1 >> 3] |= 1 << (i1 & 7)
    bits[i2 >> 3] |= 1 << (i2 & 7)


def _bloom_may_contain_net(bits: bytes, name_bytes: bytes) -> bool:
    if len(bits) != _BLOOM_NET_BYTES:
        return True
    h = blake2b(name_bytes, digest_size=4).digest()
    i1 = ((h[0] | (h[1] << 8)) & (_BLOOM_NET_BITS - 1))
    if (bits[i1 >> 3] & (1 << (i1 & 7))) == 0:
        return False
    i2 = ((h[2] | (h[3] << 8)) & (_BLOOM_NET_BITS - 1))
    return (bits[i2 >> 3] & (1 << (i2 & 7))) != 0


def _bloom_add_prefix(bits: bytearray, prefix_bytes: bytes) -> None:
    h = blake2b(prefix_bytes, digest_size=6).digest()
    i1 = ((h[0] | (h[1] << 8)) & (_BLOOM_PFX_BITS - 1))
    i2 = ((h[2] | (h[3] << 8)) & (_BLOOM_PFX_BITS - 1))
    i3 = ((h[4] | (h[5] << 8)) & (_BLOOM_PFX_BITS - 1))
    bits[i1 >> 3] |= 1 << (i1 & 7)
    bits[i2 >> 3] |= 1 << (i2 & 7)
    bits[i3 >> 3] |= 1 << (i3 & 7)


def _bloom_may_contain_prefix(bits: bytes, prefix_bytes: bytes) -> bool:
    if len(bits) != _BLOOM_PFX_BYTES:
        return True
    h = blake2b(prefix_bytes, digest_size=6).digest()
    i1 = ((h[0] | (h[1] << 8)) & (_BLOOM_PFX_BITS - 1))
    if (bits[i1 >> 3] & (1 << (i1 & 7))) == 0:
        return False
    i2 = ((h[2] | (h[3] << 8)) & (_BLOOM_PFX_BITS - 1))
    if (bits[i2 >> 3] & (1 << (i2 & 7))) == 0:
        return False
    i3 = ((h[4] | (h[5] << 8)) & (_BLOOM_PFX_BITS - 1))
    return (bits[i3 >> 3] & (1 << (i3 & 7))) != 0


def _build_chunk_blooms(nets: Sequence["RawNetRoute"]) -> tuple[str, str]:
    """Build compact `(net_bloom_b64, prefix_bloom_b64)` for O(1) exact/prefix chunk pruning."""
    nbits = bytearray(_BLOOM_NET_BYTES)
    pbits = bytearray(_BLOOM_PFX_BYTES)
    seen_pfx: set[str] = set()
    for nr in nets:
        nm = nr.name
        _bloom_add_net(nbits, nm.encode("utf-8"))
        for pfx in _extract_hier_prefixes(nm):
            if pfx not in seen_pfx:
                seen_pfx.add(pfx)
                _bloom_add_prefix(pbits, pfx.encode("utf-8"))
    return (
        base64.b64encode(bytes(nbits)).decode("ascii"),
        base64.b64encode(bytes(pbits)).decode("ascii"),
    )


# ── Pydantic Manifest Models ─────────────────────────────────────────────────


class NetRouteNdrRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int = Field(ge=1, le=255)
    name: str = Field(min_length=1, max_length=128)
    layer_widths_um: dict[str, float] = Field(default_factory=dict)
    default_width_um: float | None = Field(default=None, gt=0.0)


class NetRouteChunkRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chunk_no: int = Field(ge=0, le=1_000_000)
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    byte_length: int = Field(gt=NET_ROUTE_PACK_HEADER_SIZE, le=MAX_NET_ROUTE_ARTIFACT_BYTES)
    raw_byte_length: int = Field(gt=0, le=MAX_NET_ROUTE_CHUNK_RAW_BYTES)
    codec: Literal["raw", "zlib", "lzma"] = "lzma"
    net_count: int = Field(ge=1)
    seg_count: int = Field(ge=0)
    via_exception_count: int = Field(ge=0, default=0)
    first_net: str = Field(min_length=1, max_length=1024)
    last_net: str = Field(min_length=1, max_length=1024)
    bbox_um: tuple[float, float, float, float]
    layer_mask: int = Field(ge=0)
    # 8x8 spatial tile occupancy bitmask on die_bbox_um (16-char lowercase hex, optional for backward compat)
    tile_mask_hex: str | None = Field(default=None, max_length=16)
    # 16x16 fine spatial tile occupancy bitmask (64-char lowercase hex)
    tile_mask_16_hex: str | None = Field(default=None, max_length=64)
    # Spatial bucket (0..255 = Hilbert 16x16 local tile, 256 = global/long nets; None for name-sorted packs)
    spatial_bucket: int | None = Field(default=None, ge=0, le=512)
    # Compact Bloom filters (base64) for O(1) exact/prefix pruning on spatially-ordered chunks
    net_bloom_b64: str | None = Field(default=None, max_length=512)
    prefix_bloom_b64: str | None = Field(default=None, max_length=128)


class NetRoutePackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    net_count: int = Field(ge=0)
    segment_count: int = Field(ge=0)
    h_segment_count: int = Field(ge=0, default=0)
    v_segment_count: int = Field(ge=0, default=0)
    diag_segment_count: int = Field(ge=0, default=0)
    via_total_count: int = Field(ge=0, default=0)
    via_exception_count: int = Field(ge=0, default=0)
    ndr_net_count: int = Field(ge=0, default=0)
    taper_exception_count: int = Field(ge=0, default=0)
    chunk_count: int = Field(ge=0)
    compressed_chunk_bytes: int = Field(ge=0)
    uncompressed_chunk_bytes: int = Field(ge=0)
    total_wirelength_um: float = Field(ge=0.0, default=0.0)


class NetRoutePackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-net-route"] = NET_ROUTE_PACK_FORMAT
    format_version: Literal[1] = NET_ROUTE_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=80)
    fp_ver: str = Field(min_length=1, max_length=120)
    design_stage: str | None = Field(default=None, max_length=100)
    design_name: str = Field(min_length=1, max_length=256)
    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"] = "def"
    includes_clock_nets: bool = False
    die_bbox_um: tuple[float, float, float, float]
    dbu_per_micron: float = Field(gt=0.0)
    coord_gcd_dbu: int = Field(ge=1)
    metal_layers: list[str] = Field(default_factory=list, max_length=256)
    layer_default_widths_um: list[float] = Field(default_factory=list, max_length=256)
    ndr_rules: list[NetRouteNdrRule] = Field(default_factory=list, max_length=255)
    taper_widths_um: list[float] = Field(default_factory=list, max_length=4096)
    via_masters: list[str] = Field(default_factory=list, max_length=65_535)
    # key = "<fl>-<tl>", "<fl>-<tl>:<orient>", or "<fl>-<tl>:<orient>@<w_fl>-<w_tl>" (fl < tl), value = index into via_masters
    default_via_by_layer_pair: dict[str, int] = Field(default_factory=dict)
    # Chunk partitioning order ("name" = legacy UTF-8 alphabetical CDC, "spatial" = 16x16 Hilbert tile CDC)
    chunk_order: Literal["name", "spatial"] = "name"
    chunks: list[NetRouteChunkRef] = Field(default_factory=list, max_length=100_000)
    totals: NetRoutePackTotals

    @model_validator(mode="after")
    def _validate_integrity(self) -> "NetRoutePackIndex":
        if not _is_printable(self.fp_ver) or not _is_printable(self.design_name):
            raise ValueError("fp_ver and design_name must be printable.")
        if self.design_stage is not None and not _is_printable(self.design_stage):
            raise ValueError("design_stage must be printable.")
        x0, y0, x1, y1 = self.die_bbox_um
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        if self.layer_default_widths_um and len(self.layer_default_widths_um) != len(self.metal_layers):
            raise ValueError("layer_default_widths_um length must match metal_layers.")
        seen_ndr: set[int] = set()
        for rule in self.ndr_rules:
            if rule.id in seen_ndr:
                raise ValueError(f"Duplicate NDR id {rule.id}.")
            seen_ndr.add(rule.id)
        for pair_key, vm_idx in self.default_via_by_layer_pair.items():
            if vm_idx < 0 or vm_idx >= len(self.via_masters):
                raise ValueError(f"default_via_by_layer_pair[{pair_key}] out of bounds ({vm_idx}).")
        prev_last: bytes | None = None
        for idx, ck in enumerate(self.chunks):
            if ck.chunk_no != idx:
                raise ValueError(f"chunks[{idx}].chunk_no must equal {idx}.")
            first_b = ck.first_net.encode("utf-8")
            last_b = ck.last_net.encode("utf-8")
            if first_b > last_b:
                raise ValueError(f"chunks[{idx}] first_net > last_net.")
            if self.chunk_order == "name" and prev_last is not None and first_b <= prev_last:
                raise ValueError(f"chunks[{idx}] is not strictly sorted after chunks[{idx - 1}].")
            prev_last = last_b
        return self


# ── Raw & Decoded Data Containers ────────────────────────────────────────────


@dataclass
class RawNetRoute:
    """One DEF net's canonicalized route data in quantized DBU grid units."""
    name: str
    ndr_id: int = 0
    # H-segments: (layer_idx, y_q, x0_q, len_q, taper_width_idx_or_neg1)
    h_segs: list[tuple[int, int, int, int, int]] = field(default_factory=list)
    # V-segments: (layer_idx, x_q, y0_q, len_q, taper_width_idx_or_neg1)
    v_segs: list[tuple[int, int, int, int, int]] = field(default_factory=list)
    # Non-Manhattan segments: (layer_idx, x0_q, y0_q, x1_q, y1_q, taper_width_idx_or_neg1)
    diag_segs: list[tuple[int, int, int, int, int, int]] = field(default_factory=list)
    # Vias (before implicit corner filtering): (from_layer, to_layer, x_q, y_q, via_master_idx)
    vias: list[tuple[int, int, int, int, int]] = field(default_factory=list)


@dataclass(frozen=True)
class BuiltNetRouteChunk:
    chunk_no: int
    sha256: str
    framed_bytes: bytes
    raw_byte_length: int
    codec: Literal["raw", "zlib", "lzma"]
    net_count: int
    seg_count: int
    via_exception_count: int
    first_net: str
    last_net: str
    bbox_um: tuple[float, float, float, float]
    layer_mask: int
    tile_mask: int = 0
    tile_mask_16: int = 0
    spatial_bucket: int | None = None
    net_bloom_b64: str | None = None
    prefix_bloom_b64: str | None = None


@dataclass(frozen=True)
class BuiltNetRoutePack:
    index: NetRoutePackIndex
    index_bytes: bytes
    index_sha256: str
    chunks: list[BuiltNetRouteChunk]
    via_resolution_stats: dict[str, int] | None = None
    via_filter_stats: dict[str, int] | None = None

    @property
    def total_bytes(self) -> int:
        return len(self.index_bytes) + sum(len(c.framed_bytes) for c in self.chunks)


@dataclass(frozen=True)
class DecodedNetSegment:
    layer: str
    layer_idx: int
    x0_um: float
    y0_um: float
    x1_um: float
    y1_um: float
    width_um: float
    orientation: Literal["H", "V", "D"]


@dataclass(frozen=True)
class DecodedNetVia:
    via_master: str
    from_layer: str
    to_layer: str
    from_layer_idx: int
    to_layer_idx: int
    x_um: float
    y_um: float
    implicit: bool


@dataclass(frozen=True)
class DecodedNetRoute:
    name: str
    ndr_name: str | None
    segments: list[DecodedNetSegment]
    vias: list[DecodedNetVia]


# ── Framing & Compression Helpers ────────────────────────────────────────────


def _codec_name(code: int) -> Literal["raw", "zlib", "lzma"]:
    if code == NET_ROUTE_CODEC_RAW:
        return "raw"
    if code == NET_ROUTE_CODEC_ZLIB:
        return "zlib"
    if code == NET_ROUTE_CODEC_LZMA:
        return "lzma"
    raise DomainError(f"Unsupported DAFPNET1 codec id {code}.", code="invalid_net_route_pack", status_code=422)


def _codec_code(name: str) -> int:
    if name == "raw":
        return NET_ROUTE_CODEC_RAW
    if name == "zlib":
        return NET_ROUTE_CODEC_ZLIB
    if name == "lzma":
        return NET_ROUTE_CODEC_LZMA
    raise ValueError(f"Unknown DAFPNET1 codec: {name}")


def _compress_payload(raw: bytes, codec: Literal["raw", "zlib", "lzma"], *, lzma_preset: int = 6) -> bytes:
    if codec == "raw":
        return raw
    if codec == "zlib":
        return zlib.compress(raw, level=6)
    if codec == "lzma":
        # Cap LZMA dictionary to chunk raw size (<= 1 MiB) to avoid wasting an 8 MiB dict on 256 KiB chunks.
        dict_size = min(1 << 20, max(65_536, 1 << max(16, (len(raw) - 1).bit_length())))
        filters = [{"id": lzma.FILTER_LZMA2, "preset": lzma_preset, "dict_size": dict_size}]
        return lzma.compress(raw, format=lzma.FORMAT_XZ, filters=filters)
    raise ValueError(f"Unsupported codec: {codec}")


def _decompress_payload(body: bytes, codec_code: int, *, max_bytes: int) -> bytes:
    if codec_code == NET_ROUTE_CODEC_RAW:
        if len(body) > max_bytes:
            raise DomainError("DAFPNET1 payload exceeds maximum raw byte limit.", code="invalid_net_route_pack", status_code=422)
        return body
    if codec_code == NET_ROUTE_CODEC_ZLIB:
        dobj = zlib.decompressobj()
        try:
            out = dobj.decompress(body, max_bytes + 1)
            if len(out) > max_bytes or dobj.unconsumed_tail:
                raise DomainError("DAFPNET1 zlib payload exceeds maximum size.", code="invalid_net_route_pack", status_code=422)
            tail = dobj.flush(max_bytes - len(out) + 1)
            if len(out) + len(tail) > max_bytes:
                raise DomainError("DAFPNET1 zlib payload exceeds maximum size.", code="invalid_net_route_pack", status_code=422)
            return out + tail
        except zlib.error as exc:
            raise DomainError("DAFPNET1 zlib stream is corrupt.", code="invalid_net_route_pack", status_code=422) from exc
    if codec_code == NET_ROUTE_CODEC_LZMA:
        dobj = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
        try:
            out = dobj.decompress(body, max_length=max_bytes + 1)
            if len(out) > max_bytes or not dobj.eof:
                raise DomainError("DAFPNET1 lzma payload exceeds maximum size or is incomplete.", code="invalid_net_route_pack", status_code=422)
            return out
        except lzma.LZMAError as exc:
            raise DomainError("DAFPNET1 lzma stream is corrupt.", code="invalid_net_route_pack", status_code=422) from exc
    raise DomainError(f"Unsupported DAFPNET1 codec {codec_code}.", code="invalid_net_route_pack", status_code=422)


def pack_net_route_frame(artifact_type: int, body: bytes, *, codec: Literal["raw", "zlib", "lzma"] = "lzma") -> bytes:
    if artifact_type not in (NET_ROUTE_ARTIFACT_TYPE_INDEX, NET_ROUTE_ARTIFACT_TYPE_CHUNK):
        raise ValueError(f"Invalid DAFPNET1 artifact_type: {artifact_type}")
    if len(body) > MAX_NET_ROUTE_BODY_BYTES:
        raise DomainError(
            f"DAFPNET1 artifact exceeds 16 MiB limit ({len(body) + NET_ROUTE_PACK_HEADER_SIZE} bytes).",
            code="net_route_pack_too_large",
            status_code=413,
        )
    return NET_ROUTE_PACK_HEADER.pack(
        NET_ROUTE_PACK_MAGIC,
        NET_ROUTE_PACK_FORMAT_VERSION,
        artifact_type,
        _codec_code(codec),
        0,
        len(body),
    ) + body


def unpack_net_route_frame(raw: bytes) -> tuple[int, int, int, bytes]:
    """Unpack `DAFPNET1` frame -> `(format_version, artifact_type, codec_code, compressed_body)`."""
    if len(raw) < NET_ROUTE_PACK_HEADER_SIZE:
        raise DomainError("DAFPNET1 artifact is truncated.", code="invalid_net_route_pack", status_code=422)
    if len(raw) > MAX_NET_ROUTE_ARTIFACT_BYTES:
        raise DomainError("DAFPNET1 artifact exceeds 16 MiB limit.", code="net_route_pack_too_large", status_code=413)
    magic, version, atype, codec_code, _reserved, body_len = NET_ROUTE_PACK_HEADER.unpack_from(raw, 0)
    if magic != NET_ROUTE_PACK_MAGIC:
        raise DomainError("Invalid DAFPNET1 magic header.", code="invalid_net_route_pack", status_code=422)
    if version != NET_ROUTE_PACK_FORMAT_VERSION:
        raise DomainError(f"Unsupported DAFPNET1 format_version {version}.", code="invalid_net_route_pack", status_code=422)
    if atype not in (NET_ROUTE_ARTIFACT_TYPE_INDEX, NET_ROUTE_ARTIFACT_TYPE_CHUNK):
        raise DomainError(f"Invalid DAFPNET1 artifact_type {atype}.", code="invalid_net_route_pack", status_code=422)
    if codec_code not in (NET_ROUTE_CODEC_RAW, NET_ROUTE_CODEC_ZLIB, NET_ROUTE_CODEC_LZMA):
        raise DomainError(f"Unsupported DAFPNET1 codec {codec_code}.", code="invalid_net_route_pack", status_code=422)
    if body_len != len(raw) - NET_ROUTE_PACK_HEADER_SIZE:
        raise DomainError("DAFPNET1 body length mismatch.", code="invalid_net_route_pack", status_code=422)
    return version, atype, codec_code, raw[NET_ROUTE_PACK_HEADER_SIZE:]


def pack_cas_chunk_batch(chunks: Sequence[tuple[str, bytes]]) -> bytes:
    """Pack `[(sha256_hex, raw_bytes), ...]` into a compact `DAFPBAT1` upload batch container."""
    out = bytearray(NET_ROUTE_BATCH_HEADER.pack(NET_ROUTE_BATCH_MAGIC, 1, len(chunks)))
    for sha_hex, payload in chunks:
        digest = bytes.fromhex(sha_hex)
        if len(digest) != 32:
            raise ValueError(f"Invalid SHA-256 hex: {sha_hex}")
        out.extend(NET_ROUTE_BATCH_ENTRY_HEADER.pack(digest, len(payload)))
        out.extend(payload)
    if len(out) > MAX_NET_ROUTE_ARTIFACT_BYTES:
        raise DomainError("CAS chunk batch exceeds 16 MiB limit.", code="batch_too_large", status_code=413)
    return bytes(out)


def unpack_cas_chunk_batch(raw: bytes) -> list[tuple[str, bytes]]:
    """Unpack `DAFPBAT1` upload batch container and verify every entry's SHA-256."""
    if len(raw) < NET_ROUTE_BATCH_HEADER.size:
        raise DomainError("CAS chunk batch is truncated.", code="invalid_chunk_batch", status_code=422)
    if len(raw) > MAX_NET_ROUTE_ARTIFACT_BYTES:
        raise DomainError("CAS chunk batch exceeds 16 MiB limit.", code="batch_too_large", status_code=413)
    magic, version, count = NET_ROUTE_BATCH_HEADER.unpack_from(raw, 0)
    if magic != NET_ROUTE_BATCH_MAGIC or version != 1:
        raise DomainError("Invalid CAS chunk batch header.", code="invalid_chunk_batch", status_code=422)
    if count > 4096:
        raise DomainError("Too many chunks in a single CAS batch (max 4096).", code="invalid_chunk_batch", status_code=422)
    pos = NET_ROUTE_BATCH_HEADER.size
    out: list[tuple[str, bytes]] = []
    n = len(raw)
    for _ in range(count):
        if pos + NET_ROUTE_BATCH_ENTRY_HEADER.size > n:
            raise DomainError("Truncated CAS batch entry header.", code="invalid_chunk_batch", status_code=422)
        digest_b, blen = NET_ROUTE_BATCH_ENTRY_HEADER.unpack_from(raw, pos)
        pos += NET_ROUTE_BATCH_ENTRY_HEADER.size
        if blen <= 0 or pos + blen > n:
            raise DomainError("Truncated CAS batch entry payload.", code="invalid_chunk_batch", status_code=422)
        payload = raw[pos : pos + blen]
        pos += blen
        actual = sha256(payload).digest()
        if actual != digest_b:
            raise DomainError("CAS batch chunk SHA-256 mismatch.", code="sha256_mismatch", status_code=422)
        out.append((digest_b.hex(), payload))
    if pos != n:
        raise DomainError("Trailing bytes in CAS chunk batch.", code="invalid_chunk_batch", status_code=422)
    return out


# ── Collinear Merge & Canonicalization ───────────────────────────────────────


def _merge_collinear_1d(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge touching/overlapping `[start, end]` intervals (sorted canonical output)."""
    if len(intervals) <= 1:
        return intervals
    intervals.sort()
    merged: list[tuple[int, int]] = []
    cur_s, cur_e = intervals[0]
    for s, e in intervals[1:]:
        if s <= cur_e:
            if e > cur_e:
                cur_e = e
        else:
            merged.append((cur_s, cur_e))
            cur_s, cur_e = s, e
    merged.append((cur_s, cur_e))
    return merged


def canonicalize_net_route(
    name: str,
    *,
    ndr_id: int = 0,
    h_segs: Sequence[tuple[int, int, int, int, int]] = (),
    v_segs: Sequence[tuple[int, int, int, int, int]] = (),
    diag_segs: Sequence[tuple[int, int, int, int, int, int]] = (),
    vias: Sequence[tuple[int, int, int, int, int]] = (),
) -> RawNetRoute:
    """Collinear-merge touching same-layer same-width H/V segments and canonically sort all records."""
    # Group H segments by (layer_idx, y_q, taper_idx)
    h_groups: dict[tuple[int, int, int], list[tuple[int, int]]] = {}
    for lidx, y_q, x0_q, length_q, taper_idx in h_segs:
        if length_q <= 0:
            continue
        h_groups.setdefault((lidx, y_q, taper_idx), []).append((x0_q, x0_q + length_q))
    canon_h: list[tuple[int, int, int, int, int]] = []
    for (lidx, y_q, taper_idx), ivs in h_groups.items():
        for s, e in _merge_collinear_1d(ivs):
            canon_h.append((lidx, y_q, s, e - s, taper_idx))
    canon_h.sort()

    # Group V segments by (layer_idx, x_q, taper_idx)
    v_groups: dict[tuple[int, int, int], list[tuple[int, int]]] = {}
    for lidx, x_q, y0_q, length_q, taper_idx in v_segs:
        if length_q <= 0:
            continue
        v_groups.setdefault((lidx, x_q, taper_idx), []).append((y0_q, y0_q + length_q))
    canon_v: list[tuple[int, int, int, int, int]] = []
    for (lidx, x_q, taper_idx), ivs in v_groups.items():
        for s, e in _merge_collinear_1d(ivs):
            canon_v.append((lidx, x_q, s, e - s, taper_idx))
    canon_v.sort()

    # Canonicalize diagonal segments (order endpoints consistently)
    canon_d_set: set[tuple[int, int, int, int, int, int]] = set()
    for lidx, x0_q, y0_q, x1_q, y1_q, taper_idx in diag_segs:
        if (x0_q, y0_q) == (x1_q, y1_q):
            continue
        if (x1_q, y1_q) < (x0_q, y0_q):
            x0_q, y0_q, x1_q, y1_q = x1_q, y1_q, x0_q, y0_q
        canon_d_set.add((lidx, x0_q, y0_q, x1_q, y1_q, taper_idx))
    canon_d = sorted(canon_d_set)

    # Canonicalize vias: normalize (from_layer <= to_layer), dedupe identical vias
    canon_vias_set: set[tuple[int, int, int, int, int]] = set()
    for fl, tl, vx, vy, vm_idx in vias:
        if fl > tl:
            fl, tl = tl, fl
        canon_vias_set.add((fl, tl, vx, vy, vm_idx))
    canon_vias = sorted(canon_vias_set)

    return RawNetRoute(
        name=name,
        ndr_id=ndr_id,
        h_segs=canon_h,
        v_segs=canon_v,
        diag_segs=canon_d,
        vias=canon_vias,
    )


DefaultViaMapKey = (
    tuple[int, int]
    | tuple[tuple[int, int], str]
    | tuple[tuple[int, int], str, str]
)

_WIDTH_CLASS_LABELS: tuple[str, ...] = ("1x", "1.5x", "2x", "3x", "4x+")
_WIDTH_PAIR_STR: tuple[tuple[str, ...], ...] = tuple(
    tuple(f"{a}-{b}" for b in _WIDTH_CLASS_LABELS) for a in _WIDTH_CLASS_LABELS
)
_STD_WIDTH_PAIR_STR = _WIDTH_PAIR_STR[0][0]  # "1x-1x"
_F32_STRUCT = struct.Struct("<f")


def _f32_round5(width_um: float) -> float:
    """Match chunk float32 taper table serialization (`struct.pack('<f')` -> `round(x, 5)`)."""
    return round(float(_F32_STRUCT.unpack(_F32_STRUCT.pack(round(float(width_um), 5)))[0]), 5)


def _width_ratio_to_class_rank(width_um: float, default_width_um: float) -> int:
    """Quantize a wire width relative to its layer default width into a deterministic rank (0..4)."""
    if default_width_um <= 0.0 or width_um <= 0.0:
        return 0
    ratio = width_um / default_width_um
    if ratio <= 1.25:
        return 0
    if ratio <= 1.75:
        return 1
    if ratio <= 2.5:
        return 2
    if ratio <= 3.5:
        return 3
    return 4


def _build_width_lookup_tables(
    *,
    metal_layers: Sequence[str],
    layer_default_widths_um: Sequence[float] | None,
    ndr_rules: Sequence[NetRouteNdrRule] | None,
) -> tuple[list[float], dict[int, tuple[int, ...]], dict[str, tuple[int, ...]]]:
    """Precompute per-layer default widths and per-NDR layer width-class rank tuples."""
    n_layers = max(len(metal_layers), len(layer_default_widths_um or ()))
    def_widths: list[float] = []
    for g in range(n_layers):
        w = (
            float(layer_default_widths_um[g])
            if layer_default_widths_um is not None and g < len(layer_default_widths_um) and layer_default_widths_um[g] > 0
            else 0.05
        )
        def_widths.append(w)

    ndr_rank_by_id: dict[int, tuple[int, ...]] = {}
    ndr_rank_by_name: dict[str, tuple[int, ...]] = {}
    if ndr_rules:
        for rule in ndr_rules:
            ranks: list[int] = []
            for g in range(n_layers):
                lname = metal_layers[g] if g < len(metal_layers) else f"M{g + 1}"
                rw = rule.layer_widths_um.get(lname)
                if rw is None or rw <= 0:
                    rw = rule.default_width_um
                if rw is None or rw <= 0:
                    ranks.append(0)
                else:
                    ranks.append(_width_ratio_to_class_rank(float(rw), def_widths[g]))
            rt = tuple(ranks)
            ndr_rank_by_id[rule.id] = rt
            ndr_rank_by_name[rule.name] = rt
    return def_widths, ndr_rank_by_id, ndr_rank_by_name


def _format_default_via_key(key: DefaultViaMapKey) -> str:
    if isinstance(key[0], tuple):
        if len(key) == 3:
            (fl, tl), orient, wclass = key  # type: ignore[misc]
            return f"{fl}-{tl}:{orient}@{wclass}"
        (fl, tl), orient = key  # type: ignore[misc]
        return f"{fl}-{tl}:{orient}"
    fl, tl = key  # type: ignore[misc]
    return f"{fl}-{tl}"


def _parse_default_via_key(pair_key: str) -> DefaultViaMapKey | None:
    base, sep, rest = pair_key.partition(":")
    fl_s, dash, tl_s = base.partition("-")
    if not dash or not fl_s.isdigit() or not tl_s.isdigit():
        return None
    fl_i, tl_i = int(fl_s), int(tl_s)
    if sep:
        orient, at_sep, wclass = rest.partition("@")
        if at_sep and wclass:
            return ((fl_i, tl_i), orient, wclass)
        if orient:
            return ((fl_i, tl_i), orient)
    return (fl_i, tl_i)


def _default_via_key_sort_key(key: DefaultViaMapKey) -> tuple[int, int, str, str]:
    if isinstance(key[0], tuple):
        if len(key) == 3:
            (fl, tl), orient, wclass = key  # type: ignore[misc]
            return (fl, tl, orient, wclass)
        (fl, tl), orient = key  # type: ignore[misc]
        return (fl, tl, orient, "")
    fl, tl = key  # type: ignore[misc]
    return (fl, tl, "", "")


def _pt_on_h_layer(
    layer: int,
    x: int,
    y: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    segs = h_by_ly.get((layer, y))
    if segs:
        for s0, s1 in segs:
            if s0 <= x <= s1:
                return True
    return False


def _pt_on_v_layer(
    layer: int,
    x: int,
    y: int,
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    segs = v_by_lx.get((layer, x))
    if segs:
        for s0, s1 in segs:
            if s0 <= y <= s1:
                return True
    return False


def _pt_on_hv_layer(
    layer: int,
    x: int,
    y: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> bool:
    return _pt_on_h_layer(layer, x, y, h_by_ly) or _pt_on_v_layer(layer, x, y, v_by_lx)


def _orient_from_hv_flags(fl_h: bool, fl_v: bool, tl_h: bool, tl_v: bool) -> str | None:
    if fl_h and not fl_v:
        if tl_v and not tl_h:
            return "HV"
        if tl_h and not tl_v:
            return "H"
    elif fl_v and not fl_h:
        if tl_h and not tl_v:
            return "VH"
        if tl_v and not tl_h:
            return "V"
    return None


def _infer_junction_orientation(
    fl: int,
    tl: int,
    vx: int,
    vy: int,
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> str | None:
    """Infer deterministic junction orientation (`HV`, `VH`, `H`, `V`, or `None`) from touching H/V segments."""
    return _orient_from_hv_flags(
        _pt_on_h_layer(fl, vx, vy, h_by_ly),
        _pt_on_v_layer(fl, vx, vy, v_by_lx),
        _pt_on_h_layer(tl, vx, vy, h_by_ly),
        _pt_on_v_layer(tl, vx, vy, v_by_lx),
    )


def _lookup_default_via(
    default_via_map: dict[DefaultViaMapKey, int],
    fl: int,
    tl: int,
    orientation: str | None,
    width_class: str | None = None,
) -> int | None:
    pair = (fl, tl)
    if width_class is not None:
        if orientation is not None:
            vm = default_via_map.get((pair, orientation, width_class))
            if vm is not None:
                return vm
        vm = default_via_map.get((pair, "", width_class))
        if vm is not None:
            return vm
    if orientation is not None:
        vm = default_via_map.get((pair, orientation))
        if vm is not None:
            return vm
    return default_via_map.get(pair)


def _find_implicit_via_points(
    fl: int,
    tl: int,
    endpoints_by_layer: dict[int, set[tuple[int, int]]],
    h_by_ly: dict[tuple[int, int], list[tuple[int, int]]],
    v_by_lx: dict[tuple[int, int], list[tuple[int, int]]],
) -> set[tuple[int, int]]:
    pts_a = endpoints_by_layer.get(fl)
    pts_b = endpoints_by_layer.get(tl)
    if not pts_a or not pts_b:
        return set()
    found = pts_a & pts_b
    for vx, vy in pts_a:
        if (vx, vy) not in found and _pt_on_hv_layer(tl, vx, vy, h_by_ly, v_by_lx):
            found.add((vx, vy))
    for vx, vy in pts_b:
        if (vx, vy) not in found and _pt_on_hv_layer(fl, vx, vy, h_by_ly, v_by_lx):
            found.add((vx, vy))
    return found


VIA_FILTER_STAT_KEYS: tuple[str, ...] = (
    "total",
    "omitted",
    "omitted_corner",
    "omitted_t_junction",
    "exceptions",
    "not_adjacent",
    "default_mismatch",
    "endpoint_miss",
    "t_junction_miss",
    "one_side_endpoint",
    "one_side_interior",
    "floating",
    "encoded_endpoint_ref",
    "encoded_seg_interior",
    "encoded_coord",
    "coord_zero_seg_net",
    "coord_stacked_dup",
    "coord_with_segs",
)


def new_via_filter_stats() -> dict[str, int]:
    """Return a zero-initialized condition-breakdown counter dict for `_filter_via_exceptions`."""
    return {k: 0 for k in VIA_FILTER_STAT_KEYS}


def format_via_filter_log(stats: dict[str, int]) -> str:
    """Format a compact, non-sensitive summary of via exception filtering and encoding tiers."""
    total = max(0, int(stats.get("total", 0)))
    denom = total if total > 0 else 1
    omitted = int(stats.get("omitted", 0))
    exceptions = int(stats.get("exceptions", 0))
    exc_denom = exceptions if exceptions > 0 else 1

    def _pct(val: int, base: int) -> str:
        return f"{val:,} ({100.0 * val / base:.1f}%)" if total > 0 and base > 0 else "0 (0.0%)"

    return (
        f"[net_route] via filter (total={total:,}): "
        f"omitted={_pct(omitted, denom)} "
        f"[corner={int(stats.get('omitted_corner', 0)):,}, t_junc={int(stats.get('omitted_t_junction', 0)):,}] | "
        f"exceptions={_pct(exceptions, denom)} "
        f"[not_adjacent={int(stats.get('not_adjacent', 0)):,}, "
        f"default_mismatch={int(stats.get('default_mismatch', 0)):,}, "
        f"endpoint_miss={int(stats.get('endpoint_miss', 0)):,} "
        f"(one_ep={int(stats.get('one_side_endpoint', 0)):,}, "
        f"one_int={int(stats.get('one_side_interior', 0)):,}, "
        f"float={int(stats.get('floating', 0)):,}), "
        f"t_junction_miss={int(stats.get('t_junction_miss', 0)):,}] | "
        f"encoding [ep_ref={_pct(int(stats.get('encoded_endpoint_ref', 0)), exc_denom)}, "
        f"seg_int={_pct(int(stats.get('encoded_seg_interior', 0)), exc_denom)}, "
        f"coord={_pct(int(stats.get('encoded_coord', 0)), exc_denom)} "
        f"(zero_seg={int(stats.get('coord_zero_seg_net', 0)):,}, "
        f"stacked={int(stats.get('coord_stacked_dup', 0)):,}, "
        f"with_segs={int(stats.get('coord_with_segs', 0)):,})]"
    )


_FORK_CALIBRATE_CTX: dict[str, Any] = {}
_FORK_ENCODE_CTX: dict[str, Any] = {}


def _can_use_fork_pool() -> bool:
    return (
        hasattr(os, "fork")
        and "fork" in multiprocessing.get_all_start_methods()
        and threading.active_count() == 1
    )


def _get_taper_rank_cached(
    layer: int,
    tw_idx: int,
    default_widths: Sequence[float],
    taper_widths_f32: Sequence[float],
    cache: dict[tuple[int, int], int],
) -> int:
    ck = (layer, tw_idx)
    r = cache.get(ck)
    if r is None:
        def_w = default_widths[layer] if layer < len(default_widths) else 0.05
        r = _width_ratio_to_class_rank(taper_widths_f32[tw_idx], def_w)
        cache[ck] = r
    return r


def _calibrate_slice(
    nets: Sequence[RawNetRoute],
    start: int,
    end: int,
    *,
    enable_width_classes: bool,
    default_widths: Sequence[float],
    ndr_rank_by_id: dict[int, tuple[int, ...]],
    taper_widths_f32: Sequence[float],
) -> tuple[
    dict[tuple[int, int], dict[int, int]],
    dict[tuple[int, int, str, str], dict[int, int]],
]:
    any_pair_freq: dict[tuple[int, int], dict[int, int]] = {}
    # Single unified junction frequency table: (fl, tl, geom_orient_or_empty, wclass_or_empty) -> {vm_idx: count}
    junc_freq: dict[tuple[int, int, str, str], dict[int, int]] = {}

    taper_rank_cache: dict[tuple[int, int], int] = {}
    n_taper_w = len(taper_widths_f32)
    has_taper_table = enable_width_classes and n_taper_w > 0
    w_pair_str = _WIDTH_PAIR_STR
    std_wclass = _STD_WIDTH_PAIR_STR if enable_width_classes else ""

    for i in range(start, end):
        net = nets[i]
        vias = net.vias
        if not vias:
            continue
        adj_vias: list[tuple[int, int, int, int, int]] = []
        via_mask = 0
        for v in vias:
            fl, tl, _, _, vm_idx = v
            if tl == fl + 1:
                adj_vias.append(v)
                via_mask |= (1 << fl) | (1 << tl)
                pair = (fl, tl)
                d = any_pair_freq.get(pair)
                if d is None:
                    any_pair_freq[pair] = {vm_idx: 1}
                else:
                    d[vm_idx] = d.get(vm_idx, 0) + 1
        if not adj_vias:
            continue

        h_segs = net.h_segs
        v_segs = net.v_segs
        d_segs = net.diag_segs
        if not h_segs and not v_segs and not d_segs:
            continue

        endpoints_by_layer: dict[int, set[tuple[int, int]]] = {}
        h_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
        v_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
        d_tw_by_lpt: dict[tuple[int, int, int], int] | None = None
        net_has_taper = False
        ndr_ranks = ndr_rank_by_id.get(net.ndr_id) if (enable_width_classes and net.ndr_id > 0) else None

        for lidx, y_q, x0_q, length_q, tw in h_segs:
            if not (via_mask & (1 << lidx)):
                continue
            if has_taper_table and 0 <= tw < n_taper_w:
                net_has_taper = True
            x1_q = x0_q + length_q
            pts = endpoints_by_layer.get(lidx)
            if pts is None:
                endpoints_by_layer[lidx] = {(x0_q, y_q), (x1_q, y_q)}
            else:
                pts.add((x0_q, y_q))
                pts.add((x1_q, y_q))
            h_key = (lidx, y_q)
            hl = h_by_ly.get(h_key)
            if hl is None:
                h_by_ly[h_key] = [(x0_q, x1_q, tw)]
            else:
                hl.append((x0_q, x1_q, tw))

        for lidx, x_q, y0_q, length_q, tw in v_segs:
            if not (via_mask & (1 << lidx)):
                continue
            if has_taper_table and 0 <= tw < n_taper_w:
                net_has_taper = True
            y1_q = y0_q + length_q
            pts = endpoints_by_layer.get(lidx)
            if pts is None:
                endpoints_by_layer[lidx] = {(x_q, y0_q), (x_q, y1_q)}
            else:
                pts.add((x_q, y0_q))
                pts.add((x_q, y1_q))
            v_key = (lidx, x_q)
            vl = v_by_lx.get(v_key)
            if vl is None:
                v_by_lx[v_key] = [(y0_q, y1_q, tw)]
            else:
                vl.append((y0_q, y1_q, tw))

        if d_segs:
            for lidx, x0_q, y0_q, x1_q, y1_q, tw in d_segs:
                if not (via_mask & (1 << lidx)):
                    continue
                pts = endpoints_by_layer.get(lidx)
                if pts is None:
                    endpoints_by_layer[lidx] = {(x0_q, y0_q), (x1_q, y1_q)}
                else:
                    pts.add((x0_q, y0_q))
                    pts.add((x1_q, y1_q))
                if has_taper_table and 0 <= tw < n_taper_w:
                    net_has_taper = True
                    if d_tw_by_lpt is None:
                        d_tw_by_lpt = {}
                    r = _get_taper_rank_cached(lidx, tw, default_widths, taper_widths_f32, taper_rank_cache)
                    k0 = (lidx, x0_q, y0_q)
                    k1 = (lidx, x1_q, y1_q)
                    if r > d_tw_by_lpt.get(k0, -1):
                        d_tw_by_lpt[k0] = r
                    if r > d_tw_by_lpt.get(k1, -1):
                        d_tw_by_lpt[k1] = r

        ep_get = endpoints_by_layer.get
        h_get = h_by_ly.get
        v_get = v_by_lx.get
        for fl, tl, vx, vy, vm_idx in adj_vias:
            pts_a = ep_get(fl)
            pts_b = ep_get(tl)
            if pts_a is None or pts_b is None:
                continue
            pt = (vx, vy)
            a_ep = pt in pts_a
            b_ep = pt in pts_b
            if not a_ep and not b_ep:
                continue

            fl_h = False
            fl_v = False
            hsegs_a = h_get((fl, vy))
            if hsegs_a is not None:
                for s0, s1, _ in hsegs_a:
                    if s0 <= vx <= s1:
                        fl_h = True
                        break
            vsegs_a = v_get((fl, vx))
            if vsegs_a is not None:
                for s0, s1, _ in vsegs_a:
                    if s0 <= vy <= s1:
                        fl_v = True
                        break
            if not a_ep and not (fl_h or fl_v):
                continue

            tl_h = False
            tl_v = False
            hsegs_b = h_get((tl, vy))
            if hsegs_b is not None:
                for s0, s1, _ in hsegs_b:
                    if s0 <= vx <= s1:
                        tl_h = True
                        break
            vsegs_b = v_get((tl, vx))
            if vsegs_b is not None:
                for s0, s1, _ in vsegs_b:
                    if s0 <= vy <= s1:
                        tl_v = True
                        break
            if not b_ep and not (tl_h or tl_v):
                continue

            if fl_h and not fl_v:
                orient = "HV" if (tl_v and not tl_h) else ("H" if (tl_h and not tl_v) else "")
            elif fl_v and not fl_h:
                orient = "VH" if (tl_h and not tl_v) else ("V" if (tl_v and not tl_h) else "")
            else:
                orient = ""

            if not enable_width_classes:
                wclass = ""
            elif not net_has_taper:
                if ndr_ranks is None:
                    wclass = std_wclass
                else:
                    r_fl = ndr_ranks[fl] if fl < len(ndr_ranks) else 0
                    r_tl = ndr_ranks[tl] if tl < len(ndr_ranks) else 0
                    wclass = w_pair_str[r_fl][r_tl]
            else:
                base_fl = ndr_ranks[fl] if (ndr_ranks is not None and fl < len(ndr_ranks)) else 0
                base_tl = ndr_ranks[tl] if (ndr_ranks is not None and tl < len(ndr_ranks)) else 0
                r_fl = -1
                if hsegs_a is not None:
                    for s0, s1, tw in hsegs_a:
                        if s0 <= vx <= s1:
                            rr = _get_taper_rank_cached(fl, tw, default_widths, taper_widths_f32, taper_rank_cache) if 0 <= tw < n_taper_w else base_fl
                            if rr > r_fl:
                                r_fl = rr
                if vsegs_a is not None:
                    for s0, s1, tw in vsegs_a:
                        if s0 <= vy <= s1:
                            rr = _get_taper_rank_cached(fl, tw, default_widths, taper_widths_f32, taper_rank_cache) if 0 <= tw < n_taper_w else base_fl
                            if rr > r_fl:
                                r_fl = rr
                if d_tw_by_lpt is not None:
                    dr = d_tw_by_lpt.get((fl, vx, vy), -1)
                    if dr > r_fl:
                        r_fl = dr
                if r_fl < 0:
                    r_fl = base_fl

                r_tl = -1
                if hsegs_b is not None:
                    for s0, s1, tw in hsegs_b:
                        if s0 <= vx <= s1:
                            rr = _get_taper_rank_cached(tl, tw, default_widths, taper_widths_f32, taper_rank_cache) if 0 <= tw < n_taper_w else base_tl
                            if rr > r_tl:
                                r_tl = rr
                if vsegs_b is not None:
                    for s0, s1, tw in vsegs_b:
                        if s0 <= vy <= s1:
                            rr = _get_taper_rank_cached(tl, tw, default_widths, taper_widths_f32, taper_rank_cache) if 0 <= tw < n_taper_w else base_tl
                            if rr > r_tl:
                                r_tl = rr
                if d_tw_by_lpt is not None:
                    dr = d_tw_by_lpt.get((tl, vx, vy), -1)
                    if dr > r_tl:
                        r_tl = dr
                if r_tl < 0:
                    r_tl = base_tl
                wclass = w_pair_str[r_fl][r_tl]

            jk = (fl, tl, orient, wclass)
            jd = junc_freq.get(jk)
            if jd is None:
                junc_freq[jk] = {vm_idx: 1}
            else:
                jd[vm_idx] = jd.get(vm_idx, 0) + 1

    return any_pair_freq, junc_freq


def _fork_calibrate_slice_worker(
    bounds: tuple[int, int],
) -> tuple[dict[tuple[int, int], dict[int, int]], dict[tuple[int, int, str, str], dict[int, int]]]:
    ctx = _FORK_CALIBRATE_CTX
    return _calibrate_slice(
        ctx["nets"],
        bounds[0],
        bounds[1],
        enable_width_classes=ctx["enable_width_classes"],
        default_widths=ctx["default_widths"],
        ndr_rank_by_id=ctx["ndr_rank_by_id"],
        taper_widths_f32=ctx["taper_widths_f32"],
    )


def calibrate_default_via_map(
    nets: Sequence[RawNetRoute],
    *,
    fallback_pair_freq: dict[tuple[int, int], Counter[int]] | None = None,
    metal_layers: Sequence[str] | None = None,
    layer_default_widths_um: Sequence[float] | None = None,
    ndr_rules: Sequence[NetRouteNdrRule] | None = None,
    taper_widths_um: Sequence[float] | None = None,
    min_width_override_count: int = 2,
    workers: int | None = None,
) -> dict[DefaultViaMapKey, int]:
    """Select optimal `(fl, tl)`, `((fl, tl), geom_orient)`, and `((fl, tl), geom_orient, width_class)` defaults.

    Every key dimension (adjacent layer pair, touching H/V junction orientation, and wire width class
    from `layer_default_widths_um` / `ndr_rules` / `taper_widths_um`) is 100% deterministically
    recomputable by decoders from wire geometry + net metadata alone, keeping implicit 0-byte via
    omission strictly lossless (including preserving exact non-default multi-cut via masters).
    """
    enable_width_classes = bool(
        (layer_default_widths_um and (ndr_rules or taper_widths_um))
        or (ndr_rules and any(r.layer_widths_um or r.default_width_um for r in ndr_rules))
        or taper_widths_um
    )
    default_widths: list[float] = []
    ndr_rank_by_id: dict[int, tuple[int, ...]] = {}
    taper_widths_f32: list[float] = []
    if enable_width_classes:
        default_widths, ndr_rank_by_id, _ = _build_width_lookup_tables(
            metal_layers=metal_layers or (),
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
        )
        taper_widths_f32 = [_f32_round5(w) for w in (taper_widths_um or ())]

    n_nets = len(nets)
    eff_workers = (
        max(1, int(workers))
        if workers is not None
        else min(16, max(2, os.cpu_count() or 4))
    )
    any_pair_freq: dict[tuple[int, int], dict[int, int]] = {}
    junc_freq: dict[tuple[int, int, str, str], dict[int, int]] = {}
    if n_nets >= 20_000 and eff_workers > 1 and _can_use_fork_pool():
        n_slices = min(eff_workers, max(2, n_nets // 5_000))
        step = (n_nets + n_slices - 1) // n_slices
        slices = [(s, min(n_nets, s + step)) for s in range(0, n_nets, step)]
        _FORK_CALIBRATE_CTX.clear()
        _FORK_CALIBRATE_CTX.update(
            {
                "nets": nets,
                "enable_width_classes": enable_width_classes,
                "default_widths": default_widths,
                "ndr_rank_by_id": ndr_rank_by_id,
                "taper_widths_f32": taper_widths_f32,
            }
        )
        try:
            mp_ctx = multiprocessing.get_context("fork")
            with mp_ctx.Pool(processes=len(slices)) as pool:
                parts = pool.map(_fork_calibrate_slice_worker, slices)
        finally:
            _FORK_CALIBRATE_CTX.clear()
        for p_any, p_junc in parts:
            for k, d in p_any.items():
                dst = any_pair_freq.setdefault(k, {})
                for vm, cnt in d.items():
                    dst[vm] = dst.get(vm, 0) + cnt
            for k, d in p_junc.items():
                dst = junc_freq.setdefault(k, {})
                for vm, cnt in d.items():
                    dst[vm] = dst.get(vm, 0) + cnt
    else:
        any_pair_freq, junc_freq = _calibrate_slice(
            nets,
            0,
            n_nets,
            enable_width_classes=enable_width_classes,
            default_widths=default_widths,
            ndr_rank_by_id=ndr_rank_by_id,
            taper_widths_f32=taper_widths_f32,
        )

    return _fold_calibration_frequencies(
        any_pair_freq=any_pair_freq,
        junc_freq=junc_freq,
        fallback_pair_freq=fallback_pair_freq,
        enable_width_classes=enable_width_classes,
        min_width_override_count=min_width_override_count,
    )


def _fold_calibration_frequencies(
    *,
    any_pair_freq: dict[tuple[int, int], dict[int, int]],
    junc_freq: dict[tuple[int, int, str, str], dict[int, int]],
    fallback_pair_freq: dict[tuple[int, int], Counter[int]] | None,
    enable_width_classes: bool,
    min_width_override_count: int = 2,
) -> dict[DefaultViaMapKey, int]:
    """Fold compact unique `(fl, tl, orient, wclass)` frequency counts into optimal `default_via_by_layer_pair`."""
    junc_all_freq: dict[tuple[int, int], dict[int, int]] = {}
    junc_none_freq: dict[tuple[int, int], dict[int, int]] = {}
    junc_orient_freq: dict[tuple[tuple[int, int], str], dict[int, int]] = {}
    junc_wc_all_freq: dict[tuple[tuple[int, int], str], dict[int, int]] = {}
    junc_wc_none_freq: dict[tuple[tuple[int, int], str], dict[int, int]] = {}
    junc_orient_wc_freq: dict[tuple[tuple[int, int], str, str], dict[int, int]] = {}

    for (fl, tl, orient, wclass), d in junc_freq.items():
        pair = (fl, tl)
        dst_all = junc_all_freq.setdefault(pair, {})
        for vm, cnt in d.items():
            dst_all[vm] = dst_all.get(vm, 0) + cnt
        if not orient:
            dst_n = junc_none_freq.setdefault(pair, {})
            for vm, cnt in d.items():
                dst_n[vm] = dst_n.get(vm, 0) + cnt
        else:
            dst_o = junc_orient_freq.setdefault((pair, orient), {})
            for vm, cnt in d.items():
                dst_o[vm] = dst_o.get(vm, 0) + cnt
        if enable_width_classes and wclass:
            dst_wa = junc_wc_all_freq.setdefault((pair, wclass), {})
            for vm, cnt in d.items():
                dst_wa[vm] = dst_wa.get(vm, 0) + cnt
            if not orient:
                dst_wn = junc_wc_none_freq.setdefault((pair, wclass), {})
                for vm, cnt in d.items():
                    dst_wn[vm] = dst_wn.get(vm, 0) + cnt
            else:
                dst_ow = junc_orient_wc_freq.setdefault((pair, orient, wclass), {})
                for vm, cnt in d.items():
                    dst_ow[vm] = dst_ow.get(vm, 0) + cnt

    def _pick_winner(ctr: dict[int, int] | Counter[int]) -> tuple[int, int]:
        vm, cnt = min(ctr.items(), key=lambda kv: (-kv[1], kv[0]))
        return vm, cnt

    all_pairs: set[tuple[int, int]] = set(any_pair_freq.keys()) | set(junc_all_freq.keys())
    if fallback_pair_freq:
        all_pairs.update(fallback_pair_freq.keys())

    wclasses_by_pair: dict[tuple[int, int], set[str]] = {}
    if enable_width_classes:
        for pair, wc in junc_wc_all_freq:
            wclasses_by_pair.setdefault(pair, set()).add(wc)

    min_wc = max(1, int(min_width_override_count))
    default_via_map: dict[DefaultViaMapKey, int] = {}
    for pair in sorted(all_pairs):
        if pair in junc_none_freq:
            bare_vm, _ = _pick_winner(junc_none_freq[pair])
        elif pair in junc_all_freq:
            bare_vm, _ = _pick_winner(junc_all_freq[pair])
        elif fallback_pair_freq and pair in fallback_pair_freq:
            bare_vm, _ = _pick_winner(fallback_pair_freq[pair])
        elif pair in any_pair_freq:
            bare_vm, _ = _pick_winner(any_pair_freq[pair])
        else:
            continue
        default_via_map[pair] = bare_vm
        for orient in ("H", "HV", "V", "VH"):
            octr = junc_orient_freq.get((pair, orient))
            if octr:
                ovm, _ = _pick_winner(octr)
                if ovm != bare_vm:
                    default_via_map[(pair, orient)] = ovm

        if enable_width_classes and pair in wclasses_by_pair:
            fl, tl = pair
            for wclass in sorted(wclasses_by_pair[pair]):
                wnctr = junc_wc_none_freq.get((pair, wclass))
                if wnctr:
                    wvm, wcnt = _pick_winner(wnctr)
                    if wcnt >= min_wc and wvm != bare_vm:
                        default_via_map[(pair, "", wclass)] = wvm
                else:
                    ori_winners: set[int] = set()
                    ori_total = 0
                    for orient in ("H", "HV", "V", "VH"):
                        owctr = junc_orient_wc_freq.get((pair, orient, wclass))
                        if owctr:
                            owm, owc = _pick_winner(owctr)
                            ori_winners.add(owm)
                            ori_total += owc
                    if len(ori_winners) == 1 and ori_total >= min_wc:
                        sole_vm = next(iter(ori_winners))
                        if sole_vm != bare_vm and any(
                            _lookup_default_via(default_via_map, fl, tl, orient, None) != sole_vm
                            for orient in ("H", "HV", "V", "VH")
                            if (pair, orient, wclass) in junc_orient_wc_freq
                        ):
                            default_via_map[(pair, "", wclass)] = sole_vm

                for orient in ("H", "HV", "V", "VH"):
                    owctr = junc_orient_wc_freq.get((pair, orient, wclass))
                    if not owctr:
                        continue
                    owm, owc = _pick_winner(owctr)
                    if owc >= min_wc and _lookup_default_via(default_via_map, fl, tl, orient, wclass) != owm:
                        default_via_map[(pair, orient, wclass)] = owm
    return default_via_map


def _prepare_default_via_lookup(
    default_via_map: dict[DefaultViaMapKey, int],
) -> tuple[bool, bool, dict[tuple[int, int], set[int]]]:
    has_oriented_defaults = False
    has_width_defaults = False
    candidate_vms_by_pair: dict[tuple[int, int], set[int]] = {}
    for k, vm in default_via_map.items():
        if isinstance(k[0], tuple):
            pair = k[0]
            if len(k) == 3:
                has_width_defaults = True
                if k[1]:
                    has_oriented_defaults = True
            else:
                has_oriented_defaults = True
        else:
            pair = k
        candidate_vms_by_pair.setdefault(pair, set()).add(vm)
    return has_oriented_defaults, has_width_defaults, candidate_vms_by_pair


def _scan_layer_hv_idx(
    layer: int,
    vx: int,
    vy: int,
    h_idx_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]],
    v_idx_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]],
) -> tuple[bool, bool, tuple[int, int] | None]:
    """Single-pass check returning `(on_h, on_v, first_interior_hit)` for `(layer, vx, vy)`."""
    on_h = False
    on_v = False
    int_hit: tuple[int, int] | None = None
    hsegs = h_idx_by_ly.get((layer, vy))
    if hsegs is not None:
        for x0_q, x1_q, seg_idx in hsegs:
            if x0_q <= vx <= x1_q:
                on_h = True
                if x0_q < vx < x1_q:
                    int_hit = (seg_idx, vx - x0_q)
                    break
    vsegs = v_idx_by_lx.get((layer, vx))
    if vsegs is not None:
        for y0_q, y1_q, seg_idx in vsegs:
            if y0_q <= vy <= y1_q:
                on_v = True
                if int_hit is None and y0_q < vy < y1_q:
                    int_hit = (seg_idx, vy - y0_q)
                    break
                if int_hit is not None:
                    break
    return on_h, on_v, int_hit


def _build_ep_ref_any_map(
    h_segs: Sequence[tuple[int, int, int, int, int]],
    v_segs: Sequence[tuple[int, int, int, int, int]],
    d_segs: Sequence[tuple[int, int, int, int, int, int]],
) -> dict[tuple[int, int], int]:
    hc = len(h_segs)
    vc = len(v_segs)
    m: dict[tuple[int, int], int] = {}
    sd = m.setdefault
    for k, (_, y_q, x0_q, length_q, _) in enumerate(h_segs):
        ep0 = k << 1
        sd((x0_q, y_q), ep0)
        sd((x0_q + length_q, y_q), ep0 | 1)
    for k, (_, x_q, y0_q, length_q, _) in enumerate(v_segs):
        ep0 = (hc + k) << 1
        sd((x_q, y0_q), ep0)
        sd((x_q, y0_q + length_q), ep0 | 1)
    for k, (_, x0_q, y0_q, x1_q, y1_q, _) in enumerate(d_segs):
        ep0 = (hc + vc + k) << 1
        sd((x0_q, y0_q), ep0)
        sd((x1_q, y1_q), ep0 | 1)
    return m


def _build_any_layer_interior_maps(
    h_segs: Sequence[tuple[int, int, int, int, int]],
    v_segs: Sequence[tuple[int, int, int, int, int]],
) -> tuple[dict[int, list[tuple[int, int, int]]], dict[int, list[tuple[int, int, int]]]]:
    hc = len(h_segs)
    hy: dict[int, list[tuple[int, int, int]]] = {}
    for k, (_, y_q, x0_q, length_q, _) in enumerate(h_segs):
        hy.setdefault(y_q, []).append((x0_q, x0_q + length_q, k))
    vx_map: dict[int, list[tuple[int, int, int]]] = {}
    for k, (_, x_q, y0_q, length_q, _) in enumerate(v_segs):
        vx_map.setdefault(x_q, []).append((y0_q, y0_q + length_q, hc + k))
    return hy, vx_map


def _lookup_any_layer_interior(
    vx: int,
    vy: int,
    h_idx_by_y: dict[int, list[tuple[int, int, int]]],
    v_idx_by_x: dict[int, list[tuple[int, int, int]]],
) -> tuple[int, int] | None:
    hsegs_any = h_idx_by_y.get(vy)
    if hsegs_any is not None:
        best_seg = -1
        best_off = 0
        for x0_q, x1_q, seg_idx in hsegs_any:
            if x0_q < vx < x1_q and (best_seg < 0 or seg_idx < best_seg):
                best_seg = seg_idx
                best_off = vx - x0_q
        if best_seg >= 0:
            return best_seg, best_off
    vsegs_any = v_idx_by_x.get(vx)
    if vsegs_any is not None:
        best_seg = -1
        best_off = 0
        for y0_q, y1_q, seg_idx in vsegs_any:
            if y0_q < vy < y1_q and (best_seg < 0 or seg_idx < best_seg):
                best_seg = seg_idx
                best_off = vy - y0_q
        if best_seg >= 0:
            return best_seg, best_off
    return None


def _junction_width_class_taper(
    fl: int,
    tl: int,
    vx: int,
    vy: int,
    *,
    h_segs: Sequence[tuple[int, int, int, int, int]],
    v_segs: Sequence[tuple[int, int, int, int, int]],
    hc: int,
    h_idx_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]],
    v_idx_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]],
    d_tw_by_lpt: dict[tuple[int, int, int], int] | None,
    ndr_ranks: tuple[int, ...] | None,
    default_widths: Sequence[float],
    taper_widths_f32: Sequence[float],
    tr_cache: dict[tuple[int, int], int],
) -> str:
    n_taper_w = len(taper_widths_f32)
    base_fl = ndr_ranks[fl] if (ndr_ranks is not None and fl < len(ndr_ranks)) else 0
    base_tl = ndr_ranks[tl] if (ndr_ranks is not None and tl < len(ndr_ranks)) else 0
    r_fl = -1
    hsegs_a = h_idx_by_ly.get((fl, vy))
    if hsegs_a is not None:
        for x0_q, x1_q, seg_idx in hsegs_a:
            if x0_q <= vx <= x1_q:
                tw = h_segs[seg_idx][4]
                rr = _get_taper_rank_cached(fl, tw, default_widths, taper_widths_f32, tr_cache) if 0 <= tw < n_taper_w else base_fl
                if rr > r_fl:
                    r_fl = rr
    vsegs_a = v_idx_by_lx.get((fl, vx))
    if vsegs_a is not None:
        for y0_q, y1_q, seg_idx in vsegs_a:
            if y0_q <= vy <= y1_q:
                tw = v_segs[seg_idx - hc][4]
                rr = _get_taper_rank_cached(fl, tw, default_widths, taper_widths_f32, tr_cache) if 0 <= tw < n_taper_w else base_fl
                if rr > r_fl:
                    r_fl = rr
    if d_tw_by_lpt is not None:
        dr = d_tw_by_lpt.get((fl, vx, vy), -1)
        if dr > r_fl:
            r_fl = dr
    if r_fl < 0:
        r_fl = base_fl

    r_tl = -1
    hsegs_b = h_idx_by_ly.get((tl, vy))
    if hsegs_b is not None:
        for x0_q, x1_q, seg_idx in hsegs_b:
            if x0_q <= vx <= x1_q:
                tw = h_segs[seg_idx][4]
                rr = _get_taper_rank_cached(tl, tw, default_widths, taper_widths_f32, tr_cache) if 0 <= tw < n_taper_w else base_tl
                if rr > r_tl:
                    r_tl = rr
    vsegs_b = v_idx_by_lx.get((tl, vx))
    if vsegs_b is not None:
        for y0_q, y1_q, seg_idx in vsegs_b:
            if y0_q <= vy <= y1_q:
                tw = v_segs[seg_idx - hc][4]
                rr = _get_taper_rank_cached(tl, tw, default_widths, taper_widths_f32, tr_cache) if 0 <= tw < n_taper_w else base_tl
                if rr > r_tl:
                    r_tl = rr
    if d_tw_by_lpt is not None:
        dr = d_tw_by_lpt.get((tl, vx, vy), -1)
        if dr > r_tl:
            r_tl = dr
    if r_tl < 0:
        r_tl = base_tl
    return _WIDTH_PAIR_STR[r_fl][r_tl]


def _classify_net_vias(
    net: RawNetRoute,
    default_via_map: dict[DefaultViaMapKey, int],
    *,
    has_oriented_defaults: bool,
    candidate_vms_by_pair: dict[tuple[int, int], set[int]],
    has_width_defaults: bool = False,
    default_widths: Sequence[float] | None = None,
    ndr_rank_by_id: dict[int, tuple[int, ...]] | None = None,
    taper_widths_f32: Sequence[float] | None = None,
    taper_rank_cache: dict[tuple[int, int], int] | None = None,
    stats_out: dict[str, int] | None = None,
) -> tuple[
    list[tuple[int, int, int, int, int, int]],
    list[tuple[int, int, int, int, int, int, int]],
    list[tuple[int, int, int, int, int]],
    int,
]:
    """Filter implicit corner/T-junction vias and partition remaining exceptions into 3 compact tiers.

    Returns `(ep_excs, int_excs, coord_excs, total_via_count)`:
    - `ep_excs`: `[(ep_ref, fl, tl, vx, vy, vm_idx), ...]` where `ep_ref = (seg_idx << 1) | end_bit`
      (0 coordinate bytes: covers single-sided endpoint pin-landing, stacked vias at wire endpoints,
      and non-default corner/T-junction vias).
    - `int_excs`: `[(seg_idx, offset_q, fl, tl, vx, vy, vm_idx), ...]` where `offset_q > 0` along
      an H (`seg_idx < hc`) or V (`hc <= seg_idx < hc + vc`) segment (1D offset: covers mid-segment
      pin-landing after collinear merge, X-crossings, and stacked mid-segment vias).
    - `coord_excs`: `[(vx, vy, fl, tl, vm_idx), ...]` (2D fallback: truly floating / 0-segment-net vias).
    """
    vias = net.vias
    if not vias:
        return [], [], [], 0

    h_segs = net.h_segs
    v_segs = net.v_segs
    d_segs = net.diag_segs
    hc = len(h_segs)
    vc = len(v_segs)
    dc = len(d_segs)
    n_vias = len(vias)

    # Fast path for 0-segment nets (all vias go straight to coord_excs with zero dict allocations)
    if not hc and not vc and not dc:
        coord_excs = [(vx, vy, fl, tl, vm_idx) for fl, tl, vx, vy, vm_idx in vias]
        if stats_out is not None:
            st_not_adj = sum(1 for fl, tl, _, _, _ in vias if tl != fl + 1)
            st_float = n_vias - st_not_adj
            stats_out["total"] = stats_out.get("total", 0) + n_vias
            stats_out["exceptions"] = stats_out.get("exceptions", 0) + n_vias
            stats_out["not_adjacent"] = stats_out.get("not_adjacent", 0) + st_not_adj
            stats_out["endpoint_miss"] = stats_out.get("endpoint_miss", 0) + st_float
            stats_out["floating"] = stats_out.get("floating", 0) + st_float
            stats_out["encoded_coord"] = stats_out.get("encoded_coord", 0) + n_vias
            seen_pts: set[tuple[int, int]] = set()
            st_c_zero = 0
            st_c_dup = 0
            for vx, vy, _, _, _ in coord_excs:
                pt = (vx, vy)
                if pt in seen_pts:
                    st_c_dup += 1
                else:
                    seen_pts.add(pt)
                    st_c_zero += 1
            stats_out["coord_zero_seg_net"] = stats_out.get("coord_zero_seg_net", 0) + st_c_zero
            stats_out["coord_stacked_dup"] = stats_out.get("coord_stacked_dup", 0) + st_c_dup
        return [], [], coord_excs, n_vias

    # Bitmask of layers touched by vias in this net (zero set allocations; skips unrelated layer segments)
    via_mask = 0
    for fl, tl, _, _, _ in vias:
        via_mask |= (1 << fl) | (1 << tl)

    # Unified single-copy segment tables (zero nested closures -> direct LOAD_FAST locals)
    h_idx_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
    v_idx_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
    ep_ref_by_lpt: dict[tuple[int, int, int], int] = {}
    ep_sd = ep_ref_by_lpt.setdefault
    seg_mask = 0
    hv_mask = 0

    n_taper_w = len(taper_widths_f32) if taper_widths_f32 else 0
    has_taper_tbl = has_width_defaults and n_taper_w > 0
    net_has_taper = False
    d_tw_by_lpt: dict[tuple[int, int, int], int] | None = None
    tr_cache = taper_rank_cache

    if hc:
        h_get_m = h_idx_by_ly.get
        for k, (lidx, y_q, x0_q, length_q, tw) in enumerate(h_segs):
            bit = 1 << lidx
            if not (via_mask & bit):
                continue
            seg_mask |= bit
            hv_mask |= bit
            if has_taper_tbl and 0 <= tw < n_taper_w:
                net_has_taper = True
            x1_q = x0_q + length_q
            hk = (lidx, y_q)
            hl = h_get_m(hk)
            if hl is None:
                h_idx_by_ly[hk] = [(x0_q, x1_q, k)]
            else:
                hl.append((x0_q, x1_q, k))
            ep0 = k << 1
            ep_sd((lidx, x0_q, y_q), ep0)
            ep_sd((lidx, x1_q, y_q), ep0 | 1)

    if vc:
        v_get_m = v_idx_by_lx.get
        for k, (lidx, x_q, y0_q, length_q, tw) in enumerate(v_segs):
            bit = 1 << lidx
            if not (via_mask & bit):
                continue
            seg_mask |= bit
            hv_mask |= bit
            if has_taper_tbl and 0 <= tw < n_taper_w:
                net_has_taper = True
            y1_q = y0_q + length_q
            seg_idx = hc + k
            vk = (lidx, x_q)
            vl = v_get_m(vk)
            if vl is None:
                v_idx_by_lx[vk] = [(y0_q, y1_q, seg_idx)]
            else:
                vl.append((y0_q, y1_q, seg_idx))
            ep0 = seg_idx << 1
            ep_sd((lidx, x_q, y0_q), ep0)
            ep_sd((lidx, x_q, y1_q), ep0 | 1)

    if dc:
        for k, (lidx, x0_q, y0_q, x1_q, y1_q, tw) in enumerate(d_segs):
            bit = 1 << lidx
            if not (via_mask & bit):
                continue
            seg_mask |= bit
            seg_idx = hc + vc + k
            ep0 = seg_idx << 1
            ep_sd((lidx, x0_q, y0_q), ep0)
            ep_sd((lidx, x1_q, y1_q), ep0 | 1)
            if has_taper_tbl and 0 <= tw < n_taper_w:
                net_has_taper = True
                if d_tw_by_lpt is None:
                    d_tw_by_lpt = {}
                if tr_cache is None:
                    tr_cache = {}
                r = _get_taper_rank_cached(lidx, tw, default_widths or (), taper_widths_f32 or (), tr_cache)
                k0 = (lidx, x0_q, y0_q)
                k1 = (lidx, x1_q, y1_q)
                if r > d_tw_by_lpt.get(k0, -1):
                    d_tw_by_lpt[k0] = r
                if r > d_tw_by_lpt.get(k1, -1):
                    d_tw_by_lpt[k1] = r

    ndr_ranks = (
        ndr_rank_by_id.get(net.ndr_id)
        if (has_width_defaults and ndr_rank_by_id and net.ndr_id > 0)
        else None
    )

    ep_ref_any: dict[tuple[int, int], int] | None = None
    h_idx_by_y: dict[int, list[tuple[int, int, int]]] | None = None
    v_idx_by_x: dict[int, list[tuple[int, int, int]]] | None = None

    ep_excs: list[tuple[int, int, int, int, int, int]] = []
    int_excs: list[tuple[int, int, int, int, int, int, int]] = []
    coord_excs: list[tuple[int, int, int, int, int]] = []
    ep_append = ep_excs.append
    int_append = int_excs.append
    coord_append = coord_excs.append

    ep_get = ep_ref_by_lpt.get
    cand_get = candidate_vms_by_pair.get
    w_pair_str = _WIDTH_PAIR_STR
    std_wclass = _STD_WIDTH_PAIR_STR

    st_omitted = 0
    st_omitted_corner = 0
    st_omitted_t_junc = 0
    st_not_adj = 0
    st_def_mis = 0
    st_ep_miss = 0
    st_t_miss = 0
    st_one_ep = 0
    st_one_int = 0
    st_float = 0

    for fl, tl, vx, vy, vm_idx in vias:
        fl_bit = 1 << fl
        tl_bit = 1 << tl
        ep_a = ep_get((fl, vx, vy)) if (seg_mask & fl_bit) else None
        ep_b = ep_get((tl, vx, vy)) if (seg_mask & tl_bit) else None

        if tl != fl + 1:
            st_not_adj += 1
            if ep_a is not None:
                ep_append((ep_a, fl, tl, vx, vy, vm_idx))
                continue
            if ep_b is not None:
                ep_append((ep_b, fl, tl, vx, vy, vm_idx))
                continue
            if ep_ref_any is None:
                ep_ref_any = _build_ep_ref_any_map(h_segs, v_segs, d_segs)
            ep_any = ep_ref_any.get((vx, vy))
            if ep_any is not None:
                ep_append((ep_any, fl, tl, vx, vy, vm_idx))
                continue
            int_hit: tuple[int, int] | None = None
            if hv_mask & fl_bit:
                _, _, int_hit = _scan_layer_hv_idx(fl, vx, vy, h_idx_by_ly, v_idx_by_lx)
            if int_hit is None and (hv_mask & tl_bit):
                _, _, int_hit = _scan_layer_hv_idx(tl, vx, vy, h_idx_by_ly, v_idx_by_lx)
            if int_hit is None and (hc or vc):
                if h_idx_by_y is None:
                    h_idx_by_y, v_idx_by_x = _build_any_layer_interior_maps(h_segs, v_segs)
                int_hit = _lookup_any_layer_interior(vx, vy, h_idx_by_y, v_idx_by_x)  # type: ignore[arg-type]
            if int_hit is not None:
                int_append((int_hit[0], int_hit[1], fl, tl, vx, vy, vm_idx))
            else:
                coord_append((vx, vy, fl, tl, vm_idx))
            continue

        # Adjacent pair (tl == fl + 1)
        if ep_a is not None and ep_b is not None:
            cand_vms = cand_get((fl, tl))
            if cand_vms is not None and vm_idx in cand_vms:
                if has_oriented_defaults:
                    a_h, a_v, _ = _scan_layer_hv_idx(fl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                    b_h, b_v, _ = _scan_layer_hv_idx(tl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                    orient = _orient_from_hv_flags(a_h, a_v, b_h, b_v)
                else:
                    orient = None
                if not has_width_defaults:
                    wclass = None
                elif not net_has_taper:
                    if ndr_ranks is None:
                        wclass = std_wclass
                    else:
                        wclass = w_pair_str[ndr_ranks[fl] if fl < len(ndr_ranks) else 0][
                            ndr_ranks[tl] if tl < len(ndr_ranks) else 0
                        ]
                else:
                    if tr_cache is None:
                        tr_cache = {}
                    wclass = _junction_width_class_taper(
                        fl, tl, vx, vy,
                        h_segs=h_segs, v_segs=v_segs, hc=hc,
                        h_idx_by_ly=h_idx_by_ly, v_idx_by_lx=v_idx_by_lx,
                        d_tw_by_lpt=d_tw_by_lpt, ndr_ranks=ndr_ranks,
                        default_widths=default_widths or (), taper_widths_f32=taper_widths_f32 or (),
                        tr_cache=tr_cache,
                    )
                if _lookup_default_via(default_via_map, fl, tl, orient, wclass) == vm_idx:
                    st_omitted += 1
                    st_omitted_corner += 1
                    continue
            st_def_mis += 1
            ep_append((ep_a, fl, tl, vx, vy, vm_idx))
            continue

        if ep_a is not None:
            if hv_mask & tl_bit:
                b_h, b_v, _ = _scan_layer_hv_idx(tl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                if b_h or b_v:
                    cand_vms = cand_get((fl, tl))
                    if cand_vms is not None and vm_idx in cand_vms:
                        if has_oriented_defaults:
                            a_h, a_v, _ = _scan_layer_hv_idx(fl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                            orient = _orient_from_hv_flags(a_h, a_v, b_h, b_v)
                        else:
                            orient = None
                        if not has_width_defaults:
                            wclass = None
                        elif not net_has_taper:
                            if ndr_ranks is None:
                                wclass = std_wclass
                            else:
                                wclass = w_pair_str[ndr_ranks[fl] if fl < len(ndr_ranks) else 0][
                                    ndr_ranks[tl] if tl < len(ndr_ranks) else 0
                                ]
                        else:
                            if tr_cache is None:
                                tr_cache = {}
                            wclass = _junction_width_class_taper(
                                fl, tl, vx, vy,
                                h_segs=h_segs, v_segs=v_segs, hc=hc,
                                h_idx_by_ly=h_idx_by_ly, v_idx_by_lx=v_idx_by_lx,
                                d_tw_by_lpt=d_tw_by_lpt, ndr_ranks=ndr_ranks,
                                default_widths=default_widths or (), taper_widths_f32=taper_widths_f32 or (),
                                tr_cache=tr_cache,
                            )
                        if _lookup_default_via(default_via_map, fl, tl, orient, wclass) == vm_idx:
                            st_omitted += 1
                            st_omitted_t_junc += 1
                            continue
                    st_def_mis += 1
                    ep_append((ep_a, fl, tl, vx, vy, vm_idx))
                    continue
            st_ep_miss += 1
            st_one_ep += 1
            ep_append((ep_a, fl, tl, vx, vy, vm_idx))
            continue

        if ep_b is not None:
            if hv_mask & fl_bit:
                a_h, a_v, _ = _scan_layer_hv_idx(fl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                if a_h or a_v:
                    cand_vms = cand_get((fl, tl))
                    if cand_vms is not None and vm_idx in cand_vms:
                        if has_oriented_defaults:
                            b_h, b_v, _ = _scan_layer_hv_idx(tl, vx, vy, h_idx_by_ly, v_idx_by_lx)
                            orient = _orient_from_hv_flags(a_h, a_v, b_h, b_v)
                        else:
                            orient = None
                        if not has_width_defaults:
                            wclass = None
                        elif not net_has_taper:
                            if ndr_ranks is None:
                                wclass = std_wclass
                            else:
                                wclass = w_pair_str[ndr_ranks[fl] if fl < len(ndr_ranks) else 0][
                                    ndr_ranks[tl] if tl < len(ndr_ranks) else 0
                                ]
                        else:
                            if tr_cache is None:
                                tr_cache = {}
                            wclass = _junction_width_class_taper(
                                fl, tl, vx, vy,
                                h_segs=h_segs, v_segs=v_segs, hc=hc,
                                h_idx_by_ly=h_idx_by_ly, v_idx_by_lx=v_idx_by_lx,
                                d_tw_by_lpt=d_tw_by_lpt, ndr_ranks=ndr_ranks,
                                default_widths=default_widths or (), taper_widths_f32=taper_widths_f32 or (),
                                tr_cache=tr_cache,
                            )
                        if _lookup_default_via(default_via_map, fl, tl, orient, wclass) == vm_idx:
                            st_omitted += 1
                            st_omitted_t_junc += 1
                            continue
                    st_def_mis += 1
                    ep_append((ep_b, fl, tl, vx, vy, vm_idx))
                    continue
            st_ep_miss += 1
            st_one_ep += 1
            ep_append((ep_b, fl, tl, vx, vy, vm_idx))
            continue

        # Neither fl nor tl has an endpoint at (vx, vy): X-crossing, one-side interior, or floating/stacked
        a_on = False
        a_int: tuple[int, int] | None = None
        if hv_mask & fl_bit:
            a_h, a_v, a_int = _scan_layer_hv_idx(fl, vx, vy, h_idx_by_ly, v_idx_by_lx)
            a_on = a_h or a_v
        b_on = False
        b_int: tuple[int, int] | None = None
        if hv_mask & tl_bit:
            b_h, b_v, b_int = _scan_layer_hv_idx(tl, vx, vy, h_idx_by_ly, v_idx_by_lx)
            b_on = b_h or b_v

        if a_on and b_on:
            st_t_miss += 1
        elif a_on or b_on:
            st_ep_miss += 1
            st_one_int += 1
        else:
            st_ep_miss += 1
            st_float += 1

        if ep_ref_any is None:
            ep_ref_any = _build_ep_ref_any_map(h_segs, v_segs, d_segs)
        ep_any = ep_ref_any.get((vx, vy))
        if ep_any is not None:
            ep_append((ep_any, fl, tl, vx, vy, vm_idx))
            continue

        int_hit = a_int if a_int is not None else b_int
        if int_hit is None and (hc or vc):
            if h_idx_by_y is None:
                h_idx_by_y, v_idx_by_x = _build_any_layer_interior_maps(h_segs, v_segs)
            int_hit = _lookup_any_layer_interior(vx, vy, h_idx_by_y, v_idx_by_x)  # type: ignore[arg-type]
        if int_hit is not None:
            int_append((int_hit[0], int_hit[1], fl, tl, vx, vy, vm_idx))
            continue

        coord_append((vx, vy, fl, tl, vm_idx))

    if stats_out is not None:
        stats_out["total"] = stats_out.get("total", 0) + n_vias
        stats_out["omitted"] = stats_out.get("omitted", 0) + st_omitted
        stats_out["omitted_corner"] = stats_out.get("omitted_corner", 0) + st_omitted_corner
        stats_out["omitted_t_junction"] = stats_out.get("omitted_t_junction", 0) + st_omitted_t_junc
        stats_out["exceptions"] = stats_out.get("exceptions", 0) + (n_vias - st_omitted)
        stats_out["not_adjacent"] = stats_out.get("not_adjacent", 0) + st_not_adj
        stats_out["default_mismatch"] = stats_out.get("default_mismatch", 0) + st_def_mis
        stats_out["endpoint_miss"] = stats_out.get("endpoint_miss", 0) + st_ep_miss
        stats_out["t_junction_miss"] = stats_out.get("t_junction_miss", 0) + st_t_miss
        stats_out["one_side_endpoint"] = stats_out.get("one_side_endpoint", 0) + st_one_ep
        stats_out["one_side_interior"] = stats_out.get("one_side_interior", 0) + st_one_int
        stats_out["floating"] = stats_out.get("floating", 0) + st_float
        stats_out["encoded_endpoint_ref"] = stats_out.get("encoded_endpoint_ref", 0) + len(ep_excs)
        stats_out["encoded_seg_interior"] = stats_out.get("encoded_seg_interior", 0) + len(int_excs)
        stats_out["encoded_coord"] = stats_out.get("encoded_coord", 0) + len(coord_excs)
        if coord_excs:
            seen_coord_pts: set[tuple[int, int]] = set()
            st_c_dup = 0
            st_c_segs = 0
            for vx, vy, _, _, _ in coord_excs:
                pt = (vx, vy)
                if pt in seen_coord_pts:
                    st_c_dup += 1
                else:
                    seen_coord_pts.add(pt)
                    st_c_segs += 1
            stats_out["coord_stacked_dup"] = stats_out.get("coord_stacked_dup", 0) + st_c_dup
            stats_out["coord_with_segs"] = stats_out.get("coord_with_segs", 0) + st_c_segs

    return ep_excs, int_excs, coord_excs, n_vias


def _filter_via_exceptions(
    net: RawNetRoute,
    default_via_map: dict[DefaultViaMapKey, int],
    *,
    metal_layers: Sequence[str] | None = None,
    layer_default_widths_um: Sequence[float] | None = None,
    ndr_rules: Sequence[NetRouteNdrRule] | None = None,
    taper_widths_um: Sequence[float] | None = None,
    stats_out: dict[str, int] | None = None,
) -> tuple[list[tuple[int, int, int, int, int]], int]:
    """Separate explicit via exceptions from implicit adjacent-layer corner and T-junction vias.

    Returns `(via_exceptions, total_via_count)`. Optionally accumulates condition breakdown counters into `stats_out`.
    A via `(fl, tl, x, y, vm_idx)` is omitted (0 bytes) ONLY when:
    1. `tl == fl + 1` (adjacent metal pair),
    2. `default_via_map` matches `vm_idx` for `((fl, tl), orientation, width_class)` / `((fl, tl), orientation)`
       / `(fl, tl)`, AND
    3. `(x, y)` is a segment endpoint on `fl` (or `tl`) that touches a segment or endpoint on `tl` (or `fl`)
       (covers both endpoint-endpoint corner vias and collinear-merged T-junction vias; never triggers on
       interior X-crossings).
    Stacked vias, pin-landing vias (missing one adjacent metal segment), X-crossing vias, and explicit
    non-default vias (including non-default multi-cut variants) are always preserved losslessly!
    """
    if not net.vias:
        return [], 0
    has_oriented_defaults, has_width_defaults, candidate_vms_by_pair = _prepare_default_via_lookup(default_via_map)
    default_widths: list[float] | None = None
    ndr_rank_by_id: dict[int, tuple[int, ...]] | None = None
    taper_widths_f32: list[float] | None = None
    if has_width_defaults:
        default_widths, ndr_rank_by_id, _ = _build_width_lookup_tables(
            metal_layers=metal_layers or (),
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
        )
        taper_widths_f32 = [_f32_round5(w) for w in (taper_widths_um or ())]
    ep_excs, int_excs, coord_excs, n_vias = _classify_net_vias(
        net,
        default_via_map,
        has_oriented_defaults=has_oriented_defaults,
        candidate_vms_by_pair=candidate_vms_by_pair,
        has_width_defaults=has_width_defaults,
        default_widths=default_widths,
        ndr_rank_by_id=ndr_rank_by_id,
        taper_widths_f32=taper_widths_f32,
        stats_out=stats_out,
    )
    exceptions: list[tuple[int, int, int, int, int]] = []
    for _, fl, tl, vx, vy, vm_idx in ep_excs:
        exceptions.append((fl, tl, vx, vy, vm_idx))
    for _, _, fl, tl, vx, vy, vm_idx in int_excs:
        exceptions.append((fl, tl, vx, vy, vm_idx))
    for vx, vy, fl, tl, vm_idx in coord_excs:
        exceptions.append((fl, tl, vx, vy, vm_idx))
    exceptions.sort()
    return exceptions, n_vias


# ── Chunk Binary Encoder / Decoder ───────────────────────────────────────────


def _encode_str_table(items: Sequence[str]) -> bytes:
    encoded = [s.encode("utf-8") for s in items]
    out = bytearray(_encode_uvarints([len(encoded)]))
    if encoded:
        out.extend(_encode_uvarints([len(b) for b in encoded]))
        for b in encoded:
            out.extend(b)
    return bytes(out)


def _decode_str_table(buf: memoryview, pos: int) -> tuple[list[str], int]:
    cnt_l, pos = _decode_uvarints(buf, pos, 1)
    cnt = cnt_l[0]
    if cnt == 0:
        return [], pos
    lens, pos = _decode_uvarints(buf, pos, cnt)
    out: list[str] = []
    n = len(buf)
    for ln in lens:
        if pos + ln > n:
            raise DomainError("Truncated chunk string table in DAFPNET1.", code="invalid_net_route_pack", status_code=422)
        out.append(bytes(buf[pos : pos + ln]).decode("utf-8", "replace"))
        pos += ln
    return out, pos


def encode_net_route_chunk_raw(
    nets: Sequence[RawNetRoute],
    default_via_map: dict[DefaultViaMapKey, int],
    *,
    metal_layers: Sequence[str],
    ndr_name_by_id: dict[int, str],
    via_masters: Sequence[str],
    taper_widths_um: Sequence[float],
    scale_to_um: float,
    layer_default_widths_um: Sequence[float] | None = None,
    ndr_rules: Sequence[NetRouteNdrRule] | None = None,
    via_filter_stats_out: dict[str, int] | None = None,
    _precomputed_via_lookup: tuple[bool, bool, dict[tuple[int, int], set[int]]] | None = None,
    _precomputed_width_tables: tuple[Sequence[float], dict[int, tuple[int, ...]], Sequence[float]] | None = None,
) -> tuple[bytes, int, int, int, tuple[float, float, float, float], int]:
    """Encode a slice of canonically sorted `RawNetRoute`s into self-contained columnar SoA chunk bytes (`NETC` v4).

    Each chunk carries its own lossless `chunk_coord_gcd`, per-net `(min_x, min_y)` anchor deltas,
    compact local symbol tables (layers, NDR names, exception via masters, taper widths, unified via specs),
    and 3-tier lossless via exceptions (0-coord endpoint refs, 1D segment-interior offsets, 2D delta coords)
    so global table additions or off-grid coordinates in other chunks NEVER invalidate unchanged chunk SHA-256s.
    Returns `(raw_bytes, total_segs, via_exc_count, total_vias, bbox_um, global_layer_mask)`.
    """
    net_count = len(nets)
    if net_count == 0:
        raise ValueError("Cannot encode an empty DAFPNET1 chunk.")

    # Build deterministic chunk-local symbol tables (sorted canonically by symbol string)
    used_layers_g: set[int] = set()
    used_ndr_names: set[str] = set()
    used_global_via_specs: set[tuple[int, int, int]] = set()
    used_taper_vals: set[float] = set()

    if _precomputed_via_lookup is not None:
        has_oriented_defaults, has_width_defaults, candidate_vms_by_pair = _precomputed_via_lookup
    else:
        has_oriented_defaults, has_width_defaults, candidate_vms_by_pair = _prepare_default_via_lookup(default_via_map)

    default_widths: Sequence[float] | None = None
    ndr_rank_by_id: dict[int, tuple[int, ...]] | None = None
    taper_widths_f32: Sequence[float] | None = None
    if has_width_defaults:
        if _precomputed_width_tables is not None:
            default_widths, ndr_rank_by_id, taper_widths_f32 = _precomputed_width_tables
        else:
            default_widths, ndr_rank_by_id, _ = _build_width_lookup_tables(
                metal_layers=metal_layers,
                layer_default_widths_um=layer_default_widths_um,
                ndr_rules=ndr_rules,
            )
            taper_widths_f32 = [_f32_round5(w) for w in taper_widths_um]
    taper_rank_cache: dict[tuple[int, int], int] = {}

    classified_vias_per_net: list[
        tuple[
            list[tuple[int, int, int, int, int, int]],
            list[tuple[int, int, int, int, int, int, int]],
            list[tuple[int, int, int, int, int]],
        ]
    ] = []
    total_vias = 0
    chunk_gcd = 0
    _gcd = math.gcd
    n_taper_um = len(taper_widths_um)
    add_spec = used_global_via_specs.add
    for net in nets:
        if net.ndr_id > 0 and net.ndr_id in ndr_name_by_id:
            used_ndr_names.add(ndr_name_by_id[net.ndr_id])
        for lidx, y_q, x0_q, length_q, tw in net.h_segs:
            used_layers_g.add(lidx)
            if chunk_gcd != 1:
                chunk_gcd = _gcd(chunk_gcd, abs(y_q), abs(x0_q), abs(length_q))
            if 0 <= tw < n_taper_um:
                used_taper_vals.add(round(float(taper_widths_um[tw]), 5))
        for lidx, x_q, y0_q, length_q, tw in net.v_segs:
            used_layers_g.add(lidx)
            if chunk_gcd != 1:
                chunk_gcd = _gcd(chunk_gcd, abs(x_q), abs(y0_q), abs(length_q))
            if 0 <= tw < n_taper_um:
                used_taper_vals.add(round(float(taper_widths_um[tw]), 5))
        for lidx, x0_q, y0_q, x1_q, y1_q, tw in net.diag_segs:
            used_layers_g.add(lidx)
            if chunk_gcd != 1:
                chunk_gcd = _gcd(chunk_gcd, abs(x0_q), abs(y0_q), abs(x1_q), abs(y1_q))
            if 0 <= tw < n_taper_um:
                used_taper_vals.add(round(float(taper_widths_um[tw]), 5))
        ep_excs, int_excs, coord_excs, n_vias = _classify_net_vias(
            net,
            default_via_map,
            has_oriented_defaults=has_oriented_defaults,
            candidate_vms_by_pair=candidate_vms_by_pair,
            has_width_defaults=has_width_defaults,
            default_widths=default_widths,
            ndr_rank_by_id=ndr_rank_by_id,
            taper_widths_f32=taper_widths_f32,
            taper_rank_cache=taper_rank_cache,
            stats_out=via_filter_stats_out,
        )
        total_vias += n_vias
        classified_vias_per_net.append((ep_excs, int_excs, coord_excs))
        # Endpoint via coords already coincide with segment endpoints folded into chunk_gcd above
        for _, fl, tl, _, _, vm_idx in ep_excs:
            add_spec((fl, tl, vm_idx))
        for _, _, fl, tl, vx, vy, vm_idx in int_excs:
            add_spec((fl, tl, vm_idx))
            if chunk_gcd != 1:
                chunk_gcd = _gcd(chunk_gcd, abs(vx), abs(vy))
        for vx, vy, fl, tl, vm_idx in coord_excs:
            add_spec((fl, tl, vm_idx))
            if chunk_gcd != 1:
                chunk_gcd = _gcd(chunk_gcd, abs(vx), abs(vy))

    if chunk_gcd <= 0:
        chunk_gcd = 1
    elif chunk_gcd > 0xFFFFFFFF:
        chunk_gcd = 1

    # Fold unique exception via layers & via master names in O(unique specs) instead of O(all via exceptions)
    used_via_names: set[str] = set()
    via_layer_mask = 0
    n_via_masters = len(via_masters)
    for fl, tl, vm_idx in used_global_via_specs:
        used_layers_g.add(fl)
        used_layers_g.add(tl)
        via_layer_mask |= (1 << fl) | (1 << tl)
        used_via_names.add(via_masters[vm_idx] if 0 <= vm_idx < n_via_masters else f"VIA_{fl}_{tl}")

    local_layer_names = sorted(
        (metal_layers[g] if 0 <= g < len(metal_layers) else f"M{g + 1}") for g in used_layers_g
    )
    local_layer_id_by_name = {nm: i for i, nm in enumerate(local_layer_names)}
    g_to_local_layer = {
        g: local_layer_id_by_name[metal_layers[g] if 0 <= g < len(metal_layers) else f"M{g + 1}"]
        for g in used_layers_g
    }

    local_ndr_names = sorted(used_ndr_names)
    local_ndr_id_by_name = {nm: i + 1 for i, nm in enumerate(local_ndr_names)}  # 1-based; 0 = default

    local_via_names = sorted(used_via_names)
    local_via_id_by_name = {nm: i for i, nm in enumerate(local_via_names)}

    local_taper_vals = sorted(used_taper_vals)
    local_taper_id_by_val = {v: i for i, v in enumerate(local_taper_vals)}

    # Build deterministic unified chunk-local via spec table in O(unique specs) + direct global triple -> spec_id map
    via_specs_set: set[tuple[int, int, int]] = set()
    g_spec_to_local_tuple: dict[tuple[int, int, int], tuple[int, int, int]] = {}
    for g_spec in used_global_via_specs:
        fl, tl, vm_idx = g_spec
        vm_name = via_masters[vm_idx] if 0 <= vm_idx < n_via_masters else f"VIA_{fl}_{tl}"
        loc_t = (g_to_local_layer[fl], g_to_local_layer[tl], local_via_id_by_name[vm_name])
        via_specs_set.add(loc_t)
        g_spec_to_local_tuple[g_spec] = loc_t
    local_via_specs = sorted(via_specs_set)
    local_via_spec_id = {sp: i for i, sp in enumerate(local_via_specs)}
    global_via_to_spec_id = {g_spec: local_via_spec_id[loc_t] for g_spec, loc_t in g_spec_to_local_tuple.items()}

    # 1. Front-coded net names + shared per-net anchor deltas (in chunk_gcd units)
    prefix_lens: list[int] = []
    suffix_lens: list[int] = []
    suffix_blob = bytearray()
    prev_name_b = b""
    net_anchor_x_deltas: list[int] = []
    net_anchor_y_deltas: list[int] = []
    net_bbox_w: list[int] = []
    net_bbox_h: list[int] = []
    prev_ax = 0
    prev_ay = 0

    # 2. Sparse NDR table
    ndr_net_deltas: list[int] = []
    ndr_ids = bytearray()
    prev_ndr_idx = 0

    # 3. Per-net counts + 4/5/6 segment columns + 8 taper exceptions
    h_counts: list[int] = []
    v_counts: list[int] = []
    d_counts: list[int] = []

    h_layers = bytearray()
    h_y_deltas: list[int] = []
    h_x0_deltas: list[int] = []
    h_lens: list[int] = []

    v_layers = bytearray()
    v_x_deltas: list[int] = []
    v_y0_deltas: list[int] = []
    v_lens: list[int] = []

    d_layers = bytearray()
    d_x0_deltas: list[int] = []
    d_y0_deltas: list[int] = []
    d_dx_vals: list[int] = []
    d_dy_vals: list[int] = []

    # 7. Compact 3-tier via exceptions (unified spec_id per via)
    # Tier 1: Endpoint-anchored (0 coordinate bytes)
    ep_net_deltas: list[int] = []
    ep_spec_ids: list[int] = []
    ep_refs: list[int] = []
    prev_ep_net = 0
    # Tier 2: 1D Segment-interior (positive offset along H/V segment)
    int_net_deltas: list[int] = []
    int_spec_ids: list[int] = []
    int_seg_idxs: list[int] = []
    int_offsets: list[int] = []
    prev_int_net = 0
    # Tier 3: 2D Delta-encoded coordinate fallback
    coord_net_deltas: list[int] = []
    coord_spec_ids: list[int] = []
    coord_dx: list[int] = []
    coord_dy: list[int] = []
    prev_coord_net = 0

    # 8. Rare per-segment taper overrides: (kind, seg_idx, local_taper_idx)
    taper_records: list[tuple[int, int, int]] = []

    min_x_q = 1 << 62
    min_y_q = 1 << 62
    max_x_q = -(1 << 62)
    max_y_q = -(1 << 62)
    layer_mask = via_layer_mask
    cg = chunk_gcd

    for idx, net in enumerate(nets):
        nb = net.name.encode("utf-8")
        lim = min(len(prev_name_b), len(nb))
        p = 0
        while p < lim and prev_name_b[p] == nb[p]:
            p += 1
        prefix_lens.append(p)
        suf = nb[p:]
        suffix_lens.append(len(suf))
        suffix_blob.extend(suf)
        prev_name_b = nb

        if net.ndr_id > 0 and net.ndr_id in ndr_name_by_id:
            lndr = local_ndr_id_by_name[ndr_name_by_id[net.ndr_id]]
            ndr_net_deltas.append(idx - prev_ndr_idx)
            ndr_ids.append(lndr)
            prev_ndr_idx = idx

        h_counts.append(len(net.h_segs))
        v_counts.append(len(net.v_segs))
        d_counts.append(len(net.diag_segs))

        # Compute per-net anchor (min_x, min_y) and exact bbox (w, h) in chunk_gcd units
        ep_excs, int_excs, coord_excs = classified_vias_per_net[idx]
        n_min_x = 1 << 62
        n_min_y = 1 << 62
        n_max_x = -(1 << 62)
        n_max_y = -(1 << 62)
        for _, y_q, x0_q, length_q, _ in net.h_segs:
            if x0_q < n_min_x:
                n_min_x = x0_q
            x1_q = x0_q + length_q
            if x1_q > n_max_x:
                n_max_x = x1_q
            if y_q < n_min_y:
                n_min_y = y_q
            if y_q > n_max_y:
                n_max_y = y_q
        for _, x_q, y0_q, length_q, _ in net.v_segs:
            if x_q < n_min_x:
                n_min_x = x_q
            if x_q > n_max_x:
                n_max_x = x_q
            if y0_q < n_min_y:
                n_min_y = y0_q
            y1_q = y0_q + length_q
            if y1_q > n_max_y:
                n_max_y = y1_q
        for _, x0_q, y0_q, x1_q, y1_q, _ in net.diag_segs:
            lx, hx = (x0_q, x1_q) if x0_q <= x1_q else (x1_q, x0_q)
            ly, hy = (y0_q, y1_q) if y0_q <= y1_q else (y1_q, y0_q)
            if lx < n_min_x:
                n_min_x = lx
            if hx > n_max_x:
                n_max_x = hx
            if ly < n_min_y:
                n_min_y = ly
            if hy > n_max_y:
                n_max_y = hy
        for vx, vy, _, _, _ in coord_excs:
            if vx < n_min_x:
                n_min_x = vx
            if vx > n_max_x:
                n_max_x = vx
            if vy < n_min_y:
                n_min_y = vy
            if vy > n_max_y:
                n_max_y = vy

        if n_min_x == (1 << 62):
            ax_g, ay_g = prev_ax, prev_ay
            bw_g = 0
            bh_g = 0
        else:
            ax_g, ay_g = n_min_x // cg, n_min_y // cg
            bw_g = max(0, (n_max_x // cg) - ax_g)
            bh_g = max(0, (n_max_y // cg) - ay_g)
        net_anchor_x_deltas.append(ax_g - prev_ax)
        net_anchor_y_deltas.append(ay_g - prev_ay)
        net_bbox_w.append(bw_g)
        net_bbox_h.append(bh_g)
        prev_ax, prev_ay = ax_g, ay_g

        prev_hx, prev_hy = ax_g, ay_g
        for lidx, y_q, x0_q, length_q, taper_idx in net.h_segs:
            seg_i = len(h_layers)
            yg, x0g, lg = y_q // cg, x0_q // cg, length_q // cg
            h_layers.append(g_to_local_layer[lidx])
            h_y_deltas.append(yg - prev_hy)
            h_x0_deltas.append(x0g - prev_hx)
            h_lens.append(lg)
            prev_hy = yg
            prev_hx = x0g
            layer_mask |= 1 << lidx
            if x0_q < min_x_q:
                min_x_q = x0_q
            x1_q = x0_q + length_q
            if x1_q > max_x_q:
                max_x_q = x1_q
            if y_q < min_y_q:
                min_y_q = y_q
            if y_q > max_y_q:
                max_y_q = y_q
            if 0 <= taper_idx < len(taper_widths_um):
                taper_records.append((0, seg_i, local_taper_id_by_val[round(float(taper_widths_um[taper_idx]), 5)]))

        prev_vx, prev_vy = ax_g, ay_g
        for lidx, x_q, y0_q, length_q, taper_idx in net.v_segs:
            seg_i = len(v_layers)
            xg, y0g, lg = x_q // cg, y0_q // cg, length_q // cg
            v_layers.append(g_to_local_layer[lidx])
            v_x_deltas.append(xg - prev_vx)
            v_y0_deltas.append(y0g - prev_vy)
            v_lens.append(lg)
            prev_vx = xg
            prev_vy = y0g
            layer_mask |= 1 << lidx
            if x_q < min_x_q:
                min_x_q = x_q
            if x_q > max_x_q:
                max_x_q = x_q
            if y0_q < min_y_q:
                min_y_q = y0_q
            y1_q = y0_q + length_q
            if y1_q > max_y_q:
                max_y_q = y1_q
            if 0 <= taper_idx < len(taper_widths_um):
                taper_records.append((1, seg_i, local_taper_id_by_val[round(float(taper_widths_um[taper_idx]), 5)]))

        prev_dx, prev_dy = ax_g, ay_g
        for lidx, x0_q, y0_q, x1_q, y1_q, taper_idx in net.diag_segs:
            seg_i = len(d_layers)
            x0g, y0g, x1g, y1g = x0_q // cg, y0_q // cg, x1_q // cg, y1_q // cg
            d_layers.append(g_to_local_layer[lidx])
            d_x0_deltas.append(x0g - prev_dx)
            d_y0_deltas.append(y0g - prev_dy)
            d_dx_vals.append(x1g - x0g)
            d_dy_vals.append(y1g - y0g)
            prev_dx = x0g
            prev_dy = y0g
            layer_mask |= 1 << lidx
            min_x_q = min(min_x_q, x0_q, x1_q)
            max_x_q = max(max_x_q, x0_q, x1_q)
            min_y_q = min(min_y_q, y0_q, y1_q)
            max_y_q = max(max_y_q, y0_q, y1_q)
            if 0 <= taper_idx < len(taper_widths_um):
                taper_records.append((2, seg_i, local_taper_id_by_val[round(float(taper_widths_um[taper_idx]), 5)]))

        if ep_excs:
            ep_items: list[tuple[int, int]] = [
                (ep_ref, global_via_to_spec_id[(fl, tl, vm_idx)])
                for ep_ref, fl, tl, _, _, vm_idx in ep_excs
            ]
            ep_items.sort()
            prev_ep_ref = 0
            for ep_ref, sp_id in ep_items:
                ep_net_deltas.append(idx - prev_ep_net)
                prev_ep_net = idx
                ep_spec_ids.append(sp_id)
                ep_refs.append(ep_ref - prev_ep_ref)
                prev_ep_ref = ep_ref

        if int_excs:
            int_items: list[tuple[int, int, int]] = [
                (seg_idx, off_q // cg, global_via_to_spec_id[(fl, tl, vm_idx)])
                for seg_idx, off_q, fl, tl, _, _, vm_idx in int_excs
            ]
            int_items.sort()
            prev_int_seg = 0
            for seg_idx, off_g, sp_id in int_items:
                int_net_deltas.append(idx - prev_int_net)
                prev_int_net = idx
                int_spec_ids.append(sp_id)
                int_seg_idxs.append(seg_idx - prev_int_seg)
                prev_int_seg = seg_idx
                int_offsets.append(off_g)

        if coord_excs:
            coord_items: list[tuple[int, int, int]] = []
            for vx, vy, fl, tl, vm_idx in coord_excs:
                coord_items.append((vx // cg, vy // cg, global_via_to_spec_id[(fl, tl, vm_idx)]))
                if vx < min_x_q:
                    min_x_q = vx
                if vx > max_x_q:
                    max_x_q = vx
                if vy < min_y_q:
                    min_y_q = vy
                if vy > max_y_q:
                    max_y_q = vy
            coord_items.sort()
            prev_cx, prev_cy = ax_g, ay_g
            for vxg, vyg, sp_id in coord_items:
                coord_net_deltas.append(idx - prev_coord_net)
                prev_coord_net = idx
                coord_spec_ids.append(sp_id)
                coord_dx.append(vxg - prev_cx)
                coord_dy.append(vyg - prev_cy)
                prev_cx, prev_cy = vxg, vyg

    h_cnt = len(h_layers)
    v_cnt = len(v_layers)
    d_cnt = len(d_layers)
    ep_via_cnt = len(ep_spec_ids)
    int_via_cnt = len(int_spec_ids)
    coord_via_cnt = len(coord_spec_ids)
    via_exc_cnt = ep_via_cnt + int_via_cnt + coord_via_cnt
    ndr_exc_cnt = len(ndr_ids)
    taper_exc_cnt = len(taper_records)

    buf = bytearray()
    buf.extend(
        NET_ROUTE_CHUNK_BODY_HEADER.pack(
            NET_ROUTE_CHUNK_BODY_MAGIC,
            NET_ROUTE_CHUNK_BODY_VERSION,
            net_count,
            h_cnt,
            v_cnt,
            d_cnt,
            via_exc_cnt,
            ndr_exc_cnt,
            taper_exc_cnt,
        )
    )
    # Stream 0: chunk-local coord_gcd + self-contained symbol tables (zero cross-ECO drift)
    buf.extend(_encode_uvarints([chunk_gcd]))
    buf.extend(_encode_str_table(local_layer_names))
    buf.extend(_encode_str_table(local_ndr_names))
    buf.extend(_encode_str_table(local_via_names))
    buf.extend(_encode_uvarints([len(local_taper_vals)]))
    if local_taper_vals:
        buf.extend(struct.pack(f"<{len(local_taper_vals)}f", *local_taper_vals))
    if via_exc_cnt:
        buf.extend(_encode_uvarints([len(local_via_specs)]))
        if local_via_specs:
            buf.extend(bytes(sp[0] for sp in local_via_specs))
            buf.extend(bytes(sp[1] for sp in local_via_specs))
            buf.extend(_encode_uvarints([sp[2] for sp in local_via_specs]))

    # Stream 1: front-coded net names + shared per-net anchors + per-net bbox extents (NETC v4)
    buf.extend(_encode_uvarints(prefix_lens))
    buf.extend(_encode_uvarints(suffix_lens))
    buf.extend(suffix_blob)
    buf.extend(_encode_svarints(net_anchor_x_deltas))
    buf.extend(_encode_svarints(net_anchor_y_deltas))
    buf.extend(_encode_uvarints(net_bbox_w))
    buf.extend(_encode_uvarints(net_bbox_h))

    # Stream 2: sparse NDR exceptions
    if ndr_exc_cnt:
        buf.extend(_encode_uvarints(ndr_net_deltas))
        buf.extend(ndr_ids)

    # Stream 3: per-net segment counts
    buf.extend(_encode_uvarints(h_counts))
    buf.extend(_encode_uvarints(v_counts))
    if d_cnt:
        buf.extend(_encode_uvarints(d_counts))

    # Stream 4: H-segments
    if h_cnt:
        buf.extend(h_layers)
        buf.extend(_encode_svarints(h_y_deltas))
        buf.extend(_encode_svarints(h_x0_deltas))
        buf.extend(_encode_uvarints(h_lens))

    # Stream 5: V-segments
    if v_cnt:
        buf.extend(v_layers)
        buf.extend(_encode_svarints(v_x_deltas))
        buf.extend(_encode_svarints(v_y0_deltas))
        buf.extend(_encode_uvarints(v_lens))

    # Stream 6: Diagonal segments
    if d_cnt:
        buf.extend(d_layers)
        buf.extend(_encode_svarints(d_x0_deltas))
        buf.extend(_encode_svarints(d_y0_deltas))
        buf.extend(_encode_svarints(d_dx_vals))
        buf.extend(_encode_svarints(d_dy_vals))

    # Stream 7: Compact 3-tier via exceptions (NETC v2)
    if via_exc_cnt:
        buf.extend(_encode_uvarints([ep_via_cnt, int_via_cnt, coord_via_cnt]))
        if ep_via_cnt:
            buf.extend(_encode_uvarints(ep_net_deltas))
            buf.extend(_encode_uvarints(ep_spec_ids))
            buf.extend(_encode_uvarints(ep_refs))
        if int_via_cnt:
            buf.extend(_encode_uvarints(int_net_deltas))
            buf.extend(_encode_uvarints(int_spec_ids))
            buf.extend(_encode_uvarints(int_seg_idxs))
            buf.extend(_encode_uvarints(int_offsets))
        if coord_via_cnt:
            buf.extend(_encode_uvarints(coord_net_deltas))
            buf.extend(_encode_uvarints(coord_spec_ids))
            buf.extend(_encode_svarints(coord_dx))
            buf.extend(_encode_svarints(coord_dy))

    # Stream 8: Taper exceptions (sorted by (kind, seg_idx))
    if taper_exc_cnt:
        taper_records.sort()
        t_kinds = bytearray(k for k, _, _ in taper_records)
        t_idx_deltas: list[int] = []
        t_w_idxs: list[int] = []
        prev_k = -1
        prev_si = 0
        for k, si, wi in taper_records:
            if k != prev_k:
                prev_k = k
                prev_si = 0
            t_idx_deltas.append(si - prev_si)
            prev_si = si
            t_w_idxs.append(wi)
        buf.extend(t_kinds)
        buf.extend(_encode_uvarints(t_idx_deltas))
        buf.extend(_encode_uvarints(t_w_idxs))

    if min_x_q > max_x_q:
        bbox_um = (0.0, 0.0, 0.0, 0.0)
    else:
        bbox_um = (
            round(min_x_q * scale_to_um, 4),
            round(min_y_q * scale_to_um, 4),
            round(max_x_q * scale_to_um, 4),
            round(max_y_q * scale_to_um, 4),
        )
    return bytes(buf), h_cnt + v_cnt + d_cnt, via_exc_cnt, total_vias, bbox_um, layer_mask


def decode_net_route_index_artifact(raw_bytes: bytes) -> NetRoutePackIndex:
    """Validate and decode a `DAFPNET1` index artifact into `NetRoutePackIndex`."""
    _, atype, codec_code, body = unpack_net_route_frame(raw_bytes)
    if atype != NET_ROUTE_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected DAFPNET1 index artifact.", code="invalid_net_route_pack", status_code=422)
    raw_json = _decompress_payload(body, codec_code, max_bytes=MAX_NET_ROUTE_INDEX_RAW_BYTES)
    try:
        obj = json.loads(raw_json.decode("utf-8"))
        return NetRoutePackIndex.model_validate(obj)
    except Exception as exc:
        raise DomainError(f"Invalid DAFPNET1 index payload: {exc}", code="invalid_net_route_pack", status_code=422) from exc


def _resolve_segment_width_um(
    index: NetRoutePackIndex,
    *,
    layer_name: str,
    global_layer_idx: int,
    ndr_name: str | None,
    taper_width_um: float | None,
    ndr_by_name: dict[str, NetRouteNdrRule],
) -> float:
    if taper_width_um is not None:
        return taper_width_um
    if ndr_name:
        rule = ndr_by_name.get(ndr_name)
        if rule is not None:
            w = rule.layer_widths_um.get(layer_name)
            if w is not None:
                return w
            if rule.default_width_um is not None:
                return rule.default_width_um
    if 0 <= global_layer_idx < len(index.layer_default_widths_um):
        return index.layer_default_widths_um[global_layer_idx]
    return 0.05


def decompress_net_route_chunk_raw(framed_bytes: bytes) -> bytes:
    """Validate and decompress a framed `DAFPNET1` chunk artifact into raw `NETC` bytes."""
    _, atype, codec_code, body = unpack_net_route_frame(framed_bytes)
    if atype != NET_ROUTE_ARTIFACT_TYPE_CHUNK:
        raise DomainError("Expected DAFPNET1 chunk artifact.", code="invalid_net_route_pack", status_code=422)
    return _decompress_payload(body, codec_code, max_bytes=MAX_NET_ROUTE_CHUNK_RAW_BYTES)


def decode_net_route_chunk(
    framed_bytes: bytes,
    index: NetRoutePackIndex,
    *,
    raw_body: bytes | None = None,
    target_nets: set[str] | None = None,
    net_prefix: str | None = None,
    bbox_um: tuple[float, float, float, float] | None = None,
    layer_indices: set[int] | None = None,
    include_vias: bool = True,
    max_nets: int | None = None,
) -> list[DecodedNetRoute]:
    """Decode a self-contained `DAFPNET1` chunk artifact with optional net/prefix/bbox/layer filtering."""
    raw = raw_body if raw_body is not None else decompress_net_route_chunk_raw(framed_bytes)
    mv = raw if isinstance(raw, (bytes, bytearray)) else bytes(raw)
    if len(mv) < NET_ROUTE_CHUNK_BODY_HEADER.size:
        raise DomainError("Truncated DAFPNET1 chunk body.", code="invalid_net_route_pack", status_code=422)

    magic, ver, net_count, h_cnt, v_cnt, d_cnt, via_exc_cnt, ndr_exc_cnt, taper_exc_cnt = (
        NET_ROUTE_CHUNK_BODY_HEADER.unpack_from(mv, 0)
    )
    if magic != NET_ROUTE_CHUNK_BODY_MAGIC or ver not in (1, 2, 3, 4):
        raise DomainError("Corrupt DAFPNET1 chunk body header.", code="invalid_net_route_pack", status_code=422)
    pos = NET_ROUTE_CHUNK_BODY_HEADER.size

    # Stream 0: chunk-local coord_gcd + self-contained symbol tables
    chunk_gcd_l, pos = _decode_uvarints(mv, pos, 1)
    chunk_coord_gcd = max(1, chunk_gcd_l[0])
    local_layer_names, pos = _decode_str_table(mv, pos)
    local_ndr_names, pos = _decode_str_table(mv, pos)
    local_via_names, pos = _decode_str_table(mv, pos)
    taper_tbl_cnt_l, pos = _decode_uvarints(mv, pos, 1)
    taper_tbl_cnt = taper_tbl_cnt_l[0]
    local_taper_vals: list[float] = []
    if taper_tbl_cnt:
        t_bytes = taper_tbl_cnt * 4
        if pos + t_bytes > len(mv):
            raise DomainError("Truncated taper width table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        local_taper_vals = [round(float(x), 5) for x in struct.unpack_from(f"<{taper_tbl_cnt}f", mv, pos)]
        pos += t_bytes
    spec_fl = b""
    spec_tl = b""
    spec_vm_ids: list[int] = []
    if ver >= 2 and via_exc_cnt:
        spec_cnt_l, pos = _decode_uvarints(mv, pos, 1)
        spec_cnt = spec_cnt_l[0]
        if spec_cnt:
            if pos + spec_cnt * 2 > len(mv):
                raise DomainError("Truncated via spec table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            spec_fl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            spec_tl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            spec_vm_ids, pos = _decode_uvarints(mv, pos, spec_cnt)

    # Map local layer indices -> global index.metal_layers indices
    global_layer_id_by_name = {nm: i for i, nm in enumerate(index.metal_layers)}
    local_to_global_layer = [global_layer_id_by_name.get(nm, idx) for idx, nm in enumerate(local_layer_names)]

    # Stream 1: net names + shared per-net anchors
    prefix_lens, pos = _decode_uvarints(mv, pos, net_count)
    suffix_lens, pos = _decode_uvarints(mv, pos, net_count)
    names: list[str] = [""] * net_count
    prev_b = b""
    for i in range(net_count):
        plen = prefix_lens[i]
        slen = suffix_lens[i]
        if plen > len(prev_b) or pos + slen > len(mv):
            raise DomainError("Corrupt front-coded net names in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        cur_b = prev_b[:plen] + bytes(mv[pos : pos + slen])
        pos += slen
        prev_b = cur_b
        names[i] = cur_b.decode("utf-8", "replace")
    anchor_xd, pos = _decode_svarints(mv, pos, net_count)
    anchor_yd, pos = _decode_svarints(mv, pos, net_count)
    net_bw: list[int] | None = None
    net_bh: list[int] | None = None
    if ver >= 4:
        net_bw, pos = _decode_uvarints(mv, pos, net_count)
        net_bh, pos = _decode_uvarints(mv, pos, net_count)

    # Stream 2: sparse NDR map (1-based index into local_ndr_names)
    ndr_by_net: dict[int, int] = {}
    if ndr_exc_cnt:
        ndr_deltas, pos = _decode_uvarints(mv, pos, ndr_exc_cnt)
        if pos + ndr_exc_cnt > len(mv):
            raise DomainError("Truncated NDR table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        ndr_vals = mv[pos : pos + ndr_exc_cnt]
        pos += ndr_exc_cnt
        cur_ni = 0
        for i in range(ndr_exc_cnt):
            cur_ni += ndr_deltas[i]
            ndr_by_net[cur_ni] = int(ndr_vals[i])

    # Stream 3: per-net segment counts
    h_counts, pos = _decode_uvarints(mv, pos, net_count)
    v_counts, pos = _decode_uvarints(mv, pos, net_count)
    d_counts = [0] * net_count
    if d_cnt:
        d_counts, pos = _decode_uvarints(mv, pos, net_count)

    # Stream 4: H-segments
    h_layers = bytes(mv[pos : pos + h_cnt]) if h_cnt else b""
    pos += h_cnt
    h_yd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_xd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_ln, pos = _decode_uvarints(mv, pos, h_cnt) if h_cnt else ([], pos)

    # Stream 5: V-segments
    v_layers = bytes(mv[pos : pos + v_cnt]) if v_cnt else b""
    pos += v_cnt
    v_xd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_yd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_ln, pos = _decode_uvarints(mv, pos, v_cnt) if v_cnt else ([], pos)

    # Stream 6: Diagonal segments
    d_layers = bytes(mv[pos : pos + d_cnt]) if d_cnt else b""
    pos += d_cnt
    d_x0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_y0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dxv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dyv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)

    # Stream 7: Via exceptions grouped by local net index (v1 legacy or v2 compact 3-tier)
    vias_by_net: dict[int, list[tuple[int, int, int, int, int]]] = {}
    ep_vias_by_net: dict[int, list[tuple[int, int]]] = {}
    int_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    coord_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    if via_exc_cnt:
        if ver == 1:
            vn_d, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            vm_ids, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            v_fl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_tl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_xr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            v_yr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            cur_vn = 0
            for i in range(via_exc_cnt):
                cur_vn += vn_d[i]
                vias_by_net.setdefault(cur_vn, []).append((v_fl[i], v_tl[i], v_xr_e[i], v_yr_e[i], vm_ids[i]))
        else:
            tier_cnts, pos = _decode_uvarints(mv, pos, 3)
            ep_cnt, int_cnt, coord_cnt = tier_cnts
            if ep_cnt + int_cnt + coord_cnt != via_exc_cnt:
                raise DomainError("Corrupt v2 via exception tier counts in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            if ep_cnt:
                en_d, pos = _decode_uvarints(mv, pos, ep_cnt)
                es_ids, pos = _decode_uvarints(mv, pos, ep_cnt)
                e_refs, pos = _decode_uvarints(mv, pos, ep_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_ep = 0
                for i in range(ep_cnt):
                    cur_vn += en_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_ep = 0
                            prev_vn = cur_vn
                        cur_ep += e_refs[i]
                        ref_val = cur_ep
                    else:
                        ref_val = e_refs[i]
                    ep_vias_by_net.setdefault(cur_vn, []).append((es_ids[i], ref_val))
            if int_cnt:
                in_d, pos = _decode_uvarints(mv, pos, int_cnt)
                is_ids, pos = _decode_uvarints(mv, pos, int_cnt)
                i_segs, pos = _decode_uvarints(mv, pos, int_cnt)
                i_offs, pos = _decode_uvarints(mv, pos, int_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_si = 0
                for i in range(int_cnt):
                    cur_vn += in_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_si = 0
                            prev_vn = cur_vn
                        cur_si += i_segs[i]
                        si_val = cur_si
                    else:
                        si_val = i_segs[i]
                    int_vias_by_net.setdefault(cur_vn, []).append((is_ids[i], si_val, i_offs[i]))
            if coord_cnt:
                cn_d, pos = _decode_uvarints(mv, pos, coord_cnt)
                cs_ids, pos = _decode_uvarints(mv, pos, coord_cnt)
                c_dx, pos = _decode_svarints(mv, pos, coord_cnt)
                c_dy, pos = _decode_svarints(mv, pos, coord_cnt)
                cur_vn = 0
                for i in range(coord_cnt):
                    cur_vn += cn_d[i]
                    coord_vias_by_net.setdefault(cur_vn, []).append((cs_ids[i], c_dx[i], c_dy[i]))

    # Stream 8: Taper overrides
    taper_map: dict[tuple[int, int], int] = {}
    if taper_exc_cnt:
        t_kinds = bytes(mv[pos : pos + taper_exc_cnt])
        pos += taper_exc_cnt
        t_idx_d, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        t_w_ids, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        prev_k = -1
        prev_si = 0
        for i in range(taper_exc_cnt):
            k = t_kinds[i]
            if k != prev_k:
                prev_k = k
                prev_si = 0
            prev_si += t_idx_d[i]
            taper_map[(k, prev_si)] = t_w_ids[i]

    # Prepare lookup metadata
    scale = (index.coord_gcd_dbu * chunk_coord_gcd) / index.dbu_per_micron
    ndr_by_name = {r.name: r for r in index.ndr_rules}
    default_via_map: dict[DefaultViaMapKey, int] = {}
    default_adj_pairs_set: set[tuple[int, int]] = set()
    has_oriented_defaults = False
    has_width_defaults = False
    for pair_key, vm_idx in index.default_via_by_layer_pair.items():
        parsed_key = _parse_default_via_key(pair_key)
        if parsed_key is None:
            continue
        default_via_map[parsed_key] = vm_idx
        if isinstance(parsed_key[0], tuple):
            fl_i, tl_i = parsed_key[0]
            if len(parsed_key) == 3:
                has_width_defaults = True
                if parsed_key[1]:
                    has_oriented_defaults = True
            else:
                has_oriented_defaults = True
        else:
            fl_i, tl_i = parsed_key
        if tl_i == fl_i + 1:
            default_adj_pairs_set.add((fl_i, tl_i))
    default_adj_pairs = sorted(default_adj_pairs_set)
    metal_layers = index.metal_layers
    via_masters = index.via_masters
    def_widths_dec: list[float] = []
    ndr_rank_by_name_dec: dict[str, tuple[int, ...]] = {}
    dec_taper_rank_cache: dict[tuple[int, int], int] = {}
    if has_width_defaults and include_vias:
        def_widths_dec, _, ndr_rank_by_name_dec = _build_width_lookup_tables(
            metal_layers=metal_layers,
            layer_default_widths_um=index.layer_default_widths_um,
            ndr_rules=index.ndr_rules,
        )
    n_def_w_dec = len(def_widths_dec)
    n_local_taper = len(local_taper_vals)

    def _dec_taper_rank(gidx: int, tw_idx: int) -> int:
        ck = (gidx, tw_idx)
        r = dec_taper_rank_cache.get(ck)
        if r is None:
            dw = def_widths_dec[gidx] if gidx < n_def_w_dec else 0.05
            r = _width_ratio_to_class_rank(local_taper_vals[tw_idx], dw)
            dec_taper_rank_cache[ck] = r
        return r

    bx0 = by0 = bx1 = by1 = 0.0
    q_bx0 = q_by0 = q_bx1 = q_by1 = 0
    if bbox_um is not None:
        bx0, by0, bx1, by1 = bbox_um
        q_bx0 = math.floor(bx0 / scale)
        q_by0 = math.floor(by0 / scale)
        q_bx1 = math.ceil(bx1 / scale)
        q_by1 = math.ceil(by1 / scale)

    out: list[DecodedNetRoute] = []
    h_off = 0
    v_off = 0
    d_off = 0
    cur_ax = cur_ay = 0

    for ni in range(net_count):
        cur_ax += anchor_xd[ni]
        cur_ay += anchor_yd[ni]
        hc = h_counts[ni]
        vc = v_counts[ni]
        dc = d_counts[ni]
        name = names[ni]
        name_ok = True
        if target_nets is not None and name not in target_nets:
            name_ok = False
        elif net_prefix is not None and not name.startswith(net_prefix):
            name_ok = False

        if not name_ok or (
            bbox_um is not None
            and (
                cur_ax > q_bx1
                or cur_ay > q_by1
                or (net_bw is not None and net_bh is not None and (cur_ax + net_bw[ni] < q_bx0 or cur_ay + net_bh[ni] < q_by0))
            )
        ):
            # O(1) skip: each net starts from its own anchor (cur_ax, cur_ay)
            h_off += hc
            v_off += vc
            d_off += dc
            continue

        cur_hx, cur_hy = cur_ax, cur_ay
        cur_vx, cur_vy = cur_ax, cur_ay
        cur_dx, cur_dy = cur_ax, cur_ay

        lndr_id = ndr_by_net.get(ni, 0)
        ndr_name = local_ndr_names[lndr_id - 1] if 1 <= lndr_id <= len(local_ndr_names) else None
        segs: list[DecodedNetSegment] = []
        endpoints_by_glayer: dict[int, set[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        h_by_ly: dict[tuple[int, int], list[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        v_by_lx: dict[tuple[int, int], list[tuple[int, int]]] | None = {} if (include_vias and default_adj_pairs) else None
        track_taper_w = bool(has_width_defaults and endpoints_by_glayer is not None and taper_map)
        h_tw_by_ly: dict[tuple[int, int], list[tuple[int, int, int]]] | None = {} if track_taper_w else None
        v_tw_by_lx: dict[tuple[int, int], list[tuple[int, int, int]]] | None = {} if track_taper_w else None
        d_tw_by_lpt: dict[tuple[int, int, int], int] | None = {} if track_taper_w else None
        net_has_taper_dec = False
        net_ep_vias = ep_vias_by_net.get(ni) if include_vias else None
        net_int_vias = int_vias_by_net.get(ni) if include_vias else None
        need_seg_refs = bool(net_ep_vias or net_int_vias)
        seg_x0: list[int] | None = [] if need_seg_refs else None
        seg_y0: list[int] | None = [] if need_seg_refs else None
        seg_x1: list[int] | None = [] if need_seg_refs else None
        seg_y1: list[int] | None = [] if need_seg_refs else None

        for j in range(h_off, h_off + hc):
            cur_hy += h_yd[j]
            cur_hx += h_xd[j]
            ll = h_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x0_q = cur_hx
            x1_q = cur_hx + h_ln[j]
            y_q = cur_hy
            if need_seg_refs:
                seg_x0.append(x0_q)  # type: ignore[union-attr]
                seg_y0.append(y_q)  # type: ignore[union-attr]
                seg_x1.append(x1_q)  # type: ignore[union-attr]
                seg_y1.append(y_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((0, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None and h_by_ly is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x0_q, y_q))
                pts.add((x1_q, y_q))
                h_by_ly.setdefault((gidx, y_q), []).append((x0_q, x1_q))
                if h_tw_by_ly is not None:
                    h_tw_by_ly.setdefault((gidx, y_q), []).append((x0_q, x1_q, tw_idx))
                    if 0 <= tw_idx < n_local_taper:
                        net_has_taper_dec = True
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x0_u = round(x0_q * scale, 4)
            x1_u = round(x1_q * scale, 4)
            y_u = round(y_q * scale, 4)
            if bbox_um is not None and (x1_u < bx0 or x0_u > bx1 or y_u < by0 or y_u > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x0_u, y_u, x1_u, y_u, w_u, "H"))

        for j in range(v_off, v_off + vc):
            cur_vx += v_xd[j]
            cur_vy += v_yd[j]
            ll = v_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x_q = cur_vx
            y0_q = cur_vy
            y1_q = cur_vy + v_ln[j]
            if need_seg_refs:
                seg_x0.append(x_q)  # type: ignore[union-attr]
                seg_y0.append(y0_q)  # type: ignore[union-attr]
                seg_x1.append(x_q)  # type: ignore[union-attr]
                seg_y1.append(y1_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((1, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None and v_by_lx is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x_q, y0_q))
                pts.add((x_q, y1_q))
                v_by_lx.setdefault((gidx, x_q), []).append((y0_q, y1_q))
                if v_tw_by_lx is not None:
                    v_tw_by_lx.setdefault((gidx, x_q), []).append((y0_q, y1_q, tw_idx))
                    if 0 <= tw_idx < n_local_taper:
                        net_has_taper_dec = True
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x_u = round(x_q * scale, 4)
            y0_u = round(y0_q * scale, 4)
            y1_u = round(y1_q * scale, 4)
            if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y1_u < by0 or y0_u > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x_u, y0_u, x_u, y1_u, w_u, "V"))

        for j in range(d_off, d_off + dc):
            cur_dx += d_x0d[j]
            cur_dy += d_y0d[j]
            ll = d_layers[j]
            lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
            gidx = local_to_global_layer[ll] if ll < len(local_to_global_layer) else ll
            x0_q = cur_dx
            y0_q = cur_dy
            x1_q = x0_q + d_dxv[j]
            y1_q = y0_q + d_dyv[j]
            if need_seg_refs:
                seg_x0.append(x0_q)  # type: ignore[union-attr]
                seg_y0.append(y0_q)  # type: ignore[union-attr]
                seg_x1.append(x1_q)  # type: ignore[union-attr]
                seg_y1.append(y1_q)  # type: ignore[union-attr]
            tw_idx = taper_map.get((2, j), -1) if taper_map else -1
            if endpoints_by_glayer is not None:
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x0_q, y0_q))
                pts.add((x1_q, y1_q))
                if d_tw_by_lpt is not None and 0 <= tw_idx < n_local_taper:
                    net_has_taper_dec = True
                    r = _dec_taper_rank(gidx, tw_idx)
                    k0 = (gidx, x0_q, y0_q)
                    k1 = (gidx, x1_q, y1_q)
                    if r > d_tw_by_lpt.get(k0, -1):
                        d_tw_by_lpt[k0] = r
                    if r > d_tw_by_lpt.get(k1, -1):
                        d_tw_by_lpt[k1] = r
            if layer_indices is not None and gidx not in layer_indices:
                continue
            x0_u = round(x0_q * scale, 4)
            y0_u = round(y0_q * scale, 4)
            x1_u = round(x1_q * scale, 4)
            y1_u = round(y1_q * scale, 4)
            if bbox_um is not None and (max(x0_u, x1_u) < bx0 or min(x0_u, x1_u) > bx1 or max(y0_u, y1_u) < by0 or min(y0_u, y1_u) > by1):
                continue
            tw_val = local_taper_vals[tw_idx] if 0 <= tw_idx < n_local_taper else None
            w_u = _resolve_segment_width_um(
                index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=tw_val, ndr_by_name=ndr_by_name
            )
            segs.append(DecodedNetSegment(lname, gidx, x0_u, y0_u, x1_u, y1_u, w_u, "D"))

        h_off += hc
        v_off += vc
        d_off += dc

        decoded_vias: list[DecodedNetVia] = []
        if include_vias:
            explicit_coords: set[tuple[int, int, int, int]] = set()

            def _emit_explicit_via(lfl: int, ltl: int, vx: int, vy: int, lvm_idx: int) -> None:
                fl = local_to_global_layer[lfl] if lfl < len(local_to_global_layer) else lfl
                tl = local_to_global_layer[ltl] if ltl < len(local_to_global_layer) else ltl
                if fl > tl:
                    fl, tl = tl, fl
                    fl_name = local_layer_names[ltl] if ltl < len(local_layer_names) else f"M{fl + 1}"
                    tl_name = local_layer_names[lfl] if lfl < len(local_layer_names) else f"M{tl + 1}"
                else:
                    fl_name = local_layer_names[lfl] if lfl < len(local_layer_names) else f"M{fl + 1}"
                    tl_name = local_layer_names[ltl] if ltl < len(local_layer_names) else f"M{tl + 1}"
                explicit_coords.add((fl, tl, vx, vy))
                if layer_indices is not None and fl not in layer_indices and tl not in layer_indices:
                    return
                x_u = round(vx * scale, 4)
                y_u = round(vy * scale, 4)
                if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y_u < by0 or y_u > by1):
                    return
                vm_name = local_via_names[lvm_idx] if lvm_idx < len(local_via_names) else f"VIA_{fl}_{tl}"
                decoded_vias.append(DecodedNetVia(vm_name, fl_name, tl_name, fl, tl, x_u, y_u, implicit=False))

            if ver == 1:
                for lfl, ltl, vxr, vyr, lvm_idx in vias_by_net.get(ni, ()):
                    _emit_explicit_via(lfl, ltl, cur_ax + vxr, cur_ay + vyr, lvm_idx)
            else:
                spec_len = len(spec_vm_ids)
                if net_ep_vias and seg_x0 is not None and seg_y0 is not None and seg_x1 is not None and seg_y1 is not None:
                    n_seg_refs = len(seg_x0)
                    for sp_id, ep_ref in net_ep_vias:
                        seg_idx = ep_ref >> 1
                        if sp_id < spec_len and seg_idx < n_seg_refs:
                            end_bit = ep_ref & 1
                            vx = seg_x1[seg_idx] if end_bit else seg_x0[seg_idx]
                            vy = seg_y1[seg_idx] if end_bit else seg_y0[seg_idx]
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id])
                if net_int_vias and seg_x0 is not None and seg_y0 is not None:
                    n_seg_refs = len(seg_x0)
                    for sp_id, seg_idx, off_g in net_int_vias:
                        if sp_id < spec_len and seg_idx < n_seg_refs:
                            if seg_idx < hc:
                                vx = seg_x0[seg_idx] + off_g
                                vy = seg_y0[seg_idx]
                            else:
                                vx = seg_x0[seg_idx]
                                vy = seg_y0[seg_idx] + off_g
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], vx, vy, spec_vm_ids[sp_id])
                net_coord_vias = coord_vias_by_net.get(ni)
                if net_coord_vias:
                    cur_cx, cur_cy = cur_ax, cur_ay
                    for sp_id, dx_g, dy_g in net_coord_vias:
                        cur_cx += dx_g
                        cur_cy += dy_g
                        if sp_id < spec_len:
                            _emit_explicit_via(spec_fl[sp_id], spec_tl[sp_id], cur_cx, cur_cy, spec_vm_ids[sp_id])

            # Reconstruct implicit default adjacent-layer corner and T-junction vias
            if endpoints_by_glayer and h_by_ly is not None and v_by_lx is not None and default_adj_pairs:
                ndr_ranks_net = ndr_rank_by_name_dec.get(ndr_name) if (has_width_defaults and ndr_name) else None
                for fl, tl in default_adj_pairs:
                    if layer_indices is not None and fl not in layer_indices and tl not in layer_indices:
                        continue
                    common = _find_implicit_via_points(fl, tl, endpoints_by_glayer, h_by_ly, v_by_lx)
                    if not common:
                        continue
                    fl_name = metal_layers[fl] if fl < len(metal_layers) else f"M{fl + 1}"
                    tl_name = metal_layers[tl] if tl < len(metal_layers) else f"M{tl + 1}"
                    bare_vm_idx = default_via_map.get((fl, tl))
                    const_wclass: str | None = None
                    if has_width_defaults and not net_has_taper_dec:
                        if ndr_ranks_net is None:
                            const_wclass = _STD_WIDTH_PAIR_STR
                        else:
                            r_fl = ndr_ranks_net[fl] if fl < len(ndr_ranks_net) else 0
                            r_tl = ndr_ranks_net[tl] if tl < len(ndr_ranks_net) else 0
                            const_wclass = _WIDTH_PAIR_STR[r_fl][r_tl]
                    for vx, vy in sorted(common):
                        if (fl, tl, vx, vy) in explicit_coords:
                            continue
                        if has_oriented_defaults or has_width_defaults:
                            orient = (
                                _infer_junction_orientation(fl, tl, vx, vy, h_by_ly, v_by_lx)
                                if has_oriented_defaults
                                else None
                            )
                            if has_width_defaults:
                                if const_wclass is not None:
                                    wclass = const_wclass
                                else:
                                    base_fl = ndr_ranks_net[fl] if (ndr_ranks_net is not None and fl < len(ndr_ranks_net)) else 0
                                    base_tl = ndr_ranks_net[tl] if (ndr_ranks_net is not None and tl < len(ndr_ranks_net)) else 0
                                    r_fl = -1
                                    if h_tw_by_ly is not None:
                                        hsa = h_tw_by_ly.get((fl, vy))
                                        if hsa:
                                            for s0, s1, twi in hsa:
                                                if s0 <= vx <= s1:
                                                    rr = _dec_taper_rank(fl, twi) if 0 <= twi < n_local_taper else base_fl
                                                    if rr > r_fl:
                                                        r_fl = rr
                                    if v_tw_by_lx is not None:
                                        vsa = v_tw_by_lx.get((fl, vx))
                                        if vsa:
                                            for s0, s1, twi in vsa:
                                                if s0 <= vy <= s1:
                                                    rr = _dec_taper_rank(fl, twi) if 0 <= twi < n_local_taper else base_fl
                                                    if rr > r_fl:
                                                        r_fl = rr
                                    if d_tw_by_lpt is not None:
                                        dr = d_tw_by_lpt.get((fl, vx, vy), -1)
                                        if dr > r_fl:
                                            r_fl = dr
                                    if r_fl < 0:
                                        r_fl = base_fl

                                    r_tl = -1
                                    if h_tw_by_ly is not None:
                                        hsb = h_tw_by_ly.get((tl, vy))
                                        if hsb:
                                            for s0, s1, twi in hsb:
                                                if s0 <= vx <= s1:
                                                    rr = _dec_taper_rank(tl, twi) if 0 <= twi < n_local_taper else base_tl
                                                    if rr > r_tl:
                                                        r_tl = rr
                                    if v_tw_by_lx is not None:
                                        vsb = v_tw_by_lx.get((tl, vx))
                                        if vsb:
                                            for s0, s1, twi in vsb:
                                                if s0 <= vy <= s1:
                                                    rr = _dec_taper_rank(tl, twi) if 0 <= twi < n_local_taper else base_tl
                                                    if rr > r_tl:
                                                        r_tl = rr
                                    if d_tw_by_lpt is not None:
                                        dr = d_tw_by_lpt.get((tl, vx, vy), -1)
                                        if dr > r_tl:
                                            r_tl = dr
                                    if r_tl < 0:
                                        r_tl = base_tl
                                    wclass = _WIDTH_PAIR_STR[r_fl][r_tl]
                            else:
                                wclass = None
                            def_vm_idx = _lookup_default_via(default_via_map, fl, tl, orient, wclass)
                        else:
                            def_vm_idx = bare_vm_idx
                        if def_vm_idx is None:
                            continue
                        x_u = round(vx * scale, 4)
                        y_u = round(vy * scale, 4)
                        if bbox_um is not None and (x_u < bx0 or x_u > bx1 or y_u < by0 or y_u > by1):
                            continue
                        vm_name = via_masters[def_vm_idx] if def_vm_idx < len(via_masters) else f"VIA_{fl}_{tl}"
                        decoded_vias.append(DecodedNetVia(vm_name, fl_name, tl_name, fl, tl, x_u, y_u, implicit=True))

        if bbox_um is not None and not segs and not decoded_vias:
            continue
        if layer_indices is not None and not segs and not decoded_vias:
            continue
        out.append(DecodedNetRoute(name=name, ndr_name=ndr_name, segments=segs, vias=decoded_vias))
        if max_nets is not None and len(out) >= max_nets:
            break

    return out


def decode_net_route_chunk_into_arrays(
    raw_body: bytes,
    index: NetRoutePackIndex,
    *,
    seg_f32: array,
    via_f32: array,
    target_nets: set[str] | None = None,
    net_prefix: str | None = None,
    bbox_um: tuple[float, float, float, float] | None = None,
    layer_indices: set[int] | None = None,
    include_vias: bool = True,
    max_nets: int = 50_000,
    max_segments: int = 250_000,
    max_net_names: int = 500,
    tag_override: int | None = None,
) -> tuple[list[str], int, int, int, bool]:
    """Zero-dataclass-allocation fast decoder appending directly into float32 WebGL SoA arrays.

    Appends 6 float32s per segment: `[x0, y0, x1, y1, width_um, float(layer_idx | (tag << 8))]`.
    Appends 4 float32s per via: `[x, y, float(from_layer_idx), float(to_layer_idx | (tag << 8))]`.
    Returns `(sample_net_names, matched_net_count, added_seg_count, added_via_count, truncated)`.
    """
    mv = raw_body if isinstance(raw_body, (bytes, bytearray)) else bytes(raw_body)
    if len(mv) < NET_ROUTE_CHUNK_BODY_HEADER.size:
        raise DomainError("Truncated DAFPNET1 chunk body.", code="invalid_net_route_pack", status_code=422)

    magic, ver, net_count, h_cnt, v_cnt, d_cnt, via_exc_cnt, ndr_exc_cnt, taper_exc_cnt = (
        NET_ROUTE_CHUNK_BODY_HEADER.unpack_from(mv, 0)
    )
    if magic != NET_ROUTE_CHUNK_BODY_MAGIC or ver not in (1, 2, 3, 4):
        raise DomainError("Corrupt DAFPNET1 chunk body header.", code="invalid_net_route_pack", status_code=422)
    pos = NET_ROUTE_CHUNK_BODY_HEADER.size

    chunk_gcd_l, pos = _decode_uvarints(mv, pos, 1)
    chunk_coord_gcd = max(1, chunk_gcd_l[0])
    local_layer_names, pos = _decode_str_table(mv, pos)
    local_ndr_names, pos = _decode_str_table(mv, pos)
    local_via_names, pos = _decode_str_table(mv, pos)
    taper_tbl_cnt_l, pos = _decode_uvarints(mv, pos, 1)
    taper_tbl_cnt = taper_tbl_cnt_l[0]
    local_taper_vals: list[float] = []
    if taper_tbl_cnt:
        t_bytes = taper_tbl_cnt * 4
        if pos + t_bytes > len(mv):
            raise DomainError("Truncated taper width table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        local_taper_vals = [float(x) for x in struct.unpack_from(f"<{taper_tbl_cnt}f", mv, pos)]
        pos += t_bytes
    spec_fl = b""
    spec_tl = b""
    spec_cnt = 0
    if ver >= 2 and via_exc_cnt:
        spec_cnt_l, pos = _decode_uvarints(mv, pos, 1)
        spec_cnt = spec_cnt_l[0]
        if spec_cnt:
            if pos + spec_cnt * 2 > len(mv):
                raise DomainError("Truncated via spec table in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            spec_fl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            spec_tl = bytes(mv[pos : pos + spec_cnt])
            pos += spec_cnt
            pos = _skip_uvarints(mv, pos, spec_cnt)  # vm_ids not needed for WebGL box

    global_layer_id_by_name = {nm: i for i, nm in enumerate(index.metal_layers)}
    # Pad to 256 byte slots so hot loops index directly without bounds/len checks
    local_to_global_layer = [
        global_layer_id_by_name.get(local_layer_names[idx], idx) if idx < len(local_layer_names) else idx
        for idx in range(256)
    ]

    prefix_lens, pos = _decode_uvarints(mv, pos, net_count)
    suffix_lens, pos = _decode_uvarints(mv, pos, net_count)
    need_names = target_nets is not None or net_prefix is not None or max_net_names > 0
    names: list[str] | None = None
    matched_idx_set: set[int] | None = None
    if need_names:
        names = [""] * net_count
        prev_b = b""
        if target_nets is not None or net_prefix is not None:
            matched_idx_set = set()
        for i in range(net_count):
            plen = prefix_lens[i]
            slen = suffix_lens[i]
            if plen > len(prev_b) or pos + slen > len(mv):
                raise DomainError("Corrupt front-coded net names in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            cur_b = prev_b[:plen] + bytes(mv[pos : pos + slen])
            pos += slen
            prev_b = cur_b
            nm = cur_b.decode("utf-8", "replace")
            names[i] = nm
            if matched_idx_set is not None:
                if (target_nets is None or nm in target_nets) and (net_prefix is None or nm.startswith(net_prefix)):
                    matched_idx_set.add(i)
        if matched_idx_set is not None and not matched_idx_set:
            # Zero matching nets in this chunk: skip decoding ALL segment/via/taper streams!
            return [], 0, 0, 0, False
    else:
        total_suf = sum(suffix_lens)
        if pos + total_suf > len(mv):
            raise DomainError("Corrupt front-coded net names in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        pos += total_suf
    anchor_xd, pos = _decode_svarints(mv, pos, net_count)
    anchor_yd, pos = _decode_svarints(mv, pos, net_count)
    net_bw: list[int] | None = None
    net_bh: list[int] | None = None
    if ver >= 4:
        net_bw, pos = _decode_uvarints(mv, pos, net_count)
        net_bh, pos = _decode_uvarints(mv, pos, net_count)

    scale = (index.coord_gcd_dbu * chunk_coord_gcd) / index.dbu_per_micron
    bx0 = by0 = bx1 = by1 = 0.0
    q_bx0 = q_by0 = q_bx1 = q_by1 = 0
    has_bbox = bbox_um is not None
    if bbox_um is not None:
        bx0, by0, bx1, by1 = bbox_um
        q_bx0 = math.floor(bx0 / scale)
        q_by0 = math.floor(by0 / scale)
        q_bx1 = math.ceil(bx1 / scale)
        q_by1 = math.ceil(by1 / scale)

    # NETC v4 early-exit & active-net mask: reject non-overlapping chunks BEFORE decoding segment/via streams!
    active_net_mask: bytearray | None = None
    if has_bbox and ver >= 4 and net_bw is not None and net_bh is not None:
        active_net_mask = bytearray(net_count)
        any_active = False
        _ax = _ay = 0
        for _ni in range(net_count):
            _ax += anchor_xd[_ni]
            _ay += anchor_yd[_ni]
            if (
                (matched_idx_set is None or _ni in matched_idx_set)
                and _ax <= q_bx1
                and _ay <= q_by1
                and _ax + net_bw[_ni] >= q_bx0
                and _ay + net_bh[_ni] >= q_by0
            ):
                active_net_mask[_ni] = 1
                any_active = True
        if not any_active:
            return [], 0, 0, 0, False
    elif matched_idx_set is not None:
        active_net_mask = bytearray(net_count)
        for _ni in matched_idx_set:
            if 0 <= _ni < net_count:
                active_net_mask[_ni] = 1

    ndr_by_net: dict[int, int] = {}
    if ndr_exc_cnt:
        ndr_d, pos = _decode_uvarints(mv, pos, ndr_exc_cnt)
        if pos + ndr_exc_cnt > len(mv):
            raise DomainError("Truncated NDR stream in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
        ndr_vals = bytes(mv[pos : pos + ndr_exc_cnt])
        pos += ndr_exc_cnt
        cur_n = 0
        for i in range(ndr_exc_cnt):
            cur_n += ndr_d[i]
            ndr_by_net[cur_n] = ndr_vals[i]

    h_counts, pos = _decode_uvarints(mv, pos, net_count)
    v_counts, pos = _decode_uvarints(mv, pos, net_count)
    if d_cnt:
        d_counts, pos = _decode_uvarints(mv, pos, net_count)
    else:
        d_counts = [0] * net_count

    h_layers = bytes(mv[pos : pos + h_cnt]) if h_cnt else b""
    pos += h_cnt
    h_yd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_xd, pos = _decode_svarints(mv, pos, h_cnt) if h_cnt else ([], pos)
    h_ln, pos = _decode_uvarints(mv, pos, h_cnt) if h_cnt else ([], pos)

    v_layers = bytes(mv[pos : pos + v_cnt]) if v_cnt else b""
    pos += v_cnt
    v_xd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_yd, pos = _decode_svarints(mv, pos, v_cnt) if v_cnt else ([], pos)
    v_ln, pos = _decode_uvarints(mv, pos, v_cnt) if v_cnt else ([], pos)

    d_layers = bytes(mv[pos : pos + d_cnt]) if d_cnt else b""
    pos += d_cnt
    d_x0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_y0d, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dxv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)
    d_dyv, pos = _decode_svarints(mv, pos, d_cnt) if d_cnt else ([], pos)

    vias_by_net: dict[int, list[tuple[int, int, int, int]]] = {}
    ep_vias_by_net: dict[int, list[tuple[int, int]]] = {}
    int_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    coord_vias_by_net: dict[int, list[tuple[int, int, int]]] = {}
    if via_exc_cnt and include_vias:
        if ver == 1:
            vn_d, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            pos = _skip_uvarints(mv, pos, via_exc_cnt)  # vm_ids not needed for WebGL box
            v_fl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_tl = bytes(mv[pos : pos + via_exc_cnt])
            pos += via_exc_cnt
            v_xr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            v_yr_e, pos = _decode_uvarints(mv, pos, via_exc_cnt)
            cur_vn = 0
            for i in range(via_exc_cnt):
                cur_vn += vn_d[i]
                if active_net_mask is None or active_net_mask[cur_vn]:
                    vias_by_net.setdefault(cur_vn, []).append((v_fl[i], v_tl[i], v_xr_e[i], v_yr_e[i]))
        else:
            tier_cnts, pos = _decode_uvarints(mv, pos, 3)
            ep_cnt, int_cnt, coord_cnt = tier_cnts
            if ep_cnt + int_cnt + coord_cnt != via_exc_cnt:
                raise DomainError("Corrupt v2 via exception tier counts in DAFPNET1 chunk.", code="invalid_net_route_pack", status_code=422)
            if ep_cnt:
                en_d, pos = _decode_uvarints(mv, pos, ep_cnt)
                es_ids, pos = _decode_uvarints(mv, pos, ep_cnt)
                e_refs, pos = _decode_uvarints(mv, pos, ep_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_ep = 0
                for i in range(ep_cnt):
                    cur_vn += en_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_ep = 0
                            prev_vn = cur_vn
                        cur_ep += e_refs[i]
                        ref_val = cur_ep
                    else:
                        ref_val = e_refs[i]
                    if active_net_mask is None or active_net_mask[cur_vn]:
                        ep_vias_by_net.setdefault(cur_vn, []).append((es_ids[i], ref_val))
            if int_cnt:
                in_d, pos = _decode_uvarints(mv, pos, int_cnt)
                is_ids, pos = _decode_uvarints(mv, pos, int_cnt)
                i_segs, pos = _decode_uvarints(mv, pos, int_cnt)
                i_offs, pos = _decode_uvarints(mv, pos, int_cnt)
                cur_vn = 0
                prev_vn = -1
                cur_si = 0
                for i in range(int_cnt):
                    cur_vn += in_d[i]
                    if ver >= 3:
                        if cur_vn != prev_vn:
                            cur_si = 0
                            prev_vn = cur_vn
                        cur_si += i_segs[i]
                        si_val = cur_si
                    else:
                        si_val = i_segs[i]
                    if active_net_mask is None or active_net_mask[cur_vn]:
                        int_vias_by_net.setdefault(cur_vn, []).append((is_ids[i], si_val, i_offs[i]))
            if coord_cnt:
                cn_d, pos = _decode_uvarints(mv, pos, coord_cnt)
                cs_ids, pos = _decode_uvarints(mv, pos, coord_cnt)
                c_dx, pos = _decode_svarints(mv, pos, coord_cnt)
                c_dy, pos = _decode_svarints(mv, pos, coord_cnt)
                cur_vn = 0
                for i in range(coord_cnt):
                    cur_vn += cn_d[i]
                    if active_net_mask is None or active_net_mask[cur_vn]:
                        coord_vias_by_net.setdefault(cur_vn, []).append((cs_ids[i], c_dx[i], c_dy[i]))
    elif via_exc_cnt and taper_exc_cnt:
        if ver == 1:
            pos = _skip_uvarints(mv, pos, via_exc_cnt * 2)
            pos += via_exc_cnt * 2
            pos = _skip_uvarints(mv, pos, via_exc_cnt * 2)
        else:
            tier_cnts, pos = _decode_uvarints(mv, pos, 3)
            ep_cnt, int_cnt, coord_cnt = tier_cnts
            if ep_cnt:
                pos = _skip_uvarints(mv, pos, ep_cnt * 3)
            if int_cnt:
                pos = _skip_uvarints(mv, pos, int_cnt * 4)
            if coord_cnt:
                pos = _skip_uvarints(mv, pos, coord_cnt * 4)

    taper_map: dict[tuple[int, int], float] = {}
    if taper_exc_cnt:
        t_kinds = bytes(mv[pos : pos + taper_exc_cnt])
        pos += taper_exc_cnt
        t_idx_d, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        t_w_ids, pos = _decode_uvarints(mv, pos, taper_exc_cnt)
        prev_k = -1
        prev_si = 0
        for i in range(taper_exc_cnt):
            k = t_kinds[i]
            if k != prev_k:
                prev_k = k
                prev_si = 0
            prev_si += t_idx_d[i]
            tw_i = t_w_ids[i]
            if 0 <= tw_i < len(local_taper_vals):
                taper_map[(k, prev_si)] = local_taper_vals[tw_i]

    ndr_by_name = {r.name: r for r in index.ndr_rules}
    default_layer_widths = [
        index.layer_default_widths_um[g] if g < len(index.layer_default_widths_um) else 0.05
        for g in range(256)
    ]
    # Precompute per-(local_ndr_id, local_layer_idx) width lookup table
    ndr_width_cache: dict[tuple[int, int], float] = {}

    default_via_pairs_set: set[tuple[int, int]] = set()
    bare_default_pairs: set[tuple[int, int]] = set()
    oriented_default_keys: set[tuple[tuple[int, int], str]] = set()
    width_default_keys: set[tuple[tuple[int, int], str, str]] = set()
    if include_vias:
        for pair_key in index.default_via_by_layer_pair:
            parsed_key = _parse_default_via_key(pair_key)
            if parsed_key is None:
                continue
            if isinstance(parsed_key[0], tuple):
                fl_i, tl_i = parsed_key[0]
                if tl_i == fl_i + 1:
                    default_via_pairs_set.add((fl_i, tl_i))
                    if len(parsed_key) == 3:
                        width_default_keys.add(parsed_key)  # type: ignore[arg-type]
                    else:
                        oriented_default_keys.add(parsed_key)  # type: ignore[arg-type]
            else:
                fl_i, tl_i = parsed_key
                if tl_i == fl_i + 1:
                    default_via_pairs_set.add((fl_i, tl_i))
                    bare_default_pairs.add((fl_i, tl_i))
    default_via_pairs: list[tuple[int, int]] = sorted(default_via_pairs_set)
    ndr_rank_by_name_arr: dict[str, tuple[int, ...]] = {}
    if width_default_keys and any(p not in bare_default_pairs for p in default_via_pairs):
        _, _, ndr_rank_by_name_arr = _build_width_lookup_tables(
            metal_layers=index.metal_layers,
            layer_default_widths_um=index.layer_default_widths_um,
            ndr_rules=index.ndr_rules,
        )

    has_layer_filter = layer_indices is not None
    via_relevant_layers: set[int] | None = None
    if has_layer_filter and include_vias and default_via_pairs:
        via_relevant_layers = set()
        for fl_i, tl_i in default_via_pairs:
            if fl_i in layer_indices or tl_i in layer_indices:  # type: ignore[operator]
                via_relevant_layers.add(fl_i)
                via_relevant_layers.add(tl_i)
    sample_names: list[str] = []
    matched_nets = 0
    added_segs = 0
    added_vias = 0
    truncated = False
    track_implicit = include_vias and bool(default_via_pairs)
    has_taper = bool(taper_map)
    seg_extend = seg_f32.extend
    via_extend = via_f32.extend
    l2g = local_to_global_layer
    dlw = default_layer_widths
    spec_gfl: list[int] = []
    spec_gtl: list[int] = []
    if ver >= 2 and spec_cnt:
        for s_i in range(spec_cnt):
            g_a = l2g[spec_fl[s_i]]
            g_b = l2g[spec_tl[s_i]]
            if g_a > g_b:
                g_a, g_b = g_b, g_a
            spec_gfl.append(g_a)
            spec_gtl.append(g_b)

    h_off = 0
    v_off = 0
    d_off = 0
    cur_ax = cur_ay = 0

    for ni in range(net_count):
        cur_ax += anchor_xd[ni]
        cur_ay += anchor_yd[ni]
        hc = h_counts[ni]
        vc = v_counts[ni]
        dc = d_counts[ni]

        if active_net_mask is not None and not active_net_mask[ni]:
            h_off += hc
            v_off += vc
            d_off += dc
            continue

        # O(1) anchor BBox rejection for legacy v1-v3 chunks (`(cur_ax, cur_ay)` is exact min_x, min_y)
        if active_net_mask is None and has_bbox and (cur_ax > q_bx1 or cur_ay > q_by1):
            h_off += hc
            v_off += vc
            d_off += dc
            continue

        if matched_nets >= max_nets or added_segs >= max_segments:
            truncated = True
            break

        lndr_id = ndr_by_net.get(ni, 0) if ndr_by_net else 0
        ndr_name = local_ndr_names[lndr_id - 1] if 1 <= lndr_id <= len(local_ndr_names) else None
        tag = tag_override if tag_override is not None else (NET_ROUTE_TAG_NDR if ndr_name else NET_ROUTE_TAG_NORMAL)
        tag_shift = tag << 8

        seg_start_len = len(seg_f32)
        via_start_len = len(via_f32)
        cur_hx, cur_hy = cur_ax, cur_ay
        cur_vx, cur_vy = cur_ax, cur_ay
        cur_dx, cur_dy = cur_ax, cur_ay

        endpoints_by_glayer: dict[int, set[tuple[int, int]]] | None = None
        h_by_ly: dict[tuple[int, int], list[tuple[int, int]]] | None = None
        v_by_lx: dict[tuple[int, int], list[tuple[int, int]]] | None = None
        net_ep_vias = ep_vias_by_net.get(ni) if (include_vias and ver >= 2) else None
        net_int_vias = int_vias_by_net.get(ni) if (include_vias and ver >= 2) else None
        need_seg_refs = bool(net_ep_vias or net_int_vias)
        seg_x0: list[int] | None = [] if need_seg_refs else None
        seg_y0: list[int] | None = [] if need_seg_refs else None
        seg_x1: list[int] | None = [] if need_seg_refs else None
        seg_y1: list[int] | None = [] if need_seg_refs else None

        for j in range(h_off, h_off + hc):
            cur_hy += h_yd[j]
            cur_hx += h_xd[j]
            x0_q = cur_hx
            x1_q = x0_q + h_ln[j]
            y_q = cur_hy
            if need_seg_refs:
                seg_x0.append(x0_q)  # type: ignore[union-attr]
                seg_y0.append(y_q)  # type: ignore[union-attr]
                seg_x1.append(x1_q)  # type: ignore[union-attr]
                seg_y1.append(y_q)  # type: ignore[union-attr]
            if has_bbox and (x1_q < q_bx0 or x0_q > q_bx1 or y_q < q_by0 or y_q > q_by1):
                continue
            ll = h_layers[j]
            gidx = l2g[ll]
            if track_implicit and (via_relevant_layers is None or gidx in via_relevant_layers):
                if endpoints_by_glayer is None:
                    endpoints_by_glayer = {}
                    h_by_ly = {}
                    v_by_lx = {}
                pts = endpoints_by_glayer.setdefault(gidx, set())
                pts.add((x0_q, y_q))
                pts.add((x1_q, y_q))
                h_by_ly.setdefault((gidx, y_q), []).append((x0_q, x1_q))  # type: ignore[union-attr]
            if has_layer_filter and gidx not in layer_indices:  # type: ignore[operator]
                continue
            if added_segs >= max_segments:
                truncated = True
                break
            tw_val = taper_map.get((0, j)) if has_taper else None
            if tw_val is not None:
                w_u = tw_val
            elif lndr_id == 0:
                w_u = dlw[gidx]
            else:
                ck = (lndr_id, ll)
                w_u = ndr_width_cache.get(ck)  # type: ignore[assignment]
                if w_u is None:
                    lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
                    w_u = _resolve_segment_width_um(
                        index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=None, ndr_by_name=ndr_by_name
                    )
                    ndr_width_cache[ck] = w_u
            y_u = y_q * scale
            seg_extend((x0_q * scale, y_u, x1_q * scale, y_u, w_u, float((gidx & 0xFF) | tag_shift)))
            added_segs += 1

        if not truncated:
            for j in range(v_off, v_off + vc):
                cur_vx += v_xd[j]
                cur_vy += v_yd[j]
                x_q = cur_vx
                y0_q = cur_vy
                y1_q = y0_q + v_ln[j]
                if need_seg_refs:
                    seg_x0.append(x_q)  # type: ignore[union-attr]
                    seg_y0.append(y0_q)  # type: ignore[union-attr]
                    seg_x1.append(x_q)  # type: ignore[union-attr]
                    seg_y1.append(y1_q)  # type: ignore[union-attr]
                if has_bbox and (x_q < q_bx0 or x_q > q_bx1 or y1_q < q_by0 or y0_q > q_by1):
                    continue
                ll = v_layers[j]
                gidx = l2g[ll]
                if track_implicit and (via_relevant_layers is None or gidx in via_relevant_layers):
                    if endpoints_by_glayer is None:
                        endpoints_by_glayer = {}
                        h_by_ly = {}
                        v_by_lx = {}
                    pts = endpoints_by_glayer.setdefault(gidx, set())
                    pts.add((x_q, y0_q))
                    pts.add((x_q, y1_q))
                    v_by_lx.setdefault((gidx, x_q), []).append((y0_q, y1_q))  # type: ignore[union-attr]
                if has_layer_filter and gidx not in layer_indices:  # type: ignore[operator]
                    continue
                if added_segs >= max_segments:
                    truncated = True
                    break
                tw_val = taper_map.get((1, j)) if has_taper else None
                if tw_val is not None:
                    w_u = tw_val
                elif lndr_id == 0:
                    w_u = dlw[gidx]
                else:
                    ck = (lndr_id, ll)
                    w_u = ndr_width_cache.get(ck)  # type: ignore[assignment]
                    if w_u is None:
                        lname = local_layer_names[ll] if ll < len(local_layer_names) else f"M{ll + 1}"
                        w_u = _resolve_segment_width_um(
                            index, layer_name=lname, global_layer_idx=gidx, ndr_name=ndr_name, taper_width_um=None, ndr_by_name=ndr_by_name
                        )
                        ndr_width_cache[ck] = w_u
                x_u = x_q * scale
                seg_extend((x_u, y0_q * scale, x_u, y1_q * scale, w_u, float((gidx & 0xFF) | tag_shift)))
                added_segs += 1

        if not truncated and dc:
            for j in range(d_off, d_off + dc):
                cur_dx += d_x0d[j]
                cur_dy += d_y0d[j]
                x0_q = cur_dx
                y0_q = cur_dy
                x1_q = x0_q + d_dxv[j]
                y1_q = y0_q + d_dyv[j]
                if need_seg_refs:
                    seg_x0.append(x0_q)  # type: ignore[union-attr]
                    seg_y0.append(y0_q)  # type: ignore[union-attr]
                    seg_x1.append(x1_q)  # type: ignore[union-attr]
                    seg_y1.append(y1_q)  # type: ignore[union-attr]
                if has_bbox and (
                    (x1_q if x1_q > x0_q else x0_q) < q_bx0
                    or (x0_q if x0_q < x1_q else x1_q) > q_bx1
                    or (y1_q if y1_q > y0_q else y0_q) < q_by0
                    or (y0_q if y0_q < y1_q else y1_q) > q_by1
                ):
                    continue
                ll = d_layers[j]
                gidx = l2g[ll]
                if track_implicit and (via_relevant_layers is None or gidx in via_relevant_layers):
                    if endpoints_by_glayer is None:
                        endpoints_by_glayer = {}
                        h_by_ly = {}
                        v_by_lx = {}
                    pts = endpoints_by_glayer.setdefault(gidx, set())
                    pts.add((x0_q, y0_q))
                    pts.add((x1_q, y1_q))
                if has_layer_filter and gidx not in layer_indices:  # type: ignore[operator]
                    continue
                if added_segs >= max_segments:
                    truncated = True
                    break
                tw_val = taper_map.get((2, j)) if has_taper else None
                w_u = tw_val if tw_val is not None else dlw[gidx]
                seg_extend((x0_q * scale, y0_q * scale, x1_q * scale, y1_q * scale, w_u, float((gidx & 0xFF) | tag_shift)))
                added_segs += 1

        h_off += hc
        v_off += vc
        d_off += dc

        if include_vias and not truncated:
            explicit_coords: set[tuple[int, int, int, int]] | None = None
            if ver == 1:
                net_vias = vias_by_net.get(ni)
                if net_vias:
                    explicit_coords = set()
                    for lfl, ltl, vxr, vyr in net_vias:
                        vx = cur_ax + vxr
                        vy = cur_ay + vyr
                        fl = l2g[lfl]
                        tl = l2g[ltl]
                        if fl > tl:
                            fl, tl = tl, fl
                        explicit_coords.add((fl, tl, vx, vy))
                        if has_bbox and (vx < q_bx0 or vx > q_bx1 or vy < q_by0 or vy > q_by1):
                            continue
                        if has_layer_filter and fl not in layer_indices and tl not in layer_indices:  # type: ignore[operator]
                            continue
                        via_extend((vx * scale, vy * scale, float(fl & 0xFF), float((tl & 0xFF) | tag_shift)))
                        added_vias += 1
            else:
                net_coord_vias = coord_vias_by_net.get(ni)
                if net_ep_vias or net_int_vias or net_coord_vias:
                    explicit_coords = set()
                    if net_ep_vias and seg_x0 is not None and seg_y0 is not None and seg_x1 is not None and seg_y1 is not None:
                        n_seg_refs = len(seg_x0)
                        for sp_id, ep_ref in net_ep_vias:
                            seg_idx = ep_ref >> 1
                            if sp_id < spec_cnt and seg_idx < n_seg_refs:
                                end_bit = ep_ref & 1
                                vx = seg_x1[seg_idx] if end_bit else seg_x0[seg_idx]
                                vy = seg_y1[seg_idx] if end_bit else seg_y0[seg_idx]
                                fl = spec_gfl[sp_id]
                                tl = spec_gtl[sp_id]
                                explicit_coords.add((fl, tl, vx, vy))
                                if has_bbox and (vx < q_bx0 or vx > q_bx1 or vy < q_by0 or vy > q_by1):
                                    continue
                                if has_layer_filter and fl not in layer_indices and tl not in layer_indices:  # type: ignore[operator]
                                    continue
                                via_extend((vx * scale, vy * scale, float(fl & 0xFF), float((tl & 0xFF) | tag_shift)))
                                added_vias += 1
                    if net_int_vias and seg_x0 is not None and seg_y0 is not None:
                        n_seg_refs = len(seg_x0)
                        for sp_id, seg_idx, off_g in net_int_vias:
                            if sp_id < spec_cnt and seg_idx < n_seg_refs:
                                if seg_idx < hc:
                                    vx = seg_x0[seg_idx] + off_g
                                    vy = seg_y0[seg_idx]
                                else:
                                    vx = seg_x0[seg_idx]
                                    vy = seg_y0[seg_idx] + off_g
                                fl = spec_gfl[sp_id]
                                tl = spec_gtl[sp_id]
                                explicit_coords.add((fl, tl, vx, vy))
                                if has_bbox and (vx < q_bx0 or vx > q_bx1 or vy < q_by0 or vy > q_by1):
                                    continue
                                if has_layer_filter and fl not in layer_indices and tl not in layer_indices:  # type: ignore[operator]
                                    continue
                                via_extend((vx * scale, vy * scale, float(fl & 0xFF), float((tl & 0xFF) | tag_shift)))
                                added_vias += 1
                    if net_coord_vias:
                        cur_cx, cur_cy = cur_ax, cur_ay
                        for sp_id, dx_g, dy_g in net_coord_vias:
                            cur_cx += dx_g
                            cur_cy += dy_g
                            if sp_id < spec_cnt:
                                fl = spec_gfl[sp_id]
                                tl = spec_gtl[sp_id]
                                explicit_coords.add((fl, tl, cur_cx, cur_cy))
                                if has_bbox and (cur_cx < q_bx0 or cur_cx > q_bx1 or cur_cy < q_by0 or cur_cy > q_by1):
                                    continue
                                if has_layer_filter and fl not in layer_indices and tl not in layer_indices:  # type: ignore[operator]
                                    continue
                                via_extend((cur_cx * scale, cur_cy * scale, float(fl & 0xFF), float((tl & 0xFF) | tag_shift)))
                                added_vias += 1

            if endpoints_by_glayer and h_by_ly is not None and v_by_lx is not None:
                for fl, tl in default_via_pairs:
                    if fl not in endpoints_by_glayer or tl not in endpoints_by_glayer:
                        continue
                    if has_layer_filter and fl not in layer_indices and tl not in layer_indices:  # type: ignore[operator]
                        continue
                    has_bare = (fl, tl) in bare_default_pairs
                    common = _find_implicit_via_points(fl, tl, endpoints_by_glayer, h_by_ly, v_by_lx)
                    for vx, vy in common:
                        if explicit_coords is not None and (fl, tl, vx, vy) in explicit_coords:
                            continue
                        if not has_bare:
                            orient = _infer_junction_orientation(fl, tl, vx, vy, h_by_ly, v_by_lx)
                            matched_non_bare = orient is not None and ((fl, tl), orient) in oriented_default_keys
                            if not matched_non_bare and width_default_keys:
                                ndr_r = ndr_rank_by_name_arr.get(ndr_name) if ndr_name else None
                                r_fl = ndr_r[fl] if (ndr_r is not None and fl < len(ndr_r)) else 0
                                r_tl = ndr_r[tl] if (ndr_r is not None and tl < len(ndr_r)) else 0
                                wc = _WIDTH_PAIR_STR[r_fl][r_tl]
                                matched_non_bare = (
                                    (orient is not None and ((fl, tl), orient, wc) in width_default_keys)
                                    or ((fl, tl), "", wc) in width_default_keys
                                )
                            if not matched_non_bare:
                                continue
                        if has_bbox and (vx < q_bx0 or vx > q_bx1 or vy < q_by0 or vy > q_by1):
                            continue
                        via_extend((vx * scale, vy * scale, float(fl & 0xFF), float((tl & 0xFF) | tag_shift)))
                        added_vias += 1

        wrote_anything = len(seg_f32) > seg_start_len or len(via_f32) > via_start_len
        if (has_bbox or has_layer_filter) and not wrote_anything:
            continue
        matched_nets += 1
        if names is not None and len(sample_names) < max_net_names:
            sample_names.append(names[ni])
        if truncated:
            break

    return sample_names, matched_nets, added_segs, added_vias, truncated


def pack_net_route_render_binary(
    *,
    seg_f32: array,
    via_f32: array,
    net_count: int,
    chunks_read: int,
    chunks_total: int,
    truncated: bool,
    meta: dict[str, Any],
) -> bytes:
    """Pack float32 SoA segment & via arrays + trailing JSON meta into `DAFPNRB1` binary payload."""
    if sys.byteorder != "little":
        seg_out = array("f", seg_f32)
        via_out = array("f", via_f32)
        seg_out.byteswap()
        via_out.byteswap()
        seg_bytes = seg_out.tobytes()
        via_bytes = via_out.tobytes()
    else:
        seg_bytes = seg_f32.tobytes()
        via_bytes = via_f32.tobytes()

    meta_bytes = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    flags = NET_ROUTE_RENDER_FLAG_TRUNCATED if truncated else 0
    header = NET_ROUTE_RENDER_BIN_HEADER.pack(
        NET_ROUTE_RENDER_BIN_MAGIC,
        1,
        flags,
        len(seg_f32) // 6,
        len(via_f32) // 4,
        net_count,
        chunks_read,
        chunks_total,
        len(meta_bytes),
    )
    return b"".join((header, seg_bytes, via_bytes, meta_bytes))


# ── Deterministic Content-Defined Chunking (Net-Boundary CDC) ────────────────


def _estimate_net_raw_bytes(net: RawNetRoute) -> int:
    """Fast deterministic byte-size estimate of one canonical net record for CDC weighting."""
    return (
        16
        + min(64, len(net.name))
        + 8 * (len(net.h_segs) + len(net.v_segs))
        + 14 * len(net.diag_segs)
        + 2 * len(net.vias)
    )


def _should_cut_cdc(
    net_name_utf8: bytes,
    est_net_bytes: int,
    cur_chunk_bytes: int,
    *,
    min_raw_bytes: int,
    avg_raw_bytes: int,
    max_raw_bytes: int,
) -> bool:
    """Deterministic, DEF-order-independent net-boundary FastCDC cut predicate.

    Uses `blake2b(net_name_utf8, 8B)` with a power-of-2 bucketed size weight so:
    - Boundary locations depend ONLY on net identity (never shift when geometry of other nets changes).
    - ECO insertions/deletions resync within 1-2 chunks while staying strictly on net boundaries.
    """
    if cur_chunk_bytes < min_raw_bytes:
        return False
    if cur_chunk_bytes >= max_raw_bytes:
        return True
    # Power-of-2 bucket avoids jitter from tiny ECO segment count tweaks on a boundary net.
    bucket = 1 << max(6, min(16, est_net_bytes.bit_length() - 1))
    span = max(1, avg_raw_bytes - min_raw_bytes)
    # FastCDC two-stage probability: low before avg_raw_bytes, higher after avg_raw_bytes.
    rate_denom = (4 * span) if cur_chunk_bytes < avg_raw_bytes else span
    threshold = min((1 << 64) - 1, (bucket * ((1 << 64) - 1)) // rate_denom)
    h = int.from_bytes(blake2b(net_name_utf8, digest_size=8).digest(), "little")
    return h < threshold


def split_nets_into_cdc_chunks(
    sorted_nets: Sequence[RawNetRoute],
    *,
    min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
) -> list[list[RawNetRoute]]:
    """Partition canonically sorted nets into content-defined chunks (strictly on net boundaries)."""
    if not sorted_nets:
        return []
    chunks: list[list[RawNetRoute]] = []
    cur: list[RawNetRoute] = []
    cur_bytes = 0
    for net in sorted_nets:
        est = _estimate_net_raw_bytes(net)
        if cur and cur_bytes + est > max_raw_bytes:
            chunks.append(cur)
            cur = []
            cur_bytes = 0
        cur.append(net)
        cur_bytes += est
        if _should_cut_cdc(
            net.name.encode("utf-8"),
            est,
            cur_bytes,
            min_raw_bytes=min_raw_bytes,
            avg_raw_bytes=avg_raw_bytes,
            max_raw_bytes=max_raw_bytes,
        ):
            chunks.append(cur)
            cur = []
            cur_bytes = 0
    if cur:
        chunks.append(cur)
    return chunks


# ── High-Level Pack Builder ──────────────────────────────────────────────────


def _bbox_tile_mask(
    die_bbox_um: tuple[float, float, float, float],
    bbox_um: tuple[float, float, float, float],
) -> int:
    """Compute 8x8 spatial tile occupancy bitmask (64-bit) of `bbox_um` inside `die_bbox_um`."""
    dx0, dy0, dx1, dy1 = die_bbox_um
    dw = dx1 - dx0
    dh = dy1 - dy0
    if dw <= 0.0 or dh <= 0.0:
        return (1 << 64) - 1
    bx0, by0, bx1, by1 = bbox_um
    inv_w = 8.0 / dw
    inv_h = 8.0 / dh
    tx0 = max(0, min(7, int((bx0 - dx0) * inv_w)))
    tx1 = max(0, min(7, int((bx1 - dx0) * inv_w)))
    ty0 = max(0, min(7, int((by0 - dy0) * inv_h)))
    ty1 = max(0, min(7, int((by1 - dy0) * inv_h)))
    if tx1 < tx0:
        tx0, tx1 = tx1, tx0
    if ty1 < ty0:
        ty0, ty1 = ty1, ty0
    row_bits = ((1 << (tx1 - tx0 + 1)) - 1) << tx0
    mask = 0
    for ty in range(ty0, ty1 + 1):
        mask |= row_bits << (ty * 8)
    return mask


def _compute_chunk_tile_mask(
    nets: Sequence[RawNetRoute],
    *,
    die_bbox_um: tuple[float, float, float, float],
    scale_to_um: float,
) -> int:
    """Compute exact 8x8 spatial tile occupancy bitmask across all segments and vias in a chunk."""
    dx0, dy0, dx1, dy1 = die_bbox_um
    dw = dx1 - dx0
    dh = dy1 - dy0
    if dw <= 0.0 or dh <= 0.0:
        return (1 << 64) - 1
    sx = scale_to_um * (8.0 / dw)
    sy = scale_to_um * (8.0 / dh)
    ox = dx0 * (8.0 / dw)
    oy = dy0 * (8.0 / dh)
    mask = 0
    for net in nets:
        for _, y_q, x0_q, l_q, _ in net.h_segs:
            ty = int(y_q * sy - oy)
            ty = 0 if ty < 0 else (7 if ty > 7 else ty)
            tx0 = int(x0_q * sx - ox)
            tx1 = int((x0_q + l_q) * sx - ox)
            tx0 = 0 if tx0 < 0 else (7 if tx0 > 7 else tx0)
            tx1 = 0 if tx1 < 0 else (7 if tx1 > 7 else tx1)
            mask |= (((1 << (tx1 - tx0 + 1)) - 1) << tx0) << (ty * 8)
        for _, x_q, y0_q, l_q, _ in net.v_segs:
            tx = int(x_q * sx - ox)
            tx = 0 if tx < 0 else (7 if tx > 7 else tx)
            ty0 = int(y0_q * sy - oy)
            ty1 = int((y0_q + l_q) * sy - oy)
            ty0 = 0 if ty0 < 0 else (7 if ty0 > 7 else ty0)
            ty1 = 0 if ty1 < 0 else (7 if ty1 > 7 else ty1)
            col_bit = 1 << tx
            for ty in range(ty0, ty1 + 1):
                mask |= col_bit << (ty * 8)
        for _, x0_q, y0_q, x1_q, y1_q, _ in net.diag_segs:
            lx, hx = (x0_q, x1_q) if x0_q <= x1_q else (x1_q, x0_q)
            ly, hy = (y0_q, y1_q) if y0_q <= y1_q else (y1_q, y0_q)
            tx0 = max(0, min(7, int(lx * sx - ox)))
            tx1 = max(0, min(7, int(hx * sx - ox)))
            ty0 = max(0, min(7, int(ly * sy - oy)))
            ty1 = max(0, min(7, int(hy * sy - oy)))
            row_bits = ((1 << (tx1 - tx0 + 1)) - 1) << tx0
            for ty in range(ty0, ty1 + 1):
                mask |= row_bits << (ty * 8)
        for _, _, vx, vy, _ in net.vias:
            tx = int(vx * sx - ox)
            ty = int(vy * sy - oy)
            tx = 0 if tx < 0 else (7 if tx > 7 else tx)
            ty = 0 if ty < 0 else (7 if ty > 7 else ty)
            mask |= 1 << (ty * 8 + tx)
    return mask


def _bbox_tile_mask_16(
    die_bbox_um: tuple[float, float, float, float],
    bbox_um: tuple[float, float, float, float],
) -> int:
    """Compute 16x16 fine spatial tile occupancy bitmask (256-bit) of `bbox_um` inside `die_bbox_um`."""
    dx0, dy0, dx1, dy1 = die_bbox_um
    dw = dx1 - dx0
    dh = dy1 - dy0
    if dw <= 0.0 or dh <= 0.0:
        return (1 << 256) - 1
    bx0, by0, bx1, by1 = bbox_um
    inv_w = 16.0 / dw
    inv_h = 16.0 / dh
    tx0 = max(0, min(15, int((bx0 - dx0) * inv_w)))
    tx1 = max(0, min(15, int((bx1 - dx0) * inv_w)))
    ty0 = max(0, min(15, int((by0 - dy0) * inv_h)))
    ty1 = max(0, min(15, int((by1 - dy0) * inv_h)))
    if tx1 < tx0:
        tx0, tx1 = tx1, tx0
    if ty1 < ty0:
        ty0, ty1 = ty1, ty0
    row_bits = ((1 << (tx1 - tx0 + 1)) - 1) << tx0
    mask = 0
    for ty in range(ty0, ty1 + 1):
        mask |= row_bits << (ty * 16)
    return mask


def _compute_chunk_tile_masks(
    nets: Sequence[RawNetRoute],
    *,
    die_bbox_um: tuple[float, float, float, float],
    scale_to_um: float,
) -> tuple[int, int]:
    """Compute both 8x8 (64-bit) and 16x16 (256-bit) spatial tile occupancy bitmasks in one pass."""
    dx0, dy0, dx1, dy1 = die_bbox_um
    dw = dx1 - dx0
    dh = dy1 - dy0
    if dw <= 0.0 or dh <= 0.0:
        return (1 << 64) - 1, (1 << 256) - 1
    sx16 = scale_to_um * (16.0 / dw)
    sy16 = scale_to_um * (16.0 / dh)
    ox16 = dx0 * (16.0 / dw)
    oy16 = dy0 * (16.0 / dh)
    mask16 = 0
    for net in nets:
        for _, y_q, x0_q, l_q, _ in net.h_segs:
            ty = int(y_q * sy16 - oy16)
            ty = 0 if ty < 0 else (15 if ty > 15 else ty)
            tx0 = int(x0_q * sx16 - ox16)
            tx1 = int((x0_q + l_q) * sx16 - ox16)
            tx0 = 0 if tx0 < 0 else (15 if tx0 > 15 else tx0)
            tx1 = 0 if tx1 < 0 else (15 if tx1 > 15 else tx1)
            mask16 |= (((1 << (tx1 - tx0 + 1)) - 1) << tx0) << (ty * 16)
        for _, x_q, y0_q, l_q, _ in net.v_segs:
            tx = int(x_q * sx16 - ox16)
            tx = 0 if tx < 0 else (15 if tx > 15 else tx)
            ty0 = int(y0_q * sy16 - oy16)
            ty1 = int((y0_q + l_q) * sy16 - oy16)
            ty0 = 0 if ty0 < 0 else (15 if ty0 > 15 else ty0)
            ty1 = 0 if ty1 < 0 else (15 if ty1 > 15 else ty1)
            col_bit = 1 << tx
            for ty in range(ty0, ty1 + 1):
                mask16 |= col_bit << (ty * 16)
        for _, x0_q, y0_q, x1_q, y1_q, _ in net.diag_segs:
            lx, hx = (x0_q, x1_q) if x0_q <= x1_q else (x1_q, x0_q)
            ly, hy = (y0_q, y1_q) if y0_q <= y1_q else (y1_q, y0_q)
            tx0 = max(0, min(15, int(lx * sx16 - ox16)))
            tx1 = max(0, min(15, int(hx * sx16 - ox16)))
            ty0 = max(0, min(15, int(ly * sy16 - oy16)))
            ty1 = max(0, min(15, int(hy * sy16 - oy16)))
            row_bits = ((1 << (tx1 - tx0 + 1)) - 1) << tx0
            for ty in range(ty0, ty1 + 1):
                mask16 |= row_bits << (ty * 16)
        for _, _, vx, vy, _ in net.vias:
            tx = int(vx * sx16 - ox16)
            ty = int(vy * sy16 - oy16)
            tx = 0 if tx < 0 else (15 if tx > 15 else tx)
            ty = 0 if ty < 0 else (15 if ty > 15 else ty)
            mask16 |= 1 << (ty * 16 + tx)

    # Downsample 16x16 mask -> 8x8 mask cleanly (each 2x2 block of 16x16 bits -> 1 bit in 8x8)
    mask8 = 0
    for ty8 in range(8):
        r0 = (mask16 >> ((ty8 * 2) * 16)) & 0xFFFF
        r1 = (mask16 >> ((ty8 * 2 + 1) * 16)) & 0xFFFF
        merged = r0 | r1
        if merged:
            row8 = 0
            for tx8 in range(8):
                if (merged >> (tx8 * 2)) & 3:
                    row8 |= 1 << tx8
            mask8 |= row8 << (ty8 * 8)
    return mask8, mask16


def _net_spatial_bucket(
    net: RawNetRoute,
    *,
    die_x0_q: float,
    die_y0_q: float,
    die_w_q: float,
    die_h_q: float,
) -> int:
    """Assign net to 16x16 Hilbert bucket `0..255` (local nets) or `256` (global/long nets)."""
    nx0 = 1 << 62
    ny0 = 1 << 62
    nx1 = -(1 << 62)
    ny1 = -(1 << 62)
    for _, y_q, x0_q, l_q, _ in net.h_segs:
        if x0_q < nx0:
            nx0 = x0_q
        x1_q = x0_q + l_q
        if x1_q > nx1:
            nx1 = x1_q
        if y_q < ny0:
            ny0 = y_q
        if y_q > ny1:
            ny1 = y_q
    for _, x_q, y0_q, l_q, _ in net.v_segs:
        if x_q < nx0:
            nx0 = x_q
        if x_q > nx1:
            nx1 = x_q
        if y0_q < ny0:
            ny0 = y0_q
        y1_q = y0_q + l_q
        if y1_q > ny1:
            ny1 = y1_q
    for _, x0_q, y0_q, x1_q, y1_q, _ in net.diag_segs:
        lx, hx = (x0_q, x1_q) if x0_q <= x1_q else (x1_q, x0_q)
        ly, hy = (y0_q, y1_q) if y0_q <= y1_q else (y1_q, y0_q)
        if lx < nx0:
            nx0 = lx
        if hx > nx1:
            nx1 = hx
        if ly < ny0:
            ny0 = ly
        if hy > ny1:
            ny1 = hy
    for _, _, vx, vy, _ in net.vias:
        if vx < nx0:
            nx0 = vx
        if vx > nx1:
            nx1 = vx
        if vy < ny0:
            ny0 = vy
        if vy > ny1:
            ny1 = vy
    if nx0 == (1 << 62) or die_w_q <= 0.0 or die_h_q <= 0.0:
        return 0
    if (nx1 - nx0) > die_w_q * 0.25 or (ny1 - ny0) > die_h_q * 0.25:
        return _SPATIAL_GLOBAL_BUCKET
    cx = (nx0 + nx1) * 0.5
    cy = (ny0 + ny1) * 0.5
    tx = int(((cx - die_x0_q) / die_w_q) * 16.0)
    ty = int(((cy - die_y0_q) / die_h_q) * 16.0)
    tx = 0 if tx < 0 else (15 if tx > 15 else tx)
    ty = 0 if ty < 0 else (15 if ty > 15 else ty)
    return _hilbert_16(tx, ty)


def split_nets_into_spatial_cdc_chunks(
    nets: Sequence[RawNetRoute],
    *,
    die_bbox_um: tuple[float, float, float, float],
    scale_to_um: float,
    min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
) -> list[tuple[int, list[RawNetRoute]]]:
    """Partition nets by 16x16 Hilbert spatial locality + FastCDC so viewport zooms touch only 1-3% of chunks.

    - Local nets (`span <= 25%` of die) are bucketed into `0..255` in Hilbert order.
    - Long/global nets (`span > 25%` of die) are isolated in bucket `256` so they never pollute local chunk bboxes.
    - Adjacent sparse Hilbert buckets merge up to `avg_raw_bytes` to avoid tiny fragments.
    - Nets inside each finalized chunk are sorted by UTF-8 name for optimal front-coding and `[first_net, last_net]` bounds.
    """
    if not nets:
        return []
    dx0, dy0, dx1, dy1 = die_bbox_um
    inv_s = 1.0 / max(1e-12, scale_to_um)
    die_x0_q = dx0 * inv_s
    die_y0_q = dy0 * inv_s
    die_w_q = max(1.0, (dx1 - dx0) * inv_s)
    die_h_q = max(1.0, (dy1 - dy0) * inv_s)

    by_bucket: dict[int, list[RawNetRoute]] = {}
    for nr in nets:
        b = _net_spatial_bucket(nr, die_x0_q=die_x0_q, die_y0_q=die_y0_q, die_w_q=die_w_q, die_h_q=die_h_q)
        by_bucket.setdefault(b, []).append(nr)

    out: list[tuple[int, list[RawNetRoute]]] = []
    # Merge sparse adjacent local Hilbert buckets (0..255); large buckets split via FastCDC within their own bucket
    pending_nets: list[RawNetRoute] = []
    pending_bytes = 0
    pending_bucket = 0

    def _flush_pending() -> None:
        nonlocal pending_nets, pending_bytes
        if not pending_nets:
            return
        pending_nets.sort(key=lambda nr: nr.name.encode("utf-8"))
        for sub in split_nets_into_cdc_chunks(
            pending_nets,
            min_raw_bytes=min_raw_bytes,
            avg_raw_bytes=avg_raw_bytes,
            max_raw_bytes=max_raw_bytes,
        ):
            out.append((pending_bucket, sub))
        pending_nets = []
        pending_bytes = 0

    for b in sorted(k for k in by_bucket if k < _SPATIAL_GLOBAL_BUCKET):
        b_nets = by_bucket[b]
        b_est = sum(_estimate_net_raw_bytes(nr) for nr in b_nets)
        if b_est >= min_raw_bytes:
            _flush_pending()
            b_nets.sort(key=lambda nr: nr.name.encode("utf-8"))
            for sub in split_nets_into_cdc_chunks(
                b_nets,
                min_raw_bytes=min_raw_bytes,
                avg_raw_bytes=avg_raw_bytes,
                max_raw_bytes=max_raw_bytes,
            ):
                out.append((b, sub))
        else:
            if pending_nets and pending_bytes + b_est > avg_raw_bytes:
                _flush_pending()
            if not pending_nets:
                pending_bucket = b
            pending_nets.extend(b_nets)
            pending_bytes += b_est
    _flush_pending()

    # Global/long nets stay isolated in bucket 256
    glob_nets = by_bucket.get(_SPATIAL_GLOBAL_BUCKET)
    if glob_nets:
        glob_nets.sort(key=lambda nr: nr.name.encode("utf-8"))
        for sub in split_nets_into_cdc_chunks(
            glob_nets,
            min_raw_bytes=min_raw_bytes,
            avg_raw_bytes=avg_raw_bytes,
            max_raw_bytes=max_raw_bytes,
        ):
            out.append((_SPATIAL_GLOBAL_BUCKET, sub))

    return out


def _encode_chunk_from_ctx(ctx: dict[str, Any], cno: int) -> tuple[BuiltNetRouteChunk, int, dict[str, int]]:
    sbucket, slice_nets = ctx["grouped"][cno]
    chunk_via_stats = new_via_filter_stats()
    raw_bytes, seg_cnt, via_exc_cnt, via_tot, bbox_um, lmask = encode_net_route_chunk_raw(
        slice_nets,
        ctx["default_via_by_layer_pair"],
        metal_layers=ctx["metal_layers"],
        ndr_name_by_id=ctx["ndr_name_by_id"],
        via_masters=ctx["via_masters"],
        taper_widths_um=ctx["taper_widths_um"],
        scale_to_um=ctx["scale_to_um"],
        layer_default_widths_um=ctx["layer_default_widths_um"],
        ndr_rules=ctx["ndr_rules"],
        via_filter_stats_out=chunk_via_stats,
        _precomputed_via_lookup=ctx["precomputed_via_lookup"],
        _precomputed_width_tables=ctx["precomputed_width_tables"],
    )
    codec = ctx["codec"]
    comp = _compress_payload(raw_bytes, codec, lzma_preset=ctx["lzma_preset"])
    framed = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_CHUNK, comp, codec=codec)
    digest = sha256(framed).hexdigest()
    tmask8, tmask16 = _compute_chunk_tile_masks(
        slice_nets, die_bbox_um=ctx["die_bbox_um"], scale_to_um=ctx["scale_to_um"]
    )
    n_bloom_b64: str | None = None
    p_bloom_b64: str | None = None
    if ctx["chunk_order"] == "spatial":
        n_bloom_b64, p_bloom_b64 = _build_chunk_blooms(slice_nets)
    return (
        BuiltNetRouteChunk(
            chunk_no=cno,
            sha256=digest,
            framed_bytes=framed,
            raw_byte_length=len(raw_bytes),
            codec=codec,
            net_count=len(slice_nets),
            seg_count=seg_cnt,
            via_exception_count=via_exc_cnt,
            first_net=slice_nets[0].name,
            last_net=slice_nets[-1].name,
            bbox_um=bbox_um,
            layer_mask=lmask,
            tile_mask=tmask8,
            tile_mask_16=tmask16,
            spatial_bucket=sbucket,
            net_bloom_b64=n_bloom_b64,
            prefix_bloom_b64=p_bloom_b64,
        ),
        via_tot,
        chunk_via_stats,
    )


def _fork_encode_chunk_worker(cno: int) -> tuple[BuiltNetRouteChunk, int, dict[str, int]]:
    return _encode_chunk_from_ctx(_FORK_ENCODE_CTX, cno)


def build_net_route_pack_artifacts(
    *,
    fp_ver: str,
    design_name: str,
    die_bbox_um: tuple[float, float, float, float],
    dbu_per_micron: float,
    coord_gcd_dbu: int,
    metal_layers: Sequence[str],
    layer_default_widths_um: Sequence[float],
    ndr_rules: Sequence[NetRouteNdrRule],
    taper_widths_um: Sequence[float],
    via_masters: Sequence[str],
    default_via_by_layer_pair: dict[DefaultViaMapKey, int],
    nets: Iterable[RawNetRoute],
    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"] = "def",
    design_stage: str | None = None,
    includes_clock_nets: bool = False,
    codec: Literal["raw", "zlib", "lzma"] = "zlib",
    chunk_order: Literal["name", "spatial"] = "spatial",
    lzma_preset: int = 6,
    cdc_min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    cdc_avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    cdc_max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
    compress_workers: int | None = None,
    via_resolution_stats: dict[str, int] | None = None,
) -> BuiltNetRoutePack:
    """Build canonical CDC-chunked `DAFPNET1` v1 index + framed chunk artifacts."""
    scale_to_um = coord_gcd_dbu / dbu_per_micron
    net_list = list(nets)
    if chunk_order == "spatial":
        grouped_with_bucket = split_nets_into_spatial_cdc_chunks(
            net_list,
            die_bbox_um=die_bbox_um,
            scale_to_um=scale_to_um,
            min_raw_bytes=cdc_min_raw_bytes,
            avg_raw_bytes=cdc_avg_raw_bytes,
            max_raw_bytes=cdc_max_raw_bytes,
        )
    else:
        net_list.sort(key=lambda nr: nr.name.encode("utf-8"))
        grouped_with_bucket = [
            (None, grp)
            for grp in split_nets_into_cdc_chunks(
                net_list,
                min_raw_bytes=cdc_min_raw_bytes,
                avg_raw_bytes=cdc_avg_raw_bytes,
                max_raw_bytes=cdc_max_raw_bytes,
            )
        ]

    # Compute global scalar totals
    h_total = 0
    v_total = 0
    d_total = 0
    raw_via_total = 0
    ndr_net_total = 0
    taper_total = 0
    wirelen_q = 0.0
    for net in net_list:
        h_total += len(net.h_segs)
        v_total += len(net.v_segs)
        d_total += len(net.diag_segs)
        raw_via_total += len(net.vias)
        if net.ndr_id > 0:
            ndr_net_total += 1
        for _, _, _, lq, tw in net.h_segs:
            wirelen_q += lq
            if tw >= 0:
                taper_total += 1
        for _, _, _, lq, tw in net.v_segs:
            wirelen_q += lq
            if tw >= 0:
                taper_total += 1
        for _, x0, y0, x1, y1, tw in net.diag_segs:
            wirelen_q += math.hypot(x1 - x0, y1 - y0)
            if tw >= 0:
                taper_total += 1

    ndr_name_by_id = {r.id: r.name for r in ndr_rules}
    precomputed_via_lookup = _prepare_default_via_lookup(default_via_by_layer_pair)
    precomputed_width_tables: tuple[Sequence[float], dict[int, tuple[int, ...]], Sequence[float]] | None = None
    if precomputed_via_lookup[1]:
        dw_tbl, ndr_rank_tbl, _ = _build_width_lookup_tables(
            metal_layers=metal_layers,
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
        )
        precomputed_width_tables = (dw_tbl, ndr_rank_tbl, [_f32_round5(w) for w in taper_widths_um])

    encode_ctx = {
        "grouped": grouped_with_bucket,
        "default_via_by_layer_pair": default_via_by_layer_pair,
        "metal_layers": metal_layers,
        "ndr_name_by_id": ndr_name_by_id,
        "via_masters": via_masters,
        "taper_widths_um": taper_widths_um,
        "scale_to_um": scale_to_um,
        "layer_default_widths_um": layer_default_widths_um,
        "ndr_rules": ndr_rules,
        "precomputed_via_lookup": precomputed_via_lookup,
        "precomputed_width_tables": precomputed_width_tables,
        "codec": codec,
        "lzma_preset": lzma_preset,
        "die_bbox_um": die_bbox_um,
        "chunk_order": chunk_order,
    }

    built_chunks: list[BuiltNetRouteChunk] = []
    via_total = 0
    via_exc_total = 0
    via_filter_stats = new_via_filter_stats()
    eff_workers = (
        max(1, int(compress_workers))
        if compress_workers is not None
        else min(16, max(2, os.cpu_count() or 4))
    )
    n_chunks = len(grouped_with_bucket)
    use_fork = (
        n_chunks >= 4
        and (h_total + v_total + d_total >= 20_000 or raw_via_total >= 10_000)
        and eff_workers > 1
        and _can_use_fork_pool()
    )
    if use_fork:
        _FORK_ENCODE_CTX.clear()
        _FORK_ENCODE_CTX.update(encode_ctx)
        try:
            mp_ctx = multiprocessing.get_context("fork")
            n_proc = min(eff_workers, n_chunks)
            csize = max(1, n_chunks // (n_proc * 4))
            with mp_ctx.Pool(processes=n_proc) as pool:
                results = pool.map(_fork_encode_chunk_worker, range(n_chunks), chunksize=csize)
        finally:
            _FORK_ENCODE_CTX.clear()
    elif n_chunks >= 4 and eff_workers > 1:
        with ThreadPoolExecutor(max_workers=min(eff_workers, n_chunks)) as pool:
            results = list(pool.map(lambda cno: _encode_chunk_from_ctx(encode_ctx, cno), range(n_chunks)))
    else:
        results = [_encode_chunk_from_ctx(encode_ctx, cno) for cno in range(n_chunks)]

    for ck, vtot, ck_stats in results:
        built_chunks.append(ck)
        via_total += vtot
        via_exc_total += ck.via_exception_count
        for sk in VIA_FILTER_STAT_KEYS:
            via_filter_stats[sk] += ck_stats[sk]

    if via_filter_stats["total"] > 0:
        logger.info("%s", format_via_filter_log(via_filter_stats))

    chunk_refs = [
        NetRouteChunkRef(
            chunk_no=c.chunk_no,
            sha256=c.sha256,
            byte_length=len(c.framed_bytes),
            raw_byte_length=c.raw_byte_length,
            codec=c.codec,
            net_count=c.net_count,
            seg_count=c.seg_count,
            via_exception_count=c.via_exception_count,
            first_net=c.first_net,
            last_net=c.last_net,
            bbox_um=c.bbox_um,
            layer_mask=c.layer_mask,
            tile_mask_hex=f"{c.tile_mask:016x}" if c.tile_mask else None,
            tile_mask_16_hex=f"{c.tile_mask_16:064x}" if c.tile_mask_16 else None,
            spatial_bucket=c.spatial_bucket,
            net_bloom_b64=c.net_bloom_b64,
            prefix_bloom_b64=c.prefix_bloom_b64,
        )
        for c in built_chunks
    ]

    # Deterministic pack_id from chunk SHA chain + metadata
    pid_hasher = sha256()
    pid_hasher.update(fp_ver.encode("utf-8"))
    pid_hasher.update(b"\0")
    pid_hasher.update((design_stage or "").encode("utf-8"))
    for c in built_chunks:
        pid_hasher.update(bytes.fromhex(c.sha256))
    pack_id = f"net-{pid_hasher.hexdigest()[:16]}"

    default_via_str = {
        _format_default_via_key(k): vm
        for k, vm in sorted(default_via_by_layer_pair.items(), key=lambda kv: _default_via_key_sort_key(kv[0]))
    }

    index = NetRoutePackIndex(
        pack_id=pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        source_tool=source_tool,
        includes_clock_nets=includes_clock_nets,
        die_bbox_um=die_bbox_um,
        dbu_per_micron=dbu_per_micron,
        coord_gcd_dbu=max(1, int(coord_gcd_dbu)),
        metal_layers=list(metal_layers),
        layer_default_widths_um=[round(float(w), 5) for w in layer_default_widths_um],
        ndr_rules=list(ndr_rules),
        taper_widths_um=[round(float(w), 5) for w in taper_widths_um],
        via_masters=list(via_masters),
        default_via_by_layer_pair=default_via_str,
        chunk_order=chunk_order,
        chunks=chunk_refs,
        totals=NetRoutePackTotals(
            net_count=len(net_list),
            segment_count=h_total + v_total + d_total,
            h_segment_count=h_total,
            v_segment_count=v_total,
            diag_segment_count=d_total,
            via_total_count=via_total,
            via_exception_count=via_exc_total,
            ndr_net_count=ndr_net_total,
            taper_exception_count=taper_total,
            chunk_count=len(built_chunks),
            compressed_chunk_bytes=sum(len(c.framed_bytes) for c in built_chunks),
            uncompressed_chunk_bytes=sum(c.raw_byte_length for c in built_chunks),
            total_wirelength_um=round(wirelen_q * scale_to_um, 2),
        ),
    )

    index_json = index.model_dump_json().encode("utf-8")
    # Index uses zlib for fast decode everywhere (typically 5-80 KiB)
    index_body = zlib.compress(index_json, level=6)
    index_bytes = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_INDEX, index_body, codec="zlib")
    index_sha = sha256(index_bytes).hexdigest()

    return BuiltNetRoutePack(
        index=index,
        index_bytes=index_bytes,
        index_sha256=index_sha,
        chunks=built_chunks,
        via_resolution_stats=dict(via_resolution_stats) if via_resolution_stats is not None else None,
        via_filter_stats=via_filter_stats,
    )


# ── Compact Flat-Array Shard Calibration & Pack Builder (Zero Parent Tuple Graph) ────


_FORK_SHARD_CALIB_CTX: dict[str, Any] = {}
_FORK_SHARD_ENCODE_CTX: dict[str, Any] = {}


def _unpack_shard_net(
    shard: Any,
    idx: int,
    *,
    layer_remap: tuple[int, ...],
    layer_is_identity: bool,
    ndr_remap: tuple[int, ...],
    taper_remap: tuple[int, ...],
    taper_is_identity: bool,
    need_resort: bool,
    via_ctx_map: dict[tuple[int, int, int], tuple[tuple[int, int, int], ...]],
) -> RawNetRoute:
    """Reconstruct one canonical `RawNetRoute` on demand from a compact flat-array worker shard."""
    n0 = 0 if idx == 0 else shard.name_ends[idx - 1]
    n1 = shard.name_ends[idx]
    name = shard.names_blob[n0:n1].decode("utf-8")
    ndr_id = ndr_remap[shard.ndr_ids[idx]]

    h0 = 0 if idx == 0 else shard.h_ends[idx - 1]
    h1 = shard.h_ends[idx]
    h_arr = shard.h_arr
    if h0 == h1:
        h_segs: list[tuple[int, int, int, int, int]] = []
    elif layer_is_identity and taper_is_identity:
        h_segs = [
            (h_arr[k], h_arr[k + 1], h_arr[k + 2], h_arr[k + 3], h_arr[k + 4])
            for k in range(h0 * 5, h1 * 5, 5)
        ]
    else:
        h_segs = [
            (
                layer_remap[h_arr[k]],
                h_arr[k + 1],
                h_arr[k + 2],
                h_arr[k + 3],
                taper_remap[h_arr[k + 4]] if h_arr[k + 4] >= 0 else -1,
            )
            for k in range(h0 * 5, h1 * 5, 5)
        ]
        if need_resort:
            h_segs.sort()

    v0 = 0 if idx == 0 else shard.v_ends[idx - 1]
    v1 = shard.v_ends[idx]
    v_arr = shard.v_arr
    if v0 == v1:
        v_segs: list[tuple[int, int, int, int, int]] = []
    elif layer_is_identity and taper_is_identity:
        v_segs = [
            (v_arr[k], v_arr[k + 1], v_arr[k + 2], v_arr[k + 3], v_arr[k + 4])
            for k in range(v0 * 5, v1 * 5, 5)
        ]
    else:
        v_segs = [
            (
                layer_remap[v_arr[k]],
                v_arr[k + 1],
                v_arr[k + 2],
                v_arr[k + 3],
                taper_remap[v_arr[k + 4]] if v_arr[k + 4] >= 0 else -1,
            )
            for k in range(v0 * 5, v1 * 5, 5)
        ]
        if need_resort:
            v_segs.sort()

    d0 = 0 if idx == 0 else shard.d_ends[idx - 1]
    d1 = shard.d_ends[idx]
    d_arr = shard.d_arr
    if d0 == d1:
        d_segs: list[tuple[int, int, int, int, int, int]] = []
    elif layer_is_identity and taper_is_identity:
        d_segs = [
            (d_arr[k], d_arr[k + 1], d_arr[k + 2], d_arr[k + 3], d_arr[k + 4], d_arr[k + 5])
            for k in range(d0 * 6, d1 * 6, 6)
        ]
    else:
        d_segs = [
            (
                layer_remap[d_arr[k]],
                d_arr[k + 1],
                d_arr[k + 2],
                d_arr[k + 3],
                d_arr[k + 4],
                taper_remap[d_arr[k + 5]] if d_arr[k + 5] >= 0 else -1,
            )
            for k in range(d0 * 6, d1 * 6, 6)
        ]
        if need_resort:
            d_segs.sort()

    va0 = 0 if idx == 0 else shard.via_ends[idx - 1]
    va1 = shard.via_ends[idx]
    via_arr = shard.via_arr
    if va0 == va1:
        canon_vias: list[tuple[int, int, int, int, int]] = []
    else:
        vias_set: set[tuple[int, int, int, int, int]] = set()
        vias_add = vias_set.add
        for k in range(va0 * 5, va1 * 5, 5):
            entries = via_ctx_map[(via_arr[k], via_arr[k + 3], via_arr[k + 4])]
            vx = via_arr[k + 1]
            vy = via_arr[k + 2]
            for fl, tl, vid in entries:
                vias_add((fl, tl, vx, vy, vid))
        canon_vias = sorted(vias_set)

    return RawNetRoute(
        name=name,
        ndr_id=ndr_id,
        h_segs=h_segs,
        v_segs=v_segs,
        diag_segs=d_segs,
        vias=canon_vias,
    )


def _calibrate_shard_slice_from_ctx(
    ctx: dict[str, Any],
    task: tuple[int, int, int],
) -> tuple[int, int, int, dict[tuple[int, int], dict[int, int]], dict[tuple[int, int, str, str], dict[int, int]], array]:
    wid, start_idx, end_idx = task
    shard = ctx["shards"][wid]
    remap = ctx["remaps"][wid]
    layer_remap, layer_is_identity, ndr_remap, taper_remap, taper_is_identity, need_resort, via_ctx_map = remap
    batch_size = 2048
    any_pair_freq: dict[tuple[int, int], dict[int, int]] = {}
    junc_freq: dict[tuple[int, int, str, str], dict[int, int]] = {}
    dedup_via_counts = array("I")
    enable_wc = ctx["enable_width_classes"]
    default_widths = ctx["default_widths"]
    ndr_rank_by_id = ctx["ndr_rank_by_id"]
    taper_widths_f32 = ctx["taper_widths_f32"]

    for b0 in range(start_idx, end_idx, batch_size):
        b1 = min(end_idx, b0 + batch_size)
        batch_nets: list[RawNetRoute] = []
        for idx in range(b0, b1):
            nr = _unpack_shard_net(
                shard,
                idx,
                layer_remap=layer_remap,
                layer_is_identity=layer_is_identity,
                ndr_remap=ndr_remap,
                taper_remap=taper_remap,
                taper_is_identity=taper_is_identity,
                need_resort=need_resort,
                via_ctx_map=via_ctx_map,
            )
            dedup_via_counts.append(len(nr.vias))
            if nr.vias:
                batch_nets.append(nr)
        if not batch_nets:
            continue
        p_any, p_junc = _calibrate_slice(
            batch_nets,
            0,
            len(batch_nets),
            enable_width_classes=enable_wc,
            default_widths=default_widths,
            ndr_rank_by_id=ndr_rank_by_id,
            taper_widths_f32=taper_widths_f32,
        )
        for k, d in p_any.items():
            dst = any_pair_freq.setdefault(k, {})
            for vm, cnt in d.items():
                dst[vm] = dst.get(vm, 0) + cnt
        for k, d in p_junc.items():
            dst = junc_freq.setdefault(k, {})
            for vm, cnt in d.items():
                dst[vm] = dst.get(vm, 0) + cnt

    return wid, start_idx, end_idx, any_pair_freq, junc_freq, dedup_via_counts


def _fork_calibrate_shard_slice_worker(
    task: tuple[int, int, int],
) -> tuple[int, int, int, dict[tuple[int, int], dict[int, int]], dict[tuple[int, int, str, str], dict[int, int]], array]:
    return _calibrate_shard_slice_from_ctx(_FORK_SHARD_CALIB_CTX, task)


def calibrate_default_via_map_from_shards(
    shards: Sequence[Any],
    remaps: Sequence[tuple[tuple[int, ...], bool, tuple[int, ...], tuple[int, ...], bool, bool, dict[tuple[int, int, int], tuple[tuple[int, int, int], ...]]]],
    *,
    fallback_pair_freq: dict[tuple[int, int], Counter[int]] | None = None,
    metal_layers: Sequence[str] | None = None,
    layer_default_widths_um: Sequence[float] | None = None,
    ndr_rules: Sequence[NetRouteNdrRule] | None = None,
    taper_widths_um: Sequence[float] | None = None,
    min_width_override_count: int = 2,
    workers: int | None = None,
) -> tuple[dict[DefaultViaMapKey, int], list[array]]:
    """Parallel shard-backed equivalent of `calibrate_default_via_map` returning `(default_via_map, dedup_via_counts_per_shard)`."""
    enable_width_classes = bool(
        (layer_default_widths_um and (ndr_rules or taper_widths_um))
        or (ndr_rules and any(r.layer_widths_um or r.default_width_um for r in ndr_rules))
        or taper_widths_um
    )
    default_widths: list[float] = []
    ndr_rank_by_id: dict[int, tuple[int, ...]] = {}
    taper_widths_f32: list[float] = []
    if enable_width_classes:
        default_widths, ndr_rank_by_id, _ = _build_width_lookup_tables(
            metal_layers=metal_layers or (),
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
        )
        taper_widths_f32 = [_f32_round5(w) for w in (taper_widths_um or ())]

    total_nets = sum(len(sh.ndr_ids) for sh in shards)
    eff_workers = (
        max(1, int(workers))
        if workers is not None
        else min(16, max(2, os.cpu_count() or 4))
    )
    # Slice shards into balanced tasks
    target_slice = max(4_000, total_nets // max(1, eff_workers * 2))
    tasks: list[tuple[int, int, int]] = []
    for wid, sh in enumerate(shards):
        n_sh = len(sh.ndr_ids)
        if n_sh == 0:
            continue
        for s0 in range(0, n_sh, target_slice):
            tasks.append((wid, s0, min(n_sh, s0 + target_slice)))

    ctx = {
        "shards": shards,
        "remaps": remaps,
        "enable_width_classes": enable_width_classes,
        "default_widths": default_widths,
        "ndr_rank_by_id": ndr_rank_by_id,
        "taper_widths_f32": taper_widths_f32,
    }
    if len(tasks) >= 2 and total_nets >= 10_000 and eff_workers > 1 and _can_use_fork_pool():
        _FORK_SHARD_CALIB_CTX.clear()
        _FORK_SHARD_CALIB_CTX.update(ctx)
        try:
            mp_ctx = multiprocessing.get_context("fork")
            with mp_ctx.Pool(processes=min(eff_workers, len(tasks))) as pool:
                parts = pool.map(_fork_calibrate_shard_slice_worker, tasks)
        finally:
            _FORK_SHARD_CALIB_CTX.clear()
    else:
        parts = [_calibrate_shard_slice_from_ctx(ctx, t) for t in tasks]

    any_pair_freq: dict[tuple[int, int], dict[int, int]] = {}
    junc_freq: dict[tuple[int, int, str, str], dict[int, int]] = {}
    dedup_via_counts_by_shard: list[array] = [array("I") for _ in shards]
    # Parts arrive in exact `(wid, start_idx)` order
    for wid, _s0, _s1, p_any, p_junc, p_vcounts in parts:
        dedup_via_counts_by_shard[wid].extend(p_vcounts)
        for k, d in p_any.items():
            dst = any_pair_freq.setdefault(k, {})
            for vm, cnt in d.items():
                dst[vm] = dst.get(vm, 0) + cnt
        for k, d in p_junc.items():
            dst = junc_freq.setdefault(k, {})
            for vm, cnt in d.items():
                dst[vm] = dst.get(vm, 0) + cnt

    default_via_map = _fold_calibration_frequencies(
        any_pair_freq=any_pair_freq,
        junc_freq=junc_freq,
        fallback_pair_freq=fallback_pair_freq,
        enable_width_classes=enable_width_classes,
        min_width_override_count=min_width_override_count,
    )
    return default_via_map, dedup_via_counts_by_shard


def _split_meta_into_cdc_chunks(
    sorted_items: Sequence[tuple[bytes, int, int, int]],
    *,
    min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
) -> list[list[tuple[int, int]]]:
    """Identical FastCDC cut logic to `split_nets_into_cdc_chunks`, operating purely on `(name_utf8, est_bytes, wid, local_idx)`."""
    if not sorted_items:
        return []
    chunks: list[list[tuple[int, int]]] = []
    cur: list[tuple[int, int]] = []
    cur_bytes = 0
    for name_b, est, wid, lidx in sorted_items:
        if cur and cur_bytes + est > max_raw_bytes:
            chunks.append(cur)
            cur = []
            cur_bytes = 0
        cur.append((wid, lidx))
        cur_bytes += est
        if _should_cut_cdc(
            name_b,
            est,
            cur_bytes,
            min_raw_bytes=min_raw_bytes,
            avg_raw_bytes=avg_raw_bytes,
            max_raw_bytes=max_raw_bytes,
        ):
            chunks.append(cur)
            cur = []
            cur_bytes = 0
    if cur:
        chunks.append(cur)
    return chunks


def _encode_shard_chunk_from_ctx(ctx: dict[str, Any], cno: int) -> tuple[BuiltNetRouteChunk, int, dict[str, int]]:
    sbucket, net_refs = ctx["chunk_plan"][cno]
    shards = ctx["shards"]
    remaps = ctx["remaps"]
    slice_nets: list[RawNetRoute] = []
    for wid, lidx in net_refs:
        layer_remap, layer_is_identity, ndr_remap, taper_remap, taper_is_identity, need_resort, via_ctx_map = remaps[wid]
        slice_nets.append(
            _unpack_shard_net(
                shards[wid],
                lidx,
                layer_remap=layer_remap,
                layer_is_identity=layer_is_identity,
                ndr_remap=ndr_remap,
                taper_remap=taper_remap,
                taper_is_identity=taper_is_identity,
                need_resort=need_resort,
                via_ctx_map=via_ctx_map,
            )
        )
    chunk_via_stats = new_via_filter_stats()
    raw_bytes, seg_cnt, via_exc_cnt, via_tot, bbox_um, lmask = encode_net_route_chunk_raw(
        slice_nets,
        ctx["default_via_by_layer_pair"],
        metal_layers=ctx["metal_layers"],
        ndr_name_by_id=ctx["ndr_name_by_id"],
        via_masters=ctx["via_masters"],
        taper_widths_um=ctx["taper_widths_um"],
        scale_to_um=ctx["scale_to_um"],
        layer_default_widths_um=ctx["layer_default_widths_um"],
        ndr_rules=ctx["ndr_rules"],
        via_filter_stats_out=chunk_via_stats,
        _precomputed_via_lookup=ctx["precomputed_via_lookup"],
        _precomputed_width_tables=ctx["precomputed_width_tables"],
    )
    codec = ctx["codec"]
    comp = _compress_payload(raw_bytes, codec, lzma_preset=ctx["lzma_preset"])
    framed = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_CHUNK, comp, codec=codec)
    digest = sha256(framed).hexdigest()
    tmask8, tmask16 = _compute_chunk_tile_masks(
        slice_nets, die_bbox_um=ctx["die_bbox_um"], scale_to_um=ctx["scale_to_um"]
    )
    n_bloom_b64: str | None = None
    p_bloom_b64: str | None = None
    if ctx["chunk_order"] == "spatial":
        n_bloom_b64, p_bloom_b64 = _build_chunk_blooms(slice_nets)
    return (
        BuiltNetRouteChunk(
            chunk_no=cno,
            sha256=digest,
            framed_bytes=framed,
            raw_byte_length=len(raw_bytes),
            codec=codec,
            net_count=len(slice_nets),
            seg_count=seg_cnt,
            via_exception_count=via_exc_cnt,
            first_net=slice_nets[0].name,
            last_net=slice_nets[-1].name,
            bbox_um=bbox_um,
            layer_mask=lmask,
            tile_mask=tmask8,
            tile_mask_16=tmask16,
            spatial_bucket=sbucket,
            net_bloom_b64=n_bloom_b64,
            prefix_bloom_b64=p_bloom_b64,
        ),
        via_tot,
        chunk_via_stats,
    )


def _fork_encode_shard_chunk_worker(cno: int) -> tuple[BuiltNetRouteChunk, int, dict[str, int]]:
    return _encode_shard_chunk_from_ctx(_FORK_SHARD_ENCODE_CTX, cno)


def build_net_route_pack_from_shards(
    *,
    fp_ver: str,
    design_name: str,
    die_bbox_um: tuple[float, float, float, float],
    dbu_per_micron: float,
    coord_gcd_dbu: int,
    metal_layers: Sequence[str],
    layer_default_widths_um: Sequence[float],
    ndr_rules: Sequence[NetRouteNdrRule],
    taper_widths_um: Sequence[float],
    via_masters: Sequence[str],
    default_via_by_layer_pair: dict[DefaultViaMapKey, int],
    shards: Sequence[Any],
    remaps: Sequence[tuple[tuple[int, ...], bool, tuple[int, ...], tuple[int, ...], bool, bool, dict[tuple[int, int, int], tuple[tuple[int, int, int], ...]]]],
    dedup_via_counts_by_shard: Sequence[array],
    source_tool: Literal["def", "icc2", "fc", "innovus", "mixed"] = "def",
    design_stage: str | None = None,
    includes_clock_nets: bool = False,
    codec: Literal["raw", "zlib", "lzma"] = "zlib",
    chunk_order: Literal["name", "spatial"] = "spatial",
    lzma_preset: int = 6,
    cdc_min_raw_bytes: int = DEFAULT_CDC_MIN_RAW_BYTES,
    cdc_avg_raw_bytes: int = DEFAULT_CDC_AVG_RAW_BYTES,
    cdc_max_raw_bytes: int = DEFAULT_CDC_MAX_RAW_BYTES,
    compress_workers: int | None = None,
    via_resolution_stats: dict[str, int] | None = None,
) -> BuiltNetRoutePack:
    """Build bit-for-bit identical `DAFPNET1` v1 pack directly from compact worker shards (no giant parent tuple graph)."""
    scale_to_um = coord_gcd_dbu / dbu_per_micron

    h_total = 0
    v_total = 0
    d_total = 0
    raw_via_total = 0
    ndr_net_total = 0
    taper_total = 0
    wirelen_q = 0.0
    total_nets = 0

    by_bucket: dict[int, list[tuple[bytes, int, int, int]]] = {}
    all_meta: list[tuple[bytes, int, int, int]] = []

    for wid, sh in enumerate(shards):
        n_sh = len(sh.ndr_ids)
        if n_sh == 0:
            continue
        total_nets += n_sh
        h_total += sh.h_ends[-1]
        v_total += sh.v_ends[-1]
        d_total += sh.d_ends[-1]
        ndr_net_total += sh.ndr_net_total
        taper_total += sh.taper_total
        wirelen_q += sh.wirelen_q
        vcounts = dedup_via_counts_by_shard[wid]
        names_blob = sh.names_blob
        name_ends = sh.name_ends
        h_ends = sh.h_ends
        v_ends = sh.v_ends
        d_ends = sh.d_ends
        buckets = sh.buckets

        prev_n = 0
        prev_h = 0
        prev_v = 0
        prev_d = 0
        if chunk_order == "spatial":
            for idx in range(n_sh):
                n1 = name_ends[idx]
                name_b = names_blob[prev_n:n1]
                prev_n = n1
                h1 = h_ends[idx]
                nh = h1 - prev_h
                prev_h = h1
                v1 = v_ends[idx]
                nv = v1 - prev_v
                prev_v = v1
                d1 = d_ends[idx]
                nd = d1 - prev_d
                prev_d = d1
                nva = vcounts[idx]
                raw_via_total += nva
                nlen = len(name_b) if name_b.isascii() else len(name_b.decode("utf-8"))
                est = 16 + (64 if nlen > 64 else nlen) + 8 * (nh + nv) + 14 * nd + 2 * nva
                b = buckets[idx]
                lst = by_bucket.get(b)
                if lst is None:
                    by_bucket[b] = [(name_b, est, wid, idx)]
                else:
                    lst.append((name_b, est, wid, idx))
        else:
            for idx in range(n_sh):
                n1 = name_ends[idx]
                name_b = names_blob[prev_n:n1]
                prev_n = n1
                h1 = h_ends[idx]
                nh = h1 - prev_h
                prev_h = h1
                v1 = v_ends[idx]
                nv = v1 - prev_v
                prev_v = v1
                d1 = d_ends[idx]
                nd = d1 - prev_d
                prev_d = d1
                nva = vcounts[idx]
                raw_via_total += nva
                nlen = len(name_b) if name_b.isascii() else len(name_b.decode("utf-8"))
                est = 16 + (64 if nlen > 64 else nlen) + 8 * (nh + nv) + 14 * nd + 2 * nva
                all_meta.append((name_b, est, wid, idx))

    chunk_plan: list[tuple[int | None, list[tuple[int, int]]]] = []
    if chunk_order == "spatial":
        pending_items: list[tuple[bytes, int, int, int]] = []
        pending_bytes = 0
        pending_bucket = 0

        def _flush_pending_meta() -> None:
            nonlocal pending_items, pending_bytes
            if not pending_items:
                return
            pending_items.sort(key=lambda it: it[0])
            for sub in _split_meta_into_cdc_chunks(
                pending_items,
                min_raw_bytes=cdc_min_raw_bytes,
                avg_raw_bytes=cdc_avg_raw_bytes,
                max_raw_bytes=cdc_max_raw_bytes,
            ):
                chunk_plan.append((pending_bucket, sub))
            pending_items = []
            pending_bytes = 0

        for b in sorted(k for k in by_bucket if k < _SPATIAL_GLOBAL_BUCKET):
            b_items = by_bucket[b]
            b_est = sum(it[1] for it in b_items)
            if b_est >= cdc_min_raw_bytes:
                _flush_pending_meta()
                b_items.sort(key=lambda it: it[0])
                for sub in _split_meta_into_cdc_chunks(
                    b_items,
                    min_raw_bytes=cdc_min_raw_bytes,
                    avg_raw_bytes=cdc_avg_raw_bytes,
                    max_raw_bytes=cdc_max_raw_bytes,
                ):
                    chunk_plan.append((b, sub))
            else:
                if pending_items and pending_bytes + b_est > cdc_avg_raw_bytes:
                    _flush_pending_meta()
                if not pending_items:
                    pending_bucket = b
                pending_items.extend(b_items)
                pending_bytes += b_est
        _flush_pending_meta()

        glob_items = by_bucket.get(_SPATIAL_GLOBAL_BUCKET)
        if glob_items:
            glob_items.sort(key=lambda it: it[0])
            for sub in _split_meta_into_cdc_chunks(
                glob_items,
                min_raw_bytes=cdc_min_raw_bytes,
                avg_raw_bytes=cdc_avg_raw_bytes,
                max_raw_bytes=cdc_max_raw_bytes,
            ):
                chunk_plan.append((_SPATIAL_GLOBAL_BUCKET, sub))
    else:
        all_meta.sort(key=lambda it: it[0])
        for sub in _split_meta_into_cdc_chunks(
            all_meta,
            min_raw_bytes=cdc_min_raw_bytes,
            avg_raw_bytes=cdc_avg_raw_bytes,
            max_raw_bytes=cdc_max_raw_bytes,
        ):
            chunk_plan.append((None, sub))

    ndr_name_by_id = {r.id: r.name for r in ndr_rules}
    precomputed_via_lookup = _prepare_default_via_lookup(default_via_by_layer_pair)
    precomputed_width_tables: tuple[Sequence[float], dict[int, tuple[int, ...]], Sequence[float]] | None = None
    if precomputed_via_lookup[1]:
        dw_tbl, ndr_rank_tbl, _ = _build_width_lookup_tables(
            metal_layers=metal_layers,
            layer_default_widths_um=layer_default_widths_um,
            ndr_rules=ndr_rules,
        )
        precomputed_width_tables = (dw_tbl, ndr_rank_tbl, [_f32_round5(w) for w in taper_widths_um])

    encode_ctx = {
        "shards": shards,
        "remaps": remaps,
        "chunk_plan": chunk_plan,
        "default_via_by_layer_pair": default_via_by_layer_pair,
        "metal_layers": metal_layers,
        "ndr_name_by_id": ndr_name_by_id,
        "via_masters": via_masters,
        "taper_widths_um": taper_widths_um,
        "scale_to_um": scale_to_um,
        "layer_default_widths_um": layer_default_widths_um,
        "ndr_rules": ndr_rules,
        "precomputed_via_lookup": precomputed_via_lookup,
        "precomputed_width_tables": precomputed_width_tables,
        "codec": codec,
        "lzma_preset": lzma_preset,
        "die_bbox_um": die_bbox_um,
        "chunk_order": chunk_order,
    }

    built_chunks: list[BuiltNetRouteChunk] = []
    via_total = 0
    via_exc_total = 0
    via_filter_stats = new_via_filter_stats()
    eff_workers = (
        max(1, int(compress_workers))
        if compress_workers is not None
        else min(16, max(2, os.cpu_count() or 4))
    )
    n_chunks = len(chunk_plan)
    use_fork = (
        n_chunks >= 4
        and (h_total + v_total + d_total >= 20_000 or raw_via_total >= 10_000)
        and eff_workers > 1
        and _can_use_fork_pool()
    )
    if use_fork:
        _FORK_SHARD_ENCODE_CTX.clear()
        _FORK_SHARD_ENCODE_CTX.update(encode_ctx)
        try:
            mp_ctx = multiprocessing.get_context("fork")
            n_proc = min(eff_workers, n_chunks)
            csize = max(1, n_chunks // (n_proc * 4))
            with mp_ctx.Pool(processes=n_proc) as pool:
                results = pool.map(_fork_encode_shard_chunk_worker, range(n_chunks), chunksize=csize)
        finally:
            _FORK_SHARD_ENCODE_CTX.clear()
    elif n_chunks >= 4 and eff_workers > 1:
        with ThreadPoolExecutor(max_workers=min(eff_workers, n_chunks)) as pool:
            results = list(pool.map(lambda cno: _encode_shard_chunk_from_ctx(encode_ctx, cno), range(n_chunks)))
    else:
        results = [_encode_shard_chunk_from_ctx(encode_ctx, cno) for cno in range(n_chunks)]

    for ck, vtot, ck_stats in results:
        built_chunks.append(ck)
        via_total += vtot
        via_exc_total += ck.via_exception_count
        for sk in VIA_FILTER_STAT_KEYS:
            via_filter_stats[sk] += ck_stats[sk]

    if via_filter_stats["total"] > 0:
        logger.info("%s", format_via_filter_log(via_filter_stats))

    chunk_refs = [
        NetRouteChunkRef(
            chunk_no=c.chunk_no,
            sha256=c.sha256,
            byte_length=len(c.framed_bytes),
            raw_byte_length=c.raw_byte_length,
            codec=c.codec,
            net_count=c.net_count,
            seg_count=c.seg_count,
            via_exception_count=c.via_exception_count,
            first_net=c.first_net,
            last_net=c.last_net,
            bbox_um=c.bbox_um,
            layer_mask=c.layer_mask,
            tile_mask_hex=f"{c.tile_mask:016x}" if c.tile_mask else None,
            tile_mask_16_hex=f"{c.tile_mask_16:064x}" if c.tile_mask_16 else None,
            spatial_bucket=c.spatial_bucket,
            net_bloom_b64=c.net_bloom_b64,
            prefix_bloom_b64=c.prefix_bloom_b64,
        )
        for c in built_chunks
    ]

    pid_hasher = sha256()
    pid_hasher.update(fp_ver.encode("utf-8"))
    pid_hasher.update(b"\0")
    pid_hasher.update((design_stage or "").encode("utf-8"))
    for c in built_chunks:
        pid_hasher.update(bytes.fromhex(c.sha256))
    pack_id = f"net-{pid_hasher.hexdigest()[:16]}"

    default_via_str = {
        _format_default_via_key(k): vm
        for k, vm in sorted(default_via_by_layer_pair.items(), key=lambda kv: _default_via_key_sort_key(kv[0]))
    }

    index = NetRoutePackIndex(
        pack_id=pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=design_name,
        source_tool=source_tool,
        includes_clock_nets=includes_clock_nets,
        die_bbox_um=die_bbox_um,
        dbu_per_micron=dbu_per_micron,
        coord_gcd_dbu=max(1, int(coord_gcd_dbu)),
        metal_layers=list(metal_layers),
        layer_default_widths_um=[round(float(w), 5) for w in layer_default_widths_um],
        ndr_rules=list(ndr_rules),
        taper_widths_um=[round(float(w), 5) for w in taper_widths_um],
        via_masters=list(via_masters),
        default_via_by_layer_pair=default_via_str,
        chunk_order=chunk_order,
        chunks=chunk_refs,
        totals=NetRoutePackTotals(
            net_count=total_nets,
            segment_count=h_total + v_total + d_total,
            h_segment_count=h_total,
            v_segment_count=v_total,
            diag_segment_count=d_total,
            via_total_count=via_total,
            via_exception_count=via_exc_total,
            ndr_net_count=ndr_net_total,
            taper_exception_count=taper_total,
            chunk_count=len(built_chunks),
            compressed_chunk_bytes=sum(len(c.framed_bytes) for c in built_chunks),
            uncompressed_chunk_bytes=sum(c.raw_byte_length for c in built_chunks),
            total_wirelength_um=round(wirelen_q * scale_to_um, 2),
        ),
    )

    index_json = index.model_dump_json().encode("utf-8")
    index_body = zlib.compress(index_json, level=6)
    index_bytes = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_INDEX, index_body, codec="zlib")
    index_sha = sha256(index_bytes).hexdigest()

    return BuiltNetRoutePack(
        index=index,
        index_bytes=index_bytes,
        index_sha256=index_sha,
        chunks=built_chunks,
        via_resolution_stats=dict(via_resolution_stats) if via_resolution_stats is not None else None,
        via_filter_stats=via_filter_stats,
    )


# ── Index-Guided Chunk Selection & Fast ECO Diff ─────────────────────────────


def select_chunks_for_nets(index: NetRoutePackIndex, net_names: Iterable[str]) -> list[NetRouteChunkRef]:
    """Select ONLY chunks that can contain any of `net_names` (binary search for name-order, Bloom+range for spatial)."""
    chunks = index.chunks
    if not chunks:
        return []
    targets = [(nm, nm.encode("utf-8"), tuple(p.encode("utf-8") for p in _extract_hier_prefixes(nm))) for nm in net_names if nm]
    if not targets:
        return []
    if index.chunk_order != "spatial":
        last_keys = [c.last_net.encode("utf-8") for c in chunks]
        picked: set[int] = set()
        for _, nb, _ in targets:
            idx = bisect_left(last_keys, nb)
            if idx < len(chunks) and chunks[idx].first_net.encode("utf-8") <= nb <= last_keys[idx]:
                picked.add(idx)
        return [chunks[i] for i in sorted(picked)]

    out: list[NetRouteChunkRef] = []
    for ck in chunks:
        f_b = ck.first_net.encode("utf-8")
        l_b = ck.last_net.encode("utf-8")
        n_bits: bytes | None = None
        p_bits: bytes | None = None
        matched = False
        for _, nb, pfxs in targets:
            if nb < f_b or nb > l_b:
                continue
            if ck.net_bloom_b64:
                if n_bits is None:
                    n_bits = base64.b64decode(ck.net_bloom_b64)
                if not _bloom_may_contain_net(n_bits, nb):
                    continue
            if pfxs and ck.prefix_bloom_b64:
                if p_bits is None:
                    p_bits = base64.b64decode(ck.prefix_bloom_b64)
                if not all(_bloom_may_contain_prefix(p_bits, pb) for pb in pfxs):
                    continue
            matched = True
            break
        if matched:
            out.append(ck)
    return out


def select_chunks_for_prefix(index: NetRoutePackIndex, prefix: str) -> list[NetRouteChunkRef]:
    """Return ONLY chunks that can contain nets starting with `prefix` (0% false negative)."""
    chunks = index.chunks
    if not chunks or not prefix:
        return list(chunks)
    p_b = prefix.encode("utf-8")
    hi_b = p_b + b"\xff\xff\xff\xff"
    if index.chunk_order != "spatial":
        last_keys = [c.last_net.encode("utf-8") for c in chunks]
        first_keys = [c.first_net.encode("utf-8") for c in chunks]
        lo_idx = bisect_left(last_keys, p_b)
        hi_idx = bisect_right(first_keys, hi_b)
        return chunks[lo_idx:hi_idx]

    # Leading `/`-terminated prefixes inside `prefix` MUST appear in chunk's prefix_bloom (0% false negative)
    req_pfxs = tuple(p.encode("utf-8") for p in _extract_hier_prefixes(prefix))
    out: list[NetRouteChunkRef] = []
    for ck in chunks:
        if ck.last_net.encode("utf-8") < p_b or ck.first_net.encode("utf-8") > hi_b:
            continue
        if req_pfxs and ck.prefix_bloom_b64:
            p_bits = base64.b64decode(ck.prefix_bloom_b64)
            if not all(_bloom_may_contain_prefix(p_bits, pb) for pb in req_pfxs):
                continue
        out.append(ck)
    return out


def select_chunks_for_bbox(
    index: NetRoutePackIndex,
    bbox_um: tuple[float, float, float, float],
    *,
    layer_indices: set[int] | None = None,
) -> list[NetRouteChunkRef]:
    """Return ONLY chunks whose bounding box, 16x16 (or 8x8) spatial tile mask, and layer mask overlap the viewport."""
    bx0, by0, bx1, by1 = bbox_um
    lmask = 0
    if layer_indices is not None:
        for li in layer_indices:
            lmask |= 1 << li
    q_tile_mask_8 = _bbox_tile_mask(index.die_bbox_um, bbox_um)
    q_tile_mask_16 = _bbox_tile_mask_16(index.die_bbox_um, bbox_um)
    local_out: list[NetRouteChunkRef] = []
    global_out: list[NetRouteChunkRef] = []
    for ck in index.chunks:
        if layer_indices is not None and (ck.layer_mask & lmask) == 0:
            continue
        cx0, cy0, cx1, cy1 = ck.bbox_um
        if cx1 < bx0 or cx0 > bx1 or cy1 < by0 or cy0 > by1:
            continue
        if ck.tile_mask_16_hex:
            try:
                if (int(ck.tile_mask_16_hex, 16) & q_tile_mask_16) == 0:
                    continue
            except ValueError:
                pass
        elif ck.tile_mask_hex:
            try:
                if (int(ck.tile_mask_hex, 16) & q_tile_mask_8) == 0:
                    continue
            except ValueError:
                pass
        if ck.spatial_bucket == _SPATIAL_GLOBAL_BUCKET:
            global_out.append(ck)
        else:
            local_out.append(ck)
    # Local spatial chunks first so dense zoomed regions prioritize local wiring over global buses
    return local_out + global_out


def diff_net_route_indices(
    index_a: NetRoutePackIndex,
    index_b: NetRoutePackIndex,
) -> tuple[list[str], list[NetRouteChunkRef], list[NetRouteChunkRef]]:
    """Compare two versions' manifests by SHA-256 in O(C) without reading unchanged chunks from storage.

    Returns `(unchanged_sha256s, changed_chunks_in_a, changed_chunks_in_b)`.
    """
    set_a = {c.sha256 for c in index_a.chunks}
    set_b = {c.sha256 for c in index_b.chunks}
    unchanged = sorted(set_a & set_b)
    only_a = [c for c in index_a.chunks if c.sha256 not in set_b]
    only_b = [c for c in index_b.chunks if c.sha256 not in set_a]
    return unchanged, only_a, only_b


def _net_geometry_signature(net: DecodedNetRoute) -> tuple[Any, ...]:
    return (
        net.ndr_name,
        tuple((s.layer_idx, s.x0_um, s.y0_um, s.x1_um, s.y1_um, s.width_um) for s in net.segments),
        tuple((v.from_layer_idx, v.to_layer_idx, v.x_um, v.y_um, v.via_master) for v in net.vias),
    )


def diff_net_routes_from_chunks(
    index_a: NetRoutePackIndex,
    chunk_bytes_a: dict[str, bytes],
    index_b: NetRoutePackIndex,
    chunk_bytes_b: dict[str, bytes],
    *,
    max_changed_nets: int = 500,
    include_geometry: bool = False,
) -> dict[str, Any]:
    """Compute exact net-level ECO routing diff by decoding ONLY chunks whose SHA-256 differs."""
    unchanged_shas, only_a, only_b = diff_net_route_indices(index_a, index_b)

    nets_a: dict[str, DecodedNetRoute] = {}
    for cref in only_a:
        raw = chunk_bytes_a.get(cref.sha256)
        if raw is None:
            raise DomainError(f"Missing chunk {cref.sha256} for base version.", code="net_route_chunk_missing", status_code=404)
        for nr in decode_net_route_chunk(raw, index_a, include_vias=True):
            nets_a[nr.name] = nr

    nets_b: dict[str, DecodedNetRoute] = {}
    for cref in only_b:
        raw = chunk_bytes_b.get(cref.sha256)
        if raw is None:
            raise DomainError(f"Missing chunk {cref.sha256} for target version.", code="net_route_chunk_missing", status_code=404)
        for nr in decode_net_route_chunk(raw, index_b, include_vias=True):
            nets_b[nr.name] = nr

    all_names = sorted(set(nets_a.keys()) | set(nets_b.keys()))
    added: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    modified: list[dict[str, Any]] = []
    identical_in_diff_chunks = 0
    total_added = 0
    total_removed = 0
    total_modified = 0

    def _serialize_net(nr: DecodedNetRoute) -> dict[str, Any]:
        return {
            "ndr_name": nr.ndr_name,
            "segment_count": len(nr.segments),
            "via_count": len(nr.vias),
            "segments": [
                {
                    "layer": s.layer,
                    "x0": s.x0_um,
                    "y0": s.y0_um,
                    "x1": s.x1_um,
                    "y1": s.y1_um,
                    "width": s.width_um,
                    "o": s.orientation,
                }
                for s in nr.segments
            ],
            "vias": [
                {
                    "master": v.via_master,
                    "from_layer": v.from_layer,
                    "to_layer": v.to_layer,
                    "x": v.x_um,
                    "y": v.y_um,
                    "implicit": v.implicit,
                }
                for v in nr.vias
            ],
        }

    for name in all_names:
        na = nets_a.get(name)
        nb = nets_b.get(name)
        if na is None and nb is not None:
            total_added += 1
            if len(added) < max_changed_nets:
                item: dict[str, Any] = {"net_name": name, "after_segments": len(nb.segments), "after_vias": len(nb.vias)}
                if include_geometry:
                    item["after"] = _serialize_net(nb)
                added.append(item)
        elif nb is None and na is not None:
            total_removed += 1
            if len(removed) < max_changed_nets:
                item = {"net_name": name, "before_segments": len(na.segments), "before_vias": len(na.vias)}
                if include_geometry:
                    item["before"] = _serialize_net(na)
                removed.append(item)
        elif na is not None and nb is not None:
            if _net_geometry_signature(na) == _net_geometry_signature(nb):
                identical_in_diff_chunks += 1
                continue
            total_modified += 1
            if len(modified) < max_changed_nets:
                item = {
                    "net_name": name,
                    "before_segments": len(na.segments),
                    "after_segments": len(nb.segments),
                    "before_vias": len(na.vias),
                    "after_vias": len(nb.vias),
                }
                if include_geometry:
                    item["before"] = _serialize_net(na)
                    item["after"] = _serialize_net(nb)
                modified.append(item)

    return {
        "base_fp_ver": index_a.fp_ver,
        "target_fp_ver": index_b.fp_ver,
        "chunks_total_base": len(index_a.chunks),
        "chunks_total_target": len(index_b.chunks),
        "chunks_unchanged_skipped": len(unchanged_shas),
        "chunks_decoded_base": len(only_a),
        "chunks_decoded_target": len(only_b),
        "dedup_ratio_pct": round(
            100.0 * len(unchanged_shas) / max(1, len(index_b.chunks)),
            2,
        ),
        "summary": {
            "added_nets": total_added,
            "removed_nets": total_removed,
            "modified_nets": total_modified,
            "unchanged_nets_in_dirty_chunks": identical_in_diff_chunks,
        },
        "added": added,
        "removed": removed,
        "modified": modified,
    }
