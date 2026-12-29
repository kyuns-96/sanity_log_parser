"""Data models, framing, batching, and pack assembly for `DAFPNET1` v1 Data-Route Packs."""
from __future__ import annotations

import base64
from collections import Counter
from dataclasses import dataclass, field
from hashlib import blake2b, sha256
import json
import logging
import struct
from typing import Any, Literal, Sequence

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from common.binary_codec import (
    BinaryCodecError,
    CODEC_LZMA,
    CODEC_ZLIB,
    compress_xz_deterministic,
    compress_zlib_deterministic as _compress_zlib_deterministic,
    decompress_zlib_or_lzma_bounded,
)
from ._pack_common import is_printable_ascii as _is_printable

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
NET_ROUTE_RENDER_BIN_MAGIC = b"DAFPNRB1"
NET_ROUTE_RENDER_BIN_HEADER = struct.Struct("<8sIIIIIIII")
NET_ROUTE_RENDER_FLAG_TRUNCATED = 1
NET_ROUTE_RENDER_FLAG_PREBUCKETED = 2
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
NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE = 3
NET_ROUTE_ARTIFACT_TYPE_DIGEST = 4
_NET_ROUTE_VALID_ARTIFACT_TYPES = (
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE,
    NET_ROUTE_ARTIFACT_TYPE_DIGEST,
)

NET_ROUTE_TOMB_MAGIC = b"TOMB"
NET_ROUTE_TOMB_VERSION = 1
NET_ROUTE_DIGEST_MAGIC = b"NETD"
NET_ROUTE_DIGEST_VERSION = 1

NET_ROUTE_MAX_OVERLAY_DEPTH = 4
NET_ROUTE_L0_PROMOTE_RATIO = 0.65
NET_ROUTE_LEAF_REANCHOR_RATIO = 0.08
NET_ROUTE_CHECKPOINT_MAX_RATIO = 0.35

NET_ROUTE_CODEC_RAW = 0
NET_ROUTE_CODEC_ZLIB = 1
NET_ROUTE_CODEC_LZMA = 2

DEFAULT_CDC_MIN_RAW_BYTES = 64 * 1024
DEFAULT_CDC_AVG_RAW_BYTES = 256 * 1024
DEFAULT_CDC_MAX_RAW_BYTES = 1024 * 1024

MAX_NET_ROUTE_ARTIFACT_BYTES = 16 * 1024 * 1024  # 16 MiB
MAX_NET_ROUTE_BODY_BYTES = MAX_NET_ROUTE_ARTIFACT_BYTES - NET_ROUTE_PACK_HEADER_SIZE
MAX_NET_ROUTE_INDEX_RAW_BYTES = 32 * 1024 * 1024
MAX_NET_ROUTE_CHUNK_RAW_BYTES = 16 * 1024 * 1024
MAX_NET_ROUTE_BATCH_BYTES = 15 * 1024 * 1024  # Safe under 16 MiB upload limit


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
    tile_mask_hex: str | None = Field(default=None, max_length=16)
    tile_mask_16_hex: str | None = Field(default=None, max_length=64)
    spatial_bucket: int | None = Field(default=None, ge=0, le=512)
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


