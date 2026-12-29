"""Shared pure-stdlib binary pack framing, bounded zlib inflation, and varint codecs.

Kept strictly free of database driver (`psycopg`) imports so VWP local CLI environments
can import `common.floorplan` without DB dependencies.
"""
from __future__ import annotations

from dataclasses import dataclass
import gzip
from hashlib import blake2b
import struct
from typing import Any, Sequence, TypeVar
import zlib

from common.area_power.errors import DomainError
from common.area_power.jsonutil import loads
from common.binary_codec import compress_zlib_deterministic
from ._rust_accel import get_rust_accel

PACK_FRAME_HEADER = struct.Struct("<8sHHI")  # magic(8), format_version(u16), artifact_type(u16), body_length(u32)
PACK_FRAME_HEADER_SIZE = PACK_FRAME_HEADER.size  # 16 bytes

_TModel = TypeVar("_TModel")


def quantize_coord_u16(val: float, lo: float, hi: float) -> int:
    """Quantize a floating-point micron coordinate in `[lo, hi]` into `0..65535`."""
    span = hi - lo
    if span <= 1e-9:
        return 0
    q = int(round(((val - lo) / span) * 65535.0))
    return 0 if q < 0 else (65535 if q > 65535 else q)


def dequantize_coord_u16(q: int, lo: float, hi: float) -> float:
    """Dequantize a `0..65535` coordinate back into `[lo, hi]`."""
    return lo + (float(q) / 65535.0) * (hi - lo)


def compress_gzip_deterministic(data: bytes | bytearray | memoryview, level: int = 6) -> bytes:
    """Compress RFC-1952 gzip (`mtime=0`) via Rust static-libz when available for 100% cross-OS bit-exactness."""
    payload = data if isinstance(data, bytes) else bytes(data)
    lvl = 6 if int(level) == -1 else int(level)
    if 0 <= lvl <= 9:
        rs = get_rust_accel()
        if rs is not None and hasattr(rs, "gzip_compress_rs"):
            return bytes(rs.gzip_compress_rs(payload, lvl))
    return gzip.compress(payload, compresslevel=int(level), mtime=0)


def should_cut_cdc_masked(
    key: bytes,
    cur_bytes: int,
    min_bytes: int,
    target_bytes: int,
    max_bytes: int,
    mask_below_target: int = 0x3FF,
    mask_at_target: int = 0xFF,
) -> bool:
    """Content-defined chunk cut predicate using deterministic 64-bit blake2b hash (matches Rust util.rs)."""
    if cur_bytes >= max_bytes:
        return True
    if cur_bytes < min_bytes:
        return False
    h = int.from_bytes(blake2b(key, digest_size=8).digest(), "little")
    mask = mask_below_target if cur_bytes < target_bytes else mask_at_target
    return (h & mask) == 0


