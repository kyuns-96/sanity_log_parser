"""Shared pure-stdlib binary pack primitives (varint, ZigZag, front-coding, bounded zlib/LZMA)."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import lzma
import os
from pathlib import Path
from typing import Any, Sequence
import zlib

CODEC_ZLIB = 1
CODEC_LZMA = 2

_STDLIB_RS_SENTINEL: Any = object()
_STDLIB_RS_MOD: Any = _STDLIB_RS_SENTINEL


def get_rust_accel_optional() -> Any:
    """Load `_floorplan_rs` safely even in pure-stdlib environments without `pydantic`."""
    global _STDLIB_RS_MOD
    if os.environ.get("DESIGN_ATLAS_DISABLE_RUST", "").strip().lower() in ("1", "true", "yes"):
        return None
    try:
        from common.floorplan._rust_accel import get_rust_accel

        return get_rust_accel()
    except Exception:
        pass
    if _STDLIB_RS_MOD is not _STDLIB_RS_SENTINEL:
        return _STDLIB_RS_MOD
    loaded: Any = None
    try:
        so_path = Path(__file__).resolve().parent / "floorplan" / "_floorplan_rs.abi3.so"
        if so_path.is_file():
            loader = importlib.machinery.ExtensionFileLoader("_floorplan_rs", str(so_path))
            spec = importlib.util.spec_from_loader("_floorplan_rs", loader)
            if spec is not None:
                mod = importlib.util.module_from_spec(spec)
                loader.exec_module(mod)
                loaded = mod
    except Exception:
        loaded = None
    _STDLIB_RS_MOD = loaded
    return loaded


def compress_zlib_deterministic(raw: bytes | bytearray | memoryview, *, level: int = 6) -> bytes:
    """Compress with static-libz via Rust (`_floorplan_rs`) when available for cross-OS determinism."""
    payload = raw if isinstance(raw, bytes) else bytes(raw)
    lvl = 6 if int(level) == -1 else int(level)
    if 0 <= lvl <= 9:
        rs_mod = get_rust_accel_optional()
        if rs_mod is not None and hasattr(rs_mod, "zlib_compress_rs"):
            return bytes(rs_mod.zlib_compress_rs(payload, lvl))
    return zlib.compress(payload, level=int(level))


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
        rs_mod = get_rust_accel_optional()
        if rs_mod is not None and hasattr(rs_mod, "encode_front_coded_uvar_rs"):
            try:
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
    if count >= 64:
        rs_mod = get_rust_accel_optional()
        if rs_mod is not None and hasattr(rs_mod, "decode_front_coded_uvar_rs"):
            try:
                return list(rs_mod.decode_front_coded_uvar_rs(bytes(data), int(count)))
            except ValueError as exc:
                raise BinaryCodecError(str(exc)) from exc
            except Exception:
                pass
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
    return CODEC_ZLIB, compress_zlib_deterministic(raw, level=level)


def compress_xz_deterministic(
    raw: bytes | bytearray | memoryview,
    *,
    preset: int = 6,
    dict_size: int = 0,
) -> bytes:
    """Compress to XZ (`FORMAT_XZ`) via pure-Rust `lzma-rust2` when available, falling back to stdlib `lzma`."""
    payload = raw if isinstance(raw, bytes) else bytes(raw)
    eff_preset = max(0, min(9, int(preset)))
    eff_dict = max(0, int(dict_size))
    rs_mod = get_rust_accel_optional()
    if rs_mod is not None and hasattr(rs_mod, "xz_compress_rs"):
        return bytes(rs_mod.xz_compress_rs(payload, eff_preset, eff_dict))
    flt: dict[str, Any] = {"id": lzma.FILTER_LZMA2, "preset": eff_preset}
    if eff_dict > 0:
        flt["dict_size"] = eff_dict
    return lzma.compress(payload, format=lzma.FORMAT_XZ, filters=[flt])


def decompress_zlib_or_lzma_bounded(codec: int, payload: bytes, max_len: int) -> bytes:
    rs_mod = get_rust_accel_optional()
    try:
        if codec == CODEC_ZLIB:
            if rs_mod is not None and hasattr(rs_mod, "zlib_decompress_bounded_rs"):
                try:
                    return bytes(rs_mod.zlib_decompress_bounded_rs(payload, int(max_len)))
                except ValueError as exc:
                    raise BinaryCodecError("Corrupt or oversized zlib stream") from exc
            dec = zlib.decompressobj()
            out = dec.decompress(payload, max_len + 1)
            if len(out) > max_len or not dec.eof or dec.unused_data or dec.unconsumed_tail:
                raise BinaryCodecError("Corrupt or oversized zlib stream")
            return out
        if codec == CODEC_LZMA:
            if rs_mod is not None and hasattr(rs_mod, "xz_decompress_bounded_rs"):
                try:
                    return bytes(rs_mod.xz_decompress_bounded_rs(payload, int(max_len)))
                except ValueError as exc:
                    raise BinaryCodecError("Corrupt or oversized lzma stream") from exc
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