class NetRouteOverlayRef(BaseModel):
    """Bounded-depth ECO overlay metadata pointing to an immutable parent index & 1-bit tombstone bitset."""

    model_config = ConfigDict(extra="forbid")
    parent_index_sha256: str = Field(pattern="^[0-9a-f]{64}$")
    base_index_sha256: str = Field(pattern="^[0-9a-f]{64}$")
    depth: int = Field(ge=1, le=16)
    ancestor_layer_net_counts: list[int] = Field(min_length=1, max_length=16)
    tombstone_sha256: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")
    tombstone_byte_length: int = Field(default=0, ge=0, le=MAX_NET_ROUTE_ARTIFACT_BYTES)
    own_net_count: int = Field(ge=0)
    unchanged_net_count: int = Field(ge=0, default=0)
    modified_net_count: int = Field(ge=0, default=0)
    added_net_count: int = Field(ge=0, default=0)
    deleted_net_count: int = Field(ge=0, default=0)
    parent_fp_ver: str | None = Field(default=None, max_length=160)

    @model_validator(mode="after")
    def _validate_overlay(self) -> "NetRouteOverlayRef":
        if len(self.ancestor_layer_net_counts) != self.depth:
            raise ValueError("ancestor_layer_net_counts length must equal overlay depth.")
        if any(c < 0 for c in self.ancestor_layer_net_counts):
            raise ValueError("ancestor_layer_net_counts entries must be non-negative.")
        if self.tombstone_sha256 is not None and self.tombstone_byte_length <= NET_ROUTE_PACK_HEADER_SIZE:
            raise ValueError("tombstone_byte_length must exceed frame header size when tombstone_sha256 is set.")
        if self.parent_fp_ver is not None and not _is_printable(self.parent_fp_ver):
            raise ValueError("parent_fp_ver must be printable.")
        return self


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
    default_via_by_layer_pair: dict[str, int] = Field(default_factory=dict)
    chunk_order: Literal["name", "spatial"] = "name"
    chunks: list[NetRouteChunkRef] = Field(default_factory=list, max_length=100_000)
    totals: NetRoutePackTotals
    overlay: NetRouteOverlayRef | None = None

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
        chunk_net_sum = 0
        for idx, ck in enumerate(self.chunks):
            if ck.chunk_no != idx:
                raise ValueError(f"chunks[{idx}].chunk_no must equal {idx}.")
            chunk_net_sum += ck.net_count
            first_b = ck.first_net.encode("utf-8")
            last_b = ck.last_net.encode("utf-8")
            if first_b > last_b:
                raise ValueError(f"chunks[{idx}] first_net > last_net.")
            if self.chunk_order == "name" and prev_last is not None and first_b <= prev_last:
                raise ValueError(f"chunks[{idx}] is not strictly sorted after chunks[{idx - 1}].")
            prev_last = last_b
        if self.overlay is not None and self.overlay.own_net_count != chunk_net_sum:
            raise ValueError("overlay.own_net_count must equal sum of chunk net_counts.")
        return self


# ── Raw & Decoded Data Containers ────────────────────────────────────────────


@dataclass
class RawNetRoute:
    """One DEF net's canonicalized route data in quantized DBU grid units."""
    name: str
    ndr_id: int = 0
    h_segs: list[tuple[int, int, int, int, int]] = field(default_factory=list)
    v_segs: list[tuple[int, int, int, int, int]] = field(default_factory=list)
    diag_segs: list[tuple[int, int, int, int, int, int]] = field(default_factory=list)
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
    tombstone_sha256: str | None = None
    tombstone_bytes: bytes | None = None
    digest_shards: tuple[tuple[str, bytes, int], ...] = ()
    overlay_stats: dict[str, Any] | None = None

    @property
    def total_bytes(self) -> int:
        t_len = len(self.tombstone_bytes) if self.tombstone_bytes else 0
        return len(self.index_bytes) + t_len + sum(len(c.framed_bytes) for c in self.chunks)


@dataclass(frozen=True)
class DecodedTombstoneLayer:
    """One ancestor layer's 1-bit tombstone mask inside a `TOMB` v1 artifact."""

    net_count: int
    dead_count: int
    mode: int  # 0 = ALL_ALIVE, 1 = BITSET, 2 = ALL_DEAD
    bitset: bytes | None = None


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
        return _compress_zlib_deterministic(raw, level=6)
    if codec == "lzma":
        dict_size = min(1 << 20, max(65_536, 1 << max(16, (len(raw) - 1).bit_length()))) if raw else 65_536
        return compress_xz_deterministic(raw, preset=lzma_preset, dict_size=dict_size)
    raise ValueError(f"Unsupported codec: {codec}")