def should_cut_cdc_item(
    key: bytes,
    cur_items: int,
    min_items: int,
    target_items: int,
    max_items: int,
) -> bool:
    """Item-count content-defined chunk cut predicate using 64-bit blake2b hash (matches Rust util.rs)."""
    if cur_items >= max_items:
        return True
    if cur_items < min_items:
        return False
    h = int.from_bytes(blake2b(key, digest_size=8).digest(), "little")
    span = max(1, target_items - min_items)
    denom = (4 * span) if cur_items < target_items else span
    thresh = min(0xFFFFFFFFFFFFFFFF, 0xFFFFFFFFFFFFFFFF // denom)
    return h < thresh


def pack_blocks_into_cdc_parts(
    blocks: Sequence[tuple[str, str, bytes]],
    *,
    max_part_body_bytes: int,
    max_parts: int,
    min_bytes: int = 24 * 1024,
    target_bytes: int = 96 * 1024,
) -> tuple[list[tuple[int, int, int]], list[bytes]]:
    """Pack `(group_key, block_key, comp_bytes)` blocks into ECO-stable CDC-boundary part bodies.

    Returns `(block_locations[(part_no, offset, length)], part_bodies[bytes])`.
    """
    if not blocks:
        return [], []
    total_bytes = sum(len(b[2]) for b in blocks)
    if total_bytes // max(1, target_bytes) + 64 > max_parts:
        min_b = max(min_bytes, total_bytes // max(1, max_parts // 2))
    else:
        min_b = min_bytes
    target_b = min(min_b * 4, max_part_body_bytes // 2)
    max_b = min(target_b * 4, max_part_body_bytes)

    part_bufs: list[bytes] = []
    locs: list[tuple[int, int, int]] = []
    cur = bytearray()
    cur_group = ""
    for gkey, bkey, bdata in blocks:
        blen = len(bdata)
        if blen > max_part_body_bytes:
            raise DomainError(
                f"Single pack block ({blen} bytes) exceeds 3.5 MiB part body limit.",
                code="file_too_large",
                status_code=413,
            )
        if cur:
            hit_hard = len(cur) + blen > max_part_body_bytes
            hit_group = gkey != cur_group and (
                len(cur) >= min_b
                or should_cut_cdc_masked(gkey.encode("utf-8"), len(cur), min_b // 4, min_b, max_b, 0x07, 0x01)
            )
            hit_cdc = should_cut_cdc_masked(bkey.encode("utf-8"), len(cur), min_b, target_b, max_b, 0x0F, 0x03)
            if hit_hard or hit_group or hit_cdc:
                part_bufs.append(bytes(cur))
                cur = bytearray()
        cur_group = gkey
        pno = len(part_bufs)
        off = len(cur)
        cur.extend(bdata)
        locs.append((pno, off, blen))
    if cur:
        part_bufs.append(bytes(cur))
    return locs, part_bufs


def compute_lef_seed_sizes_dbu(
    lef_macros: dict[str, dict[str, Any]] | None,
    dbu: float,
    *,
    cap: int = 16_383,
) -> list[tuple[int, int]]:
    """Compute canonical ECO-stable LEF `CLASS CORE` cell sizes in DBU (unrotated + rotated)."""
    if not lef_macros:
        return []
    dims: set[tuple[int, int]] = set()
    for info in lef_macros.values():
        mclass = str(info.get("class") or "CORE").upper()
        if mclass != "CORE":
            continue
        w_um = float(info.get("width") or 0.0)
        h_um = float(info.get("height") or 0.0)
        if w_um <= 0.0 or h_um <= 0.0:
            continue
        w_i = max(1, int(round(w_um * dbu)))
        h_i = max(1, int(round(h_um * dbu)))
        dims.add((w_i, h_i))
        dims.add((h_i, w_i))
    return sorted(dims)[:cap]


def compute_lef_seed_pmk_sizes_um(
    lef_macros: dict[str, dict[str, Any]] | None,
    *,
    cap: int = 65_535,
) -> list[tuple[float, float]]:
    """Compute canonical ECO-stable LEF `CLASS CORE` rounded sizes in um for `DAFPPMK1`."""
    if not lef_macros:
        return []
    dims: set[tuple[float, float]] = set()
    for info in lef_macros.values():
        mclass = str(info.get("class") or "CORE").upper()
        if mclass != "CORE":
            continue
        w_um = float(info.get("width") or 0.0)
        h_um = float(info.get("height") or 0.0)
        if w_um <= 0.0 or h_um <= 0.0:
            continue
        rw = max(0.0001, round(w_um, 4))
        rh = max(0.0001, round(h_um, 4))
        dims.add((rw, rh))
        dims.add((rh, rw))
    return sorted(dims)[:cap]


def is_printable_ascii(value: str) -> bool:
    """Return True when `value` contains no ASCII control characters (0x00..0x1F or 0x7F)."""
    return all(ord(ch) >= 32 and ord(ch) != 127 for ch in value)


def encode_uvarints(values: Sequence[int]) -> bytes:
    """Encode non-negative integers into unsigned LEB128 varint bytes."""
    if not values:
        return b""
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


def encode_svarints(values: Sequence[int]) -> bytes:
    """Encode signed integers into ZigZag LEB128 varint bytes."""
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


def decode_uvarints(
    buf: bytes | bytearray | memoryview,
    pos: int,
    count: int,
    *,
    invalid_code: str = "invalid_net_route_pack",
    label: str = "DAFPNET1 chunk",
) -> tuple[list[int], int]:
    """Decode `count` unsigned LEB128 varints starting at `pos`."""
    data = buf if isinstance(buf, (bytes, bytearray)) else bytes(buf)
    out: list[int] = [0] * count
    n = len(data)
    for i in range(count):
        if pos >= n:
            raise DomainError(f"Truncated uvarint stream in {label}.", code=invalid_code, status_code=422)
        b = data[pos]
        pos += 1
        if b < 0x80:
            out[i] = b
            continue
        val = b & 0x7F
        shift = 7
        while True:
            if pos >= n:
                raise DomainError(f"Truncated uvarint stream in {label}.", code=invalid_code, status_code=422)
            b = data[pos]
            pos += 1
            val |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
            if shift > 63:
                raise DomainError(f"Corrupt uvarint overflow in {label}.", code=invalid_code, status_code=422)
        out[i] = val
    return out, pos


def decode_svarints(
    buf: bytes | bytearray | memoryview,
    pos: int,
    count: int,
    *,
    invalid_code: str = "invalid_net_route_pack",
    label: str = "DAFPNET1 chunk",
) -> tuple[list[int], int]:
    """Decode `count` ZigZag signed LEB128 varints starting at `pos`."""
    data = buf if isinstance(buf, (bytes, bytearray)) else bytes(buf)
    out: list[int] = [0] * count
    n = len(data)
    for i in range(count):
        if pos >= n:
            raise DomainError(f"Truncated svarint stream in {label}.", code=invalid_code, status_code=422)
        b = data[pos]
        pos += 1
        if b < 0x80:
            out[i] = (b >> 1) ^ -(b & 1)
            continue
        u = b & 0x7F
        shift = 7
        while True:
            if pos >= n:
                raise DomainError(f"Truncated svarint stream in {label}.", code=invalid_code, status_code=422)
            b = data[pos]
            pos += 1
            u |= (b & 0x7F) << shift
            if b < 0x80:
                break
            shift += 7
            if shift > 63:
                raise DomainError(f"Corrupt svarint overflow in {label}.", code=invalid_code, status_code=422)
        out[i] = (u >> 1) ^ -(u & 1)
    return out, pos


@dataclass(frozen=True, slots=True)
class PackFrameSpec:
    """Declarative `<8sHHI>` 16-byte binary pack frame and bounded index decoder specification."""

    magic: bytes
    label: str
    max_artifact_bytes: int
    invalid_code: str
    too_large_code: str = "file_too_large"
    default_version: int = 1
    supported_versions: tuple[int, ...] = (1,)
    allowed_artifact_types: tuple[int, ...] = (1, 2)
    index_artifact_type: int = 1
    inflate_overflow_code: str = "file_too_large"
    inflate_overflow_status: int = 413
    require_eof: bool = False

    def pack(self, artifact_type: int, body: bytes, *, format_version: int | None = None) -> bytes:
        if artifact_type not in self.allowed_artifact_types:
            raise ValueError(f"Unsupported {self.label.lower()} artifact_type: {artifact_type}")
        ver = self.default_version if format_version is None else format_version
        if ver not in self.supported_versions:
            raise ValueError(f"Unsupported {self.label.lower()} format_version: {ver}")
        total_len = len(body) + PACK_FRAME_HEADER_SIZE
        if total_len > self.max_artifact_bytes:
            raise DomainError(
                f"{self.label} artifact exceeds 3.5 MiB limit ({total_len} bytes).",
                code=self.too_large_code,
                status_code=413,
            )
        return PACK_FRAME_HEADER.pack(self.magic, ver, artifact_type, len(body)) + body

    def unpack(self, data: bytes) -> tuple[int, int, bytes]:
        if not data or len(data) < PACK_FRAME_HEADER_SIZE:
            raise DomainError(f"{self.label} artifact is truncated.", code=self.invalid_code, status_code=422)
        if len(data) > self.max_artifact_bytes:
            raise DomainError(
                f"{self.label} artifact exceeds 3.5 MiB limit.",
                code=self.too_large_code,
                status_code=413,
            )
        magic, version, artifact_type, body_len = PACK_FRAME_HEADER.unpack_from(data, 0)
        if magic != self.magic:
            raise DomainError(f"Invalid {self.label.lower()} magic header.", code=self.invalid_code, status_code=422)
        if version not in self.supported_versions:
            raise DomainError(
                f"Unsupported {self.label.lower()} format_version={version}.",
                code=self.invalid_code,
                status_code=422,
            )
        if artifact_type not in self.allowed_artifact_types:
            raise DomainError(
                f"Invalid {self.label.lower()} artifact_type={artifact_type}.",
                code=self.invalid_code,
                status_code=422,
            )
        if body_len != len(data) - PACK_FRAME_HEADER_SIZE:
            raise DomainError(
                f"{self.label} body_length header mismatch.",
                code=self.invalid_code,
                status_code=422,
            )
        return version, artifact_type, data[PACK_FRAME_HEADER_SIZE:]

    def bounded_inflate(self, compressed: bytes, max_bytes: int) -> bytes:
        dobj = zlib.decompressobj()
        try:
            out = dobj.decompress(compressed, max_bytes + 1)
        except zlib.error as exc:
            raise DomainError(f"{self.label} zlib stream is corrupt.", code=self.invalid_code, status_code=422) from exc
        if len(out) > max_bytes or dobj.unconsumed_tail:
            raise DomainError(
                f"{self.label} compressed payload exceeds safety limit.",
                code=self.inflate_overflow_code,
                status_code=self.inflate_overflow_status,
            )
        if self.require_eof and not dobj.eof:
            raise DomainError(
                f"{self.label} block exceeds decompression limit.",
                code=self.inflate_overflow_code,
                status_code=self.inflate_overflow_status,
            )
        try:
            tail = dobj.flush(max_bytes - len(out) + 1)
        except zlib.error as exc:
            raise DomainError(f"{self.label} zlib stream is corrupt.", code=self.invalid_code, status_code=422) from exc
        if len(out) + len(tail) > max_bytes:
            raise DomainError(
                f"{self.label} compressed payload exceeds safety limit.",
                code=self.inflate_overflow_code,
                status_code=self.inflate_overflow_status,
            )
        return out + tail

    def decode_index(
        self,
        data: bytes,
        model_cls: Any,
        *,
        max_uncompressed_bytes: int,
    ) -> _TModel:
        frame_ver, artifact_type, body = self.unpack(data)
        if artifact_type != self.index_artifact_type:
            raise DomainError(
                f"Expected {self.label.lower()} index artifact (artifact_type={self.index_artifact_type}).",
                code=self.invalid_code,
                status_code=422,
            )
        raw_json = self.bounded_inflate(body, max_uncompressed_bytes)
        try:
            parsed = loads(raw_json.decode("utf-8"))
            idx = model_cls.model_validate(parsed)
        except DomainError:
            raise
        except Exception as exc:
            raise DomainError(
                f"{self.label} index schema validation failed: {exc}",
                code=self.invalid_code,
                status_code=422,
            ) from exc
        model_ver = getattr(idx, "format_version", frame_ver)
        if model_ver not in self.supported_versions or model_ver != frame_ver:
            raise DomainError(
                f"{self.label} header format_version={frame_ver} does not match index format_version={model_ver}.",
                code=self.invalid_code,
                status_code=422,
            )
        return idx
