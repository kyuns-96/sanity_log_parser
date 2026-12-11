"""Shared pure-stdlib binary pack framing, bounded zlib inflation, and varint codecs.

Kept strictly free of database driver (`psycopg`) imports so VWP local CLI environments
can import `common.floorplan` without DB dependencies.
"""
from __future__ import annotations

from dataclasses import dataclass
import struct
from typing import Any, Sequence, TypeVar
import zlib

from common.area_power.errors import DomainError
from common.area_power.jsonutil import loads

PACK_FRAME_HEADER = struct.Struct("<8sHHI")  # magic(8), format_version(u16), artifact_type(u16), body_length(u32)
PACK_FRAME_HEADER_SIZE = PACK_FRAME_HEADER.size  # 16 bytes

_TModel = TypeVar("_TModel")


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