def _decompress_payload(body: bytes, codec_code: int, *, max_bytes: int) -> bytes:
    if codec_code == NET_ROUTE_CODEC_RAW:
        if len(body) > max_bytes:
            raise DomainError("DAFPNET1 payload exceeds maximum raw byte limit.", code="invalid_net_route_pack", status_code=422)
        return body
    if codec_code in (NET_ROUTE_CODEC_ZLIB, NET_ROUTE_CODEC_LZMA):
        bc_codec = CODEC_ZLIB if codec_code == NET_ROUTE_CODEC_ZLIB else CODEC_LZMA
        try:
            return decompress_zlib_or_lzma_bounded(bc_codec, body, max_bytes)
        except BinaryCodecError as exc:
            raise DomainError(f"DAFPNET1 compressed stream is corrupt or exceeds size limit: {exc}", code="invalid_net_route_pack", status_code=422) from exc
    raise DomainError(f"Unsupported DAFPNET1 codec {codec_code}.", code="invalid_net_route_pack", status_code=422)


def pack_net_route_frame(artifact_type: int, body: bytes, *, codec: Literal["raw", "zlib", "lzma"] = "lzma") -> bytes:
    if artifact_type not in _NET_ROUTE_VALID_ARTIFACT_TYPES:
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
    if atype not in _NET_ROUTE_VALID_ARTIFACT_TYPES:
        raise DomainError(f"Invalid DAFPNET1 artifact_type {atype}.", code="invalid_net_route_pack", status_code=422)
    if codec_code not in (NET_ROUTE_CODEC_RAW, NET_ROUTE_CODEC_ZLIB, NET_ROUTE_CODEC_LZMA):
        raise DomainError(f"Unsupported DAFPNET1 codec {codec_code}.", code="invalid_net_route_pack", status_code=422)
    if body_len != len(raw) - NET_ROUTE_PACK_HEADER_SIZE:
        raise DomainError("DAFPNET1 body length mismatch.", code="invalid_net_route_pack", status_code=422)
    return version, atype, codec_code, raw[NET_ROUTE_PACK_HEADER_SIZE:]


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


def decompress_net_route_chunk_raw(framed_bytes: bytes) -> bytes:
    """Validate and decompress a framed `DAFPNET1` chunk artifact into raw `NETC` bytes."""
    _, atype, codec_code, body = unpack_net_route_frame(framed_bytes)
    if atype != NET_ROUTE_ARTIFACT_TYPE_CHUNK:
        raise DomainError("Expected DAFPNET1 chunk artifact.", code="invalid_net_route_pack", status_code=422)
    return _decompress_payload(body, codec_code, max_bytes=MAX_NET_ROUTE_CHUNK_RAW_BYTES)


