"""Shared pure-stdlib binary pack primitives (varint, ZigZag, front-coding, bounded zlib/LZMA)."""
from __future__ import annotations

import lzma
from typing import Sequence
import zlib

CODEC_ZLIB = 1
CODEC_LZMA = 2


class BinaryCodecError(ValueError):
    """Domain-neutral binary stream decoding error translated by each pack caller."""


def write_uvar(buf: bytearray, val: int) -> None:
    if val < 0:
        raise BinaryCodecError("uvarint requires non-negative integer")
    while val >= 0x80:
        buf.append((val & 0x7F) | 0x80)
        val >>= 7
    buf.append(val)


def read_uvar(view: memoryview, pos: int, *, max_shift: int = 70) -> tuple[int, int]:
    shift = 0
    val = 0
    n = len(view)
    while pos < n:
        b = view[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if b < 0x80:
            return val, pos
        shift += 7
        if shift > max_shift:
            raise BinaryCodecError("Corrupt varint")
    raise BinaryCodecError("Truncated varint")


def zz_enc(val: int) -> int:
    return (val << 1) if val >= 0 else ((-val) << 1) - 1


def zz_dec(val: int) -> int:
    return (val >> 1) if (val & 1) == 0 else -((val >> 1) + 1)


def write_bytes(buf: bytearray, payload: bytes) -> None:
    write_uvar(buf, len(payload))
    buf.extend(payload)


def read_bytes(view: memoryview, pos: int, *, max_shift: int = 70) -> tuple[bytes, int]:
    length, pos = read_uvar(view, pos, max_shift=max_shift)
    end = pos + length
    if end > len(view):
        raise BinaryCodecError("Truncated byte slice")
    return bytes(view[pos:end]), end


def encode_front_coded(strings: Sequence[str]) -> bytes:
    if len(strings) >= 64:
        try:
            from common.floorplan._rust_accel import get_rust_accel

            rs_mod = get_rust_accel()
            if rs_mod is not None and hasattr(rs_mod, "encode_front_coded_uvar_rs"):
                return bytes(rs_mod.encode_front_coded_uvar_rs(list(strings)))
        except Exception:
            pass
    out = bytearray()
    prev = b""
    for s in strings:
        raw = s.encode("utf-8")
        limit = min(len(prev), len(raw))
        lcp = 0
        while lcp < limit and prev[lcp] == raw[lcp]:
            lcp += 1
        suffix = raw[lcp:]
        write_uvar(out, lcp)
        write_uvar(out, len(suffix))
        out.extend(suffix)
        prev = raw
    return bytes(out)


def decode_front_coded(data: bytes, count: int, *, max_shift: int = 70) -> list[str]:
    view = memoryview(data)
    pos = 0
    prev = b""
    out: list[str] = []
    for _ in range(count):
        lcp, pos = read_uvar(view, pos, max_shift=max_shift)
        slen, pos = read_uvar(view, pos, max_shift=max_shift)
        end = pos + slen
        if lcp > len(prev) or end > len(view):
            raise BinaryCodecError("Corrupt front-coded string column")
        cur = prev[:lcp] + bytes(view[pos:end])
        pos = end
        prev = cur
        try:
            out.append(cur.decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise BinaryCodecError("Invalid UTF-8 in front-coded string column") from exc
    if pos != len(view):
        raise BinaryCodecError("Trailing bytes in front-coded string column")
    return out


def compress_zlib_best(raw: bytes, *, level: int = 6) -> tuple[int, bytes]:
    return CODEC_ZLIB, zlib.compress(raw, level=level)


def decompress_zlib_or_lzma_bounded(codec: int, payload: bytes, max_len: int) -> bytes:
    try:
        if codec == CODEC_ZLIB:
            dec = zlib.decompressobj()
            out = dec.decompress(payload, max_len + 1)
            if len(out) > max_len or not dec.eof or dec.unused_data or dec.unconsumed_tail:
                raise BinaryCodecError("Corrupt or oversized zlib stream")
            return out
        if codec == CODEC_LZMA:
            dec = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
            out = dec.decompress(payload, max_length=max_len + 1)
            if len(out) > max_len or not dec.eof or dec.unused_data:
                raise BinaryCodecError("Corrupt or oversized lzma stream")
            return out
    except BinaryCodecError:
        raise
    except (OSError, EOFError, ValueError, zlib.error, lzma.LZMAError) as exc:
        raise BinaryCodecError("Failed to decompress payload") from exc
    raise BinaryCodecError("Unsupported compression codec")