def decode_net_route_tombstone_artifact(raw: bytes) -> list[DecodedTombstoneLayer]:
    """Validate and decode a `DAFPNET1` type=3 (`TOMB` v1) per-ancestor-layer 1-bit tombstone artifact."""
    _, atype, codec_code, body = unpack_net_route_frame(raw)
    if atype != NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE:
        raise DomainError("Expected DAFPNET1 tombstone artifact.", code="invalid_net_route_pack", status_code=422)
    payload = _decompress_payload(body, codec_code, max_bytes=MAX_NET_ROUTE_CHUNK_RAW_BYTES)
    if len(payload) < 8 or payload[:4] != NET_ROUTE_TOMB_MAGIC:
        raise DomainError("Corrupt TOMB tombstone header.", code="invalid_net_route_pack", status_code=422)
    ver, num_layers = struct.unpack_from("<HH", payload, 4)
    if ver != NET_ROUTE_TOMB_VERSION or num_layers > 16:
        raise DomainError(f"Unsupported TOMB version={ver} layers={num_layers}.", code="invalid_net_route_pack", status_code=422)
    pos = 8
    out: list[DecodedTombstoneLayer] = []
    for _ in range(num_layers):
        if pos + 9 > len(payload):
            raise DomainError("Truncated TOMB layer header.", code="invalid_net_route_pack", status_code=422)
        n_cnt, d_cnt, mode = struct.unpack_from("<IIB", payload, pos)
        pos += 9
        if mode == 0:
            if d_cnt != 0:
                raise DomainError("Invalid TOMB ALL_ALIVE dead_count.", code="invalid_net_route_pack", status_code=422)
            out.append(DecodedTombstoneLayer(net_count=n_cnt, dead_count=0, mode=0, bitset=None))
        elif mode == 2:
            if d_cnt != n_cnt:
                raise DomainError("Invalid TOMB ALL_DEAD dead_count.", code="invalid_net_route_pack", status_code=422)
            out.append(DecodedTombstoneLayer(net_count=n_cnt, dead_count=d_cnt, mode=2, bitset=None))
        elif mode == 1:
            bs_len = (n_cnt + 7) // 8
            if pos + bs_len > len(payload):
                raise DomainError("Truncated TOMB bitset bytes.", code="invalid_net_route_pack", status_code=422)
            bs = bytes(payload[pos : pos + bs_len])
            pos += bs_len
            out.append(DecodedTombstoneLayer(net_count=n_cnt, dead_count=d_cnt, mode=1, bitset=bs))
        else:
            raise DomainError(f"Unknown TOMB mode {mode}.", code="invalid_net_route_pack", status_code=422)
    if pos != len(payload):
        raise DomainError("Trailing bytes in TOMB tombstone payload.", code="invalid_net_route_pack", status_code=422)
    return out


def validate_net_route_digest_artifact(raw: bytes) -> int:
    """Quick structural validation of a `DAFPNET1` type=4 (`NETD` v1) digest shard; returns entry count."""
    _, atype, codec_code, body = unpack_net_route_frame(raw)
    if atype != NET_ROUTE_ARTIFACT_TYPE_DIGEST:
        raise DomainError("Expected DAFPNET1 digest artifact.", code="invalid_net_route_pack", status_code=422)
    payload = _decompress_payload(body, codec_code, max_bytes=MAX_NET_ROUTE_INDEX_RAW_BYTES)
    if len(payload) < 12 or payload[:4] != NET_ROUTE_DIGEST_MAGIC:
        raise DomainError("Corrupt NETD digest header.", code="invalid_net_route_pack", status_code=422)
    ver, _res, count = struct.unpack_from("<HHI", payload, 4)
    if ver != NET_ROUTE_DIGEST_VERSION:
        raise DomainError(f"Unsupported NETD digest version {ver}.", code="invalid_net_route_pack", status_code=422)
    return int(count)


def chunk_flat_offsets(index: NetRoutePackIndex) -> list[int]:
    """Return prefix-sum flat net offsets (`len == len(index.chunks)`) for 1-bit tombstone indexing."""
    offsets: list[int] = []
    acc = 0
    for ck in index.chunks:
        offsets.append(acc)
        acc += ck.net_count
    return offsets


def bitset_or_bytes(a: bytes | None, b: bytes | None) -> bytes | None:
    """Fast C-level bitwise OR of two equal-length tombstone bitsets."""
    if a is None:
        return b
    if b is None:
        return a
    n = max(len(a), len(b))
    ia = int.from_bytes(a, "little")
    ib = int.from_bytes(b, "little")
    return (ia | ib).to_bytes(n, "little")


def bitset_slice_all_dead(bitset: bytes | None, bit_offset: int, count: int) -> bool:
    """Return True iff every bit in `[bit_offset, bit_offset + count)` is 1."""
    if bitset is None or count <= 0:
        return False
    end = bit_offset + count
    if ((end - 1) >> 3) >= len(bitset):
        return False
    start_b = bit_offset >> 3
    end_b = (end - 1) >> 3
    if start_b == end_b:
        mask = ((1 << count) - 1) << (bit_offset & 7)
        return (bitset[start_b] & mask) == mask
    first_mask = (0xFF << (bit_offset & 7)) & 0xFF
    if (bitset[start_b] & first_mask) != first_mask:
        return False
    last_bits = ((end - 1) & 7) + 1
    last_mask = (1 << last_bits) - 1
    if (bitset[end_b] & last_mask) != last_mask:
        return False
    for bi in range(start_b + 1, end_b):
        if bitset[bi] != 0xFF:
            return False
    return True


def bitset_slice_any_set(bitset: bytes | None, bit_offset: int, count: int) -> bool:
    """Return True iff at least one bit in `[bit_offset, bit_offset + count)` is 1."""
    if bitset is None or count <= 0:
        return False
    blen = len(bitset)
    start_b = bit_offset >> 3
    if start_b >= blen:
        return False
    end = min(bit_offset + count, blen * 8)
    if end <= bit_offset:
        return False
    end_b = (end - 1) >> 3
    if start_b == end_b:
        mask = ((1 << (end - bit_offset)) - 1) << (bit_offset & 7)
        return (bitset[start_b] & mask) != 0
    first_mask = (0xFF << (bit_offset & 7)) & 0xFF
    if (bitset[start_b] & first_mask) != 0:
        return True
    last_bits = ((end - 1) & 7) + 1
    last_mask = (1 << last_bits) - 1
    if (bitset[end_b] & last_mask) != 0:
        return True
    for bi in range(start_b + 1, end_b):
        if bitset[bi] != 0:
            return True
    return False


def combine_overlay_tombstones(
    chain_indices: Sequence[NetRoutePackIndex],
    tomb_by_sha: dict[str, list[DecodedTombstoneLayer]],
) -> list[tuple[bool, bytes | None]]:
    """Compute effective `(all_dead, skip_bitset)` for every layer `0..d` in an overlay chain `[L0, ..., Ld]`."""
    n_layers = len(chain_indices)
    out: list[tuple[bool, bytes | None]] = [(False, None)] * n_layers
    for k in range(n_layers - 1):
        all_dead = False
        combined_bs: bytes | None = None
        for j in range(k + 1, n_layers):
            ov = chain_indices[j].overlay
            if ov is None or not ov.tombstone_sha256:
                continue
            layers = tomb_by_sha.get(ov.tombstone_sha256)
            if not layers or k >= len(layers):
                continue
            tl = layers[k]
            if tl.mode == 2:
                all_dead = True
                combined_bs = None
                break
            if tl.mode == 1 and tl.bitset is not None:
                combined_bs = bitset_or_bytes(combined_bs, tl.bitset)
        out[k] = (all_dead, combined_bs)
    return out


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


# ── Default Via Map, Width Classes & Finalize Helpers ────────────────────────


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
    """Return a zero-initialized condition-breakdown counter dict."""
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


def _bbox_tile_mask_grid(
    die_bbox_um: tuple[float, float, float, float],
    bbox_um: tuple[float, float, float, float],
    grid: int,
) -> int:
    """Compute `grid x grid` spatial tile occupancy bitmask of `bbox_um` inside `die_bbox_um`."""
    dx0, dy0, dx1, dy1 = die_bbox_um
    dw = dx1 - dx0
    dh = dy1 - dy0
    if dw <= 0.0 or dh <= 0.0:
        return (1 << (grid * grid)) - 1
    bx0, by0, bx1, by1 = bbox_um
    inv_w = float(grid) / dw
    inv_h = float(grid) / dh
    hi = grid - 1
    tx0 = max(0, min(hi, int((bx0 - dx0) * inv_w)))
    tx1 = max(0, min(hi, int((bx1 - dx0) * inv_w)))
    ty0 = max(0, min(hi, int((by0 - dy0) * inv_h)))
    ty1 = max(0, min(hi, int((by1 - dy0) * inv_h)))
    if tx1 < tx0:
        tx0, tx1 = tx1, tx0
    if ty1 < ty0:
        ty0, ty1 = ty1, ty0
    row_bits = ((1 << (tx1 - tx0 + 1)) - 1) << tx0
    mask = 0
    for ty in range(ty0, ty1 + 1):
        mask |= row_bits << (ty * grid)
    return mask


def _bbox_tile_mask(
    die_bbox_um: tuple[float, float, float, float],
    bbox_um: tuple[float, float, float, float],
) -> int:
    return _bbox_tile_mask_grid(die_bbox_um, bbox_um, 8)


def _bbox_tile_mask_16(
    die_bbox_um: tuple[float, float, float, float],
    bbox_um: tuple[float, float, float, float],
) -> int:
    return _bbox_tile_mask_grid(die_bbox_um, bbox_um, 16)


def finalize_net_route_pack(
    *,
    fp_ver: str,
    design_stage: str | None,
    design_name: str,
    source_tool: str,
    includes_clock_nets: bool,
    die_bbox_um: tuple[float, float, float, float],
    dbu_per_micron: float,
    coord_gcd_dbu: int,
    metal_layers: Sequence[str],
    layer_default_widths_um: Sequence[float],
    ndr_rules: Sequence[NetRouteNdrRule],
    taper_widths_um: Sequence[float],
    via_masters: Sequence[str],
    default_via_by_layer_pair: dict[Any, int],
    chunk_order: Literal["name", "spatial"],
    built_chunks: list[BuiltNetRouteChunk],
    net_count: int,
    h_total: int,
    v_total: int,
    d_total: int,
    via_total: int,
    via_exc_total: int,
    ndr_net_total: int,
    taper_total: int,
    total_wirelength_um: float,
    via_resolution_stats: dict[str, int] | None,
    via_filter_stats: dict[str, int],
    overlay: NetRouteOverlayRef | None = None,
    tombstone_bytes: bytes | None = None,
    digest_shards: Sequence[tuple[str, bytes, int]] = (),
    overlay_stats: dict[str, Any] | None = None,
) -> BuiltNetRoutePack:
    """Assemble deterministic `pack_id`, `NetRoutePackIndex`, zlib index frame, and `BuiltNetRoutePack`."""
    if via_filter_stats.get("total", 0) > 0:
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
    if overlay is not None:
        pid_hasher.update(b"\0ov:")
        pid_hasher.update(bytes.fromhex(overlay.parent_index_sha256))
        if overlay.tombstone_sha256:
            pid_hasher.update(bytes.fromhex(overlay.tombstone_sha256))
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
        source_tool=source_tool,  # type: ignore[arg-type]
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
            net_count=net_count,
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
            total_wirelength_um=total_wirelength_um,
        ),
        overlay=overlay,
    )

    index_json = index.model_dump_json().encode("utf-8")
    index_body = _compress_zlib_deterministic(index_json, level=6)
    index_bytes = pack_net_route_frame(NET_ROUTE_ARTIFACT_TYPE_INDEX, index_body, codec="zlib")
    index_sha = sha256(index_bytes).hexdigest()

    return BuiltNetRoutePack(
        index=index,
        index_bytes=index_bytes,
        index_sha256=index_sha,
        chunks=built_chunks,
        via_resolution_stats=dict(via_resolution_stats) if via_resolution_stats is not None else None,
        via_filter_stats=via_filter_stats,
        tombstone_sha256=overlay.tombstone_sha256 if overlay is not None else None,
        tombstone_bytes=tombstone_bytes if (overlay is not None and overlay.tombstone_sha256) else None,
        digest_shards=tuple((str(sh), bytes(fb), int(cnt)) for sh, fb, cnt in digest_shards),
        overlay_stats=dict(overlay_stats) if overlay_stats is not None else None,
    )
