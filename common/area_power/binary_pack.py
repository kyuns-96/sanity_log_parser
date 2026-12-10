"""Lossless columnar binary pack (`DAAP1` v1) for Area/Power CSV uploads.

Stored directly in `di_area_power_csv.csv_gzip` (Zero-DDL; legacy `\\x1f\\x8b` gzip rows
remain 100% readable via magic-byte dispatch):

- Mode 1 (`DAAP_MODE_STANDALONE`): Full 85/81-col or Area-only 61/57-col CSV.
  * Front-coded `hier_name` UTF-8 column.
  * Constant 4-column PVT/PEX corner stored once in header instead of per row.
  * Constant-column 1-flag shortcut (`COL_CONST`, ~5 bytes for an entire all-zero column).
  * Exact lossless decimal column encoding (`scale` tag + ZigZag uvarint mantissa +
    verbatim `RAW_ESCAPE` fallback for scientific notation / leading zeros / quoting).
  * Derived power sum columns (`pwr_*_total_mw`, `pwr_all_*_mw`) delta-coded against
    their 12 independent components (99.9%+ zeros; exact 0.5-ULP residuals preserved).
  * Bounded-dict LZMA (or zlib if smaller) compression.

- Mode 2 (`DAAP_MODE_POWER_LAYER`): 26-column Power-only layer linked to `base_upload`.
  * Omits `hier_name`, `level`, and constant 4-column corner completely.
  * Stores 0 bytes for row ordering when identical to `base_upload`, or zigzag-delta
    permutation indices when reordered.
  * Encodes only the 12 independent power columns + 8 delta-from-sum residual columns.

Every encode verifies byte-for-byte equality with the original CSV bytes before returning,
falling back to standard gzip on any exotic formatting edge case so `original_sha256`
and `original_byte_length` invariants are 100% preserved.
"""
from __future__ import annotations

import csv
import gzip
import io
import json
import lzma
import re
import struct
import zlib
from typing import Any

from common.area_power.errors import DomainError

DAAP_MAGIC = b"DAAP1\x00\x01\x00"
# magic(8), version(u8), mode(u8), codec(u8), flags(u8), uncompressed_csv_len(u32)
DAAP_HEADER = struct.Struct("<8sBBBBI")
DAAP_HEADER_SIZE = DAAP_HEADER.size  # 16 bytes

DAAP_VERSION = 1
DAAP_MODE_STANDALONE = 1
DAAP_MODE_POWER_LAYER = 2

DAAP_CODEC_ZLIB = 1
DAAP_CODEC_LZMA = 2

DAAP_FLAG_BOM = 1 << 0
DAAP_FLAG_CRLF = 1 << 1
DAAP_FLAG_TRAILING_NL = 1 << 2

_COL_MODE_CONST = 0
_COL_MODE_DENSE = 1
_COL_MODE_DELTA_SUM = 2

_TAG_BLANK = 254
_TAG_RAW_ESCAPE = 255
_MAX_FIXED_SCALE = 15

_CORNER_COLS = ("process_label", "voltage_v", "temp_c", "pex")
_INDEP_POWER_COLS = (
    "pwr_logic_internal_mw", "pwr_logic_switching_mw", "pwr_logic_leakage_mw",
    "pwr_sram_internal_mw", "pwr_sram_switching_mw", "pwr_sram_leakage_mw",
    "pwr_io_internal_mw", "pwr_io_switching_mw", "pwr_io_leakage_mw",
    "pwr_others_internal_mw", "pwr_others_switching_mw", "pwr_others_leakage_mw",
)
# Derived power sum columns ordered so dependencies are always encoded before dependents.
_DERIVED_POWER_SUMS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("pwr_logic_total_mw", ("pwr_logic_internal_mw", "pwr_logic_switching_mw", "pwr_logic_leakage_mw")),
    ("pwr_sram_total_mw", ("pwr_sram_internal_mw", "pwr_sram_switching_mw", "pwr_sram_leakage_mw")),
    ("pwr_io_total_mw", ("pwr_io_internal_mw", "pwr_io_switching_mw", "pwr_io_leakage_mw")),
    ("pwr_others_total_mw", ("pwr_others_internal_mw", "pwr_others_switching_mw", "pwr_others_leakage_mw")),
    ("pwr_all_internal_mw", ("pwr_logic_internal_mw", "pwr_sram_internal_mw", "pwr_io_internal_mw", "pwr_others_internal_mw")),
    ("pwr_all_switching_mw", ("pwr_logic_switching_mw", "pwr_sram_switching_mw", "pwr_io_switching_mw", "pwr_others_switching_mw")),
    ("pwr_all_leakage_mw", ("pwr_logic_leakage_mw", "pwr_sram_leakage_mw", "pwr_io_leakage_mw", "pwr_others_leakage_mw")),
    ("pwr_all_total_mw", ("pwr_all_internal_mw", "pwr_all_switching_mw", "pwr_all_leakage_mw")),
)
_DERIVED_MAP: dict[str, tuple[str, ...]] = dict(_DERIVED_POWER_SUMS)

# Strict canonical decimal regex: optional '-', integer without leading zero (except single '0'),
# optional '.' + 1..15 digits. Matches exact round-trip formatting without ambiguity.
_CANON_DEC_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]{1,15})?\Z")
_POW10 = tuple(10**i for i in range(_MAX_FIXED_SCALE + 1))


def is_daap_pack(data: bytes | memoryview | None) -> bool:
    if not data or len(data) < DAAP_HEADER_SIZE:
        return False
    return bytes(data[:8]) == DAAP_MAGIC


def is_daap_power_layer(data: bytes | memoryview | None) -> bool:
    if not is_daap_pack(data):
        return False
    _, ver, mode, _, _, _ = DAAP_HEADER.unpack_from(data, 0)
    return ver == DAAP_VERSION and mode == DAAP_MODE_POWER_LAYER


# ── Compact Varint & Stream Helpers ──────────────────────────────────────────


def _write_uvarint(buf: bytearray, val: int) -> None:
    while val >= 0x80:
        buf.append((val & 0x7F) | 0x80)
        val >>= 7
    buf.append(val)


def _read_uvarint(view: memoryview, pos: int) -> tuple[int, int]:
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
        if shift > 70:
            raise DomainError("Corrupt DAAP1 varint.", code="invalid_csv")
    raise DomainError("Truncated DAAP1 varint.", code="invalid_csv")


def _zigzag_enc(val: int) -> int:
    return (val << 1) if val >= 0 else ((-val) << 1) - 1


def _zigzag_dec(val: int) -> int:
    return (val >> 1) if (val & 1) == 0 else -((val >> 1) + 1)


def _write_bytes(buf: bytearray, payload: bytes) -> None:
    _write_uvarint(buf, len(payload))
    buf.extend(payload)


def _read_bytes(view: memoryview, pos: int) -> tuple[bytes, int]:
    length, pos = _read_uvarint(view, pos)
    end = pos + length
    if end > len(view):
        raise DomainError("Truncated DAAP1 byte slice.", code="invalid_csv")
    return bytes(view[pos:end]), end


# ── Front-Coded String Column ────────────────────────────────────────────────


def _encode_front_coded(strings: list[str]) -> bytes:
    out = bytearray()
    prev = b""
    for s in strings:
        raw = s.encode("utf-8")
        limit = min(len(prev), len(raw))
        lcp = 0
        while lcp < limit and prev[lcp] == raw[lcp]:
            lcp += 1
        suffix = raw[lcp:]
        _write_uvarint(out, lcp)
        _write_uvarint(out, len(suffix))
        out.extend(suffix)
        prev = raw
    return bytes(out)


def _decode_front_coded(data: bytes, count: int) -> list[str]:
    view = memoryview(data)
    pos = 0
    prev = b""
    result: list[str] = []
    for _ in range(count):
        lcp, pos = _read_uvarint(view, pos)
        slen, pos = _read_uvarint(view, pos)
        end = pos + slen
        if lcp > len(prev) or end > len(view):
            raise DomainError("Corrupt DAAP1 front-coded path stream.", code="invalid_csv")
        cur = prev[:lcp] + bytes(view[pos:end])
        pos = end
        result.append(cur.decode("utf-8"))
        prev = cur
    if pos != len(view):
        raise DomainError("Trailing bytes in DAAP1 front-coded path stream.", code="invalid_csv")
    return result


# ── Exact Lossless Decimal Column Codec ──────────────────────────────────────


def _parse_canon_decimal(text: str) -> tuple[int, int] | None:
    """Return `(scale, signed_mantissa)` if `text` round-trips identically, else None."""
    if not _CANON_DEC_RE.fullmatch(text):
        return None
    if text == "-0" or (text.startswith("-0.") and set(text[3:]) == {"0"}):
        return None  # preserve literal "-0" / "-0.00" via raw escape
    dot = text.find(".")
    if dot == -1:
        val = int(text)
        scale = 0
    else:
        scale = len(text) - dot - 1
        val = int(text[:dot] + text[dot + 1 :])
    if val < -(1 << 62) or val > (1 << 62):
        return None
    return scale, val


def _format_canon_decimal(scale: int, mantissa: int) -> str:
    if scale == 0:
        return str(mantissa)
    neg = mantissa < 0
    digits = str(-mantissa if neg else mantissa)
    if len(digits) <= scale:
        digits = ("0" * (scale - len(digits) + 1)) + digits
    pos = len(digits) - scale
    out = digits[:pos] + "." + digits[pos:]
    return ("-" + out) if neg else out


def _expected_sum_mantissa(
    row_idx: int,
    target_scale: int,
    dep_parsed: list[tuple[bytearray, list[int | None]]],
) -> int | None:
    """Compute exact integer sum of dependency columns scaled to `target_scale`, or None if incompatible."""
    total = 0
    for dep_tags, dep_mants in dep_parsed:
        dscale = dep_tags[row_idx]
        if dscale > _MAX_FIXED_SCALE:
            return None
        dm = dep_mants[row_idx]
        if dm is None:
            return None
        if dscale == target_scale:
            total += dm
        elif dscale < target_scale:
            total += dm * _POW10[target_scale - dscale]
        else:
            factor = _POW10[dscale - target_scale]
            if dm % factor != 0:
                return None
            total += dm // factor
    return total


def _encode_numeric_column(
    values: list[str],
    dep_parsed: list[tuple[bytearray, list[int | None]]] | None = None,
) -> tuple[bytes, bytearray, list[int | None]]:
    n = len(values)
    first = values[0] if n else ""
    if n == 0 or all(v == first for v in values):
        # Single constant value across all rows (~5 bytes!)
        buf = bytearray([_COL_MODE_CONST])
        _write_bytes(buf, first.encode("utf-8"))
        # Still build parsed arrays if downstream sum columns might reference this column
        if dep_parsed is not None or n == 0:
            return bytes(buf), bytearray(), []
        parsed_one = _parse_canon_decimal(first)
        if first == "":
            tags = bytearray([_TAG_BLANK]) * n
            mants: list[int | None] = [None] * n
        elif parsed_one is not None:
            sc, mt = parsed_one
            tags = bytearray([sc]) * n
            mants = [mt] * n
        else:
            tags = bytearray([_TAG_RAW_ESCAPE]) * n
            mants = [None] * n
        return bytes(buf), tags, mants

    tags = bytearray(n)
    mants = [None] * n
    mant_stream = bytearray()
    esc_stream = bytearray()
    use_delta = dep_parsed is not None

    for i, s in enumerate(values):
        if s == "":
            tags[i] = _TAG_BLANK
            continue
        parsed = _parse_canon_decimal(s)
        if parsed is None:
            tags[i] = _TAG_RAW_ESCAPE
            _write_bytes(esc_stream, s.encode("utf-8"))
            continue
        scale, mant = parsed
        tags[i] = scale
        mants[i] = mant
        if use_delta:
            assert dep_parsed is not None
            exp = _expected_sum_mantissa(i, scale, dep_parsed)
            delta = (mant - exp) if exp is not None else mant
            _write_uvarint(mant_stream, _zigzag_enc(delta))
        else:
            _write_uvarint(mant_stream, _zigzag_enc(mant))

    mode = _COL_MODE_DELTA_SUM if use_delta else _COL_MODE_DENSE
    buf = bytearray([mode])
    _write_bytes(buf, bytes(tags))
    _write_bytes(buf, bytes(mant_stream))
    _write_bytes(buf, bytes(esc_stream))
    return bytes(buf), tags, mants


def _decode_numeric_column(
    view: memoryview,
    pos: int,
    row_count: int,
    dep_parsed: list[tuple[bytearray, list[int | None]]] | None = None,
) -> tuple[list[str], bytearray, list[int | None], int]:
    if pos >= len(view):
        raise DomainError("Truncated DAAP1 column header.", code="invalid_csv")
    mode = view[pos]
    pos += 1
    if mode == _COL_MODE_CONST:
        val_b, pos = _read_bytes(view, pos)
        val_s = val_b.decode("utf-8")
        out = [val_s] * row_count
        parsed_one = _parse_canon_decimal(val_s) if val_s else None
        if val_s == "":
            tags = bytearray([_TAG_BLANK]) * row_count
            mants: list[int | None] = [None] * row_count
        elif parsed_one is not None:
            tags = bytearray([parsed_one[0]]) * row_count
            mants = [parsed_one[1]] * row_count
        else:
            tags = bytearray([_TAG_RAW_ESCAPE]) * row_count
            mants = [None] * row_count
        return out, tags, mants, pos

    if mode not in (_COL_MODE_DENSE, _COL_MODE_DELTA_SUM):
        raise DomainError("Unknown DAAP1 column mode.", code="invalid_csv")
    if mode == _COL_MODE_DELTA_SUM and dep_parsed is None:
        raise DomainError("Missing dependency columns for DAAP1 delta-sum column.", code="invalid_csv")

    tags_b, pos = _read_bytes(view, pos)
    if len(tags_b) != row_count:
        raise DomainError("DAAP1 column tag length mismatch.", code="invalid_csv")
    mant_b, pos = _read_bytes(view, pos)
    esc_b, pos = _read_bytes(view, pos)

    tags = bytearray(tags_b)
    mants = [None] * row_count
    mant_view = memoryview(mant_b)
    esc_view = memoryview(esc_b)
    mpos = 0
    epos = 0
    out = [""] * row_count
    use_delta = mode == _COL_MODE_DELTA_SUM

    for i in range(row_count):
        tag = tags[i]
        if tag == _TAG_BLANK:
            continue
        if tag == _TAG_RAW_ESCAPE:
            raw_b, epos = _read_bytes(esc_view, epos)
            out[i] = raw_b.decode("utf-8")
            continue
        if tag > _MAX_FIXED_SCALE:
            raise DomainError("Invalid DAAP1 scale tag.", code="invalid_csv")
        zz, mpos = _read_uvarint(mant_view, mpos)
        val = _zigzag_dec(zz)
        if use_delta:
            assert dep_parsed is not None
            exp = _expected_sum_mantissa(i, tag, dep_parsed)
            mant = (exp + val) if exp is not None else val
        else:
            mant = val
        mants[i] = mant
        out[i] = _format_canon_decimal(tag, mant)

    if mpos != len(mant_view) or epos != len(esc_view):
        raise DomainError("Trailing bytes in DAAP1 column stream.", code="invalid_csv")
    return out, tags, mants, pos


# ── Compression Helpers ──────────────────────────────────────────────────────


def _compress_best(raw: bytes) -> tuple[int, bytes]:
    # Use pure-C zlib for minimal OA server decode CPU and 32 KiB decompressor RAM
    # while keeping DAAP_CODEC_LZMA readable in `_decompress_bounded` for backward compat.
    return DAAP_CODEC_ZLIB, zlib.compress(raw, level=6)


def _decompress_bounded(codec: int, body: bytes, max_body_bytes: int) -> bytes:
    try:
        if codec == DAAP_CODEC_ZLIB:
            dec = zlib.decompressobj()
            out = dec.decompress(body, max_body_bytes + 1)
            if len(out) > max_body_bytes or not dec.eof or dec.unused_data or dec.unconsumed_tail:
                raise DomainError("Corrupt or oversized DAAP1 zlib stream.", code="invalid_csv")
            return out
        if codec == DAAP_CODEC_LZMA:
            dec = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
            out = dec.decompress(body, max_length=max_body_bytes + 1)
            if len(out) > max_body_bytes or not dec.eof or dec.unused_data:
                raise DomainError("Corrupt or oversized DAAP1 lzma stream.", code="invalid_csv")
            return out
    except DomainError:
        raise
    except (OSError, EOFError, ValueError, zlib.error, lzma.LZMAError) as exc:
        raise DomainError("Invalid DAAP1 compressed body.", code="invalid_csv") from exc
    raise DomainError("Unsupported DAAP1 codec.", code="invalid_csv")


# ── CSV Formatting & Parsing Helpers ─────────────────────────────────────────


def _csv_format_flags(raw_bytes: bytes) -> tuple[int, str, bool]:
    flags = 0
    body = raw_bytes
    if body.startswith(b"\xef\xbb\xbf"):
        flags |= DAAP_FLAG_BOM
        body = body[3:]
    first_nl = body.find(b"\n")
    uses_crlf = first_nl > 0 and body[first_nl - 1 : first_nl] == b"\r"
    if uses_crlf:
        flags |= DAAP_FLAG_CRLF
    trailing_nl = body.endswith(b"\n")
    if trailing_nl:
        flags |= DAAP_FLAG_TRAILING_NL
    return flags, ("\r\n" if uses_crlf else "\n"), trailing_nl


def _parse_csv_columns(raw_bytes: bytes) -> tuple[list[str], list[list[str]]]:
    text = raw_bytes.decode("utf-8-sig")
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    header = next(reader)
    ncols = len(header)
    cols: list[list[str]] = [[] for _ in range(ncols)]
    for row in reader:
        if len(row) != ncols:
            raise ValueError("Ragged CSV row")
        for ci, cell in enumerate(row):
            cols[ci].append(cell)
    return header, cols


def _render_csv_bytes(header: list[str], cols: list[list[str]], flags: int) -> bytes:
    eol = "\r\n" if (flags & DAAP_FLAG_CRLF) else "\n"
    out = io.StringIO(newline="")
    writer = csv.writer(out, lineterminator=eol)
    writer.writerow(header)
    row_count = len(cols[0]) if cols else 0
    for r in range(row_count):
        writer.writerow([col[r] for col in cols])
    text = out.getvalue()
    if not (flags & DAAP_FLAG_TRAILING_NL) and text.endswith(eol):
        text = text[: -len(eol)]
    raw = text.encode("utf-8")
    if flags & DAAP_FLAG_BOM:
        return b"\xef\xbb\xbf" + raw
    return raw


def _column_encode_order(header: list[str], skip: set[str]) -> list[str]:
    """Place independent power columns before derived power sum columns."""
    hset = set(header) - skip
    ordered: list[str] = []
    seen: set[str] = set()
    for name in _INDEP_POWER_COLS:
        if name in hset and name not in seen:
            ordered.append(name)
            seen.add(name)
    for name in header:
        if name in hset and name not in seen and name not in _DERIVED_MAP:
            ordered.append(name)
            seen.add(name)
    for name, _ in _DERIVED_POWER_SUMS:
        if name in hset and name not in seen:
            ordered.append(name)
            seen.add(name)
    return ordered


def _extract_base_hier_and_levels(base_csv_bytes: bytes) -> tuple[list[str], list[str]]:
    text = base_csv_bytes.decode("utf-8-sig")
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    header = next(reader)
    h_idx = header.index("hier_name")
    l_idx = header.index("level")
    hiers: list[str] = []
    levels: list[str] = []
    for row in reader:
        hiers.append(row[h_idx])
        levels.append(row[l_idx])
    return hiers, levels


# ── Public Encode / Decode API ───────────────────────────────────────────────


def encode_daap_standalone(original_csv_bytes: bytes, *, gzip_fallback: bytes | None = None) -> bytes:
    """Encode a standalone Area/Power CSV into lossless `DAAP1` Mode 1 (or gzip if smaller/exotic)."""
    gz = gzip_fallback if gzip_fallback is not None else gzip.compress(original_csv_bytes, compresslevel=6, mtime=0)
    if len(original_csv_bytes) < 512 or len(original_csv_bytes) > 0xFFFFFFFF:
        return gz
    try:
        flags, _, _ = _csv_format_flags(original_csv_bytes)
        header, cols = _parse_csv_columns(original_csv_bytes)
        col_by_name = {name: cols[i] for i, name in enumerate(header)}
        row_count = len(cols[0]) if cols else 0
        if "hier_name" not in col_by_name or row_count == 0:
            return gz

        const_corner: list[str] | None = None
        skip_cols: set[str] = {"hier_name"}
        if all(c in col_by_name for c in _CORNER_COLS):
            c0 = [col_by_name[c][0] for c in _CORNER_COLS]
            if all(all(v == c0[ci] for v in col_by_name[c]) for ci, c in enumerate(_CORNER_COLS)):
                const_corner = c0
                skip_cols.update(_CORNER_COLS)

        enc_order = _column_encode_order(header, skip_cols)
        meta = {
            "headers": header,
            "row_count": row_count,
            "corner": const_corner,
            "enc_order": enc_order,
        }
        meta_b = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

        raw_body = bytearray()
        raw_body.extend(struct.pack("<I", len(meta_b)))
        raw_body.extend(meta_b)
        _write_bytes(raw_body, _encode_front_coded(col_by_name["hier_name"]))

        parsed_cache: dict[str, tuple[bytearray, list[int | None]]] = {}
        for cname in enc_order:
            deps = _DERIVED_MAP.get(cname)
            dep_list = [parsed_cache[d] for d in deps] if (deps and all(d in parsed_cache for d in deps)) else None
            col_bytes, tags, mants = _encode_numeric_column(col_by_name[cname], dep_list)
            raw_body.extend(col_bytes)
            if cname in _INDEP_POWER_COLS or cname in _DERIVED_MAP:
                parsed_cache[cname] = (tags, mants)

        codec, comp_body = _compress_best(bytes(raw_body))
        framed = DAAP_HEADER.pack(DAAP_MAGIC, DAAP_VERSION, DAAP_MODE_STANDALONE, codec, flags, len(original_csv_bytes)) + comp_body
        if len(framed) >= len(gz):
            return gz
        # Exact byte-for-byte round-trip verification (guarantees sha256 invariance)
        if decode_daap(framed, len(original_csv_bytes) + 64) != original_csv_bytes:
            return gz
        return framed
    except Exception:
        return gz


def encode_daap_power_layer(
    power_csv_bytes: bytes,
    base_csv_bytes: bytes,
    *,
    gzip_fallback: bytes | None = None,
) -> bytes:
    """Encode a 26-column Power-only CSV into lossless base-indexed `DAAP1` Mode 2."""
    gz = gzip_fallback if gzip_fallback is not None else gzip.compress(power_csv_bytes, compresslevel=6, mtime=0)
    if len(power_csv_bytes) < 512 or len(power_csv_bytes) > 0xFFFFFFFF:
        return gz
    try:
        flags, _, _ = _csv_format_flags(power_csv_bytes)
        header, cols = _parse_csv_columns(power_csv_bytes)
        col_by_name = {name: cols[i] for i, name in enumerate(header)}
        row_count = len(cols[0]) if cols else 0
        if "hier_name" not in col_by_name or "level" not in col_by_name or row_count == 0:
            return gz

        base_hiers, base_levels = _extract_base_hier_and_levels(base_csv_bytes)
        if len(base_hiers) != row_count:
            return gz

        pwr_hiers = col_by_name["hier_name"]
        pwr_levels = col_by_name["level"]
        same_order = (pwr_hiers == base_hiers) and (pwr_levels == base_levels)
        perm_stream = b""
        if not same_order:
            base_idx = {p: idx for idx, p in enumerate(base_hiers)}
            pbuf = bytearray()
            prev_i = 0
            for r in range(row_count):
                bidx = base_idx.get(pwr_hiers[r])
                if bidx is None or base_levels[bidx] != pwr_levels[r]:
                    return gz
                _write_uvarint(pbuf, _zigzag_enc(bidx - prev_i))
                prev_i = bidx
            perm_stream = bytes(pbuf)

        const_corner: list[str] | None = None
        skip_cols: set[str] = {"hier_name", "level"}
        if all(c in col_by_name for c in _CORNER_COLS):
            c0 = [col_by_name[c][0] for c in _CORNER_COLS]
            if all(all(v == c0[ci] for v in col_by_name[c]) for ci, c in enumerate(_CORNER_COLS)):
                const_corner = c0
                skip_cols.update(_CORNER_COLS)

        enc_order = _column_encode_order(header, skip_cols)
        meta = {
            "headers": header,
            "row_count": row_count,
            "corner": const_corner,
            "same_order": same_order,
            "enc_order": enc_order,
        }
        meta_b = json.dumps(meta, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

        raw_body = bytearray()
        raw_body.extend(struct.pack("<I", len(meta_b)))
        raw_body.extend(meta_b)
        if not same_order:
            _write_bytes(raw_body, perm_stream)

        parsed_cache: dict[str, tuple[bytearray, list[int | None]]] = {}
        for cname in enc_order:
            deps = _DERIVED_MAP.get(cname)
            dep_list = [parsed_cache[d] for d in deps] if (deps and all(d in parsed_cache for d in deps)) else None
            col_bytes, tags, mants = _encode_numeric_column(col_by_name[cname], dep_list)
            raw_body.extend(col_bytes)
            if cname in _INDEP_POWER_COLS or cname in _DERIVED_MAP:
                parsed_cache[cname] = (tags, mants)

        codec, comp_body = _compress_best(bytes(raw_body))
        framed = DAAP_HEADER.pack(DAAP_MAGIC, DAAP_VERSION, DAAP_MODE_POWER_LAYER, codec, flags, len(power_csv_bytes)) + comp_body
        if len(framed) >= len(gz):
            return gz
        if decode_daap(framed, len(power_csv_bytes) + 64, base_csv_bytes=base_csv_bytes) != power_csv_bytes:
            return gz
        return framed
    except Exception:
        return gz


def decode_daap(
    data: bytes,
    max_uncompressed_bytes: int,
    *,
    base_csv_bytes: bytes | None = None,
) -> bytes:
    """Decode a `DAAP1` Mode 1 or Mode 2 binary pack back into exact original CSV bytes."""
    if max_uncompressed_bytes <= 0:
        raise DomainError("Invalid decompression size limit.", code="configuration_error", status_code=503)
    if not is_daap_pack(data):
        raise DomainError("Invalid DAAP1 magic header.", code="invalid_csv")
    _, version, mode, codec, flags, declared_len = DAAP_HEADER.unpack_from(data, 0)
    if version != DAAP_VERSION or mode not in (DAAP_MODE_STANDALONE, DAAP_MODE_POWER_LAYER):
        raise DomainError("Unsupported DAAP1 format version or mode.", code="invalid_csv")
    if declared_len > max_uncompressed_bytes:
        raise DomainError("Uncompressed CSV exceeds the configured size limit.", code="file_too_large", status_code=413)

    # Allow reasonable structural overhead on raw_body vs CSV text
    body_limit = min(max_uncompressed_bytes * 2 + 1048576, 512 * 1024 * 1024)
    raw_body = _decompress_bounded(codec, data[DAAP_HEADER_SIZE:], body_limit)
    view = memoryview(raw_body)
    if len(view) < 4:
        raise DomainError("Truncated DAAP1 metadata length.", code="invalid_csv")
    meta_len = struct.unpack_from("<I", view, 0)[0]
    pos = 4
    if pos + meta_len > len(view):
        raise DomainError("Truncated DAAP1 metadata.", code="invalid_csv")
    try:
        meta = json.loads(bytes(view[pos : pos + meta_len]).decode("utf-8"))
    except (ValueError, UnicodeError) as exc:
        raise DomainError("Corrupt DAAP1 metadata JSON.", code="invalid_csv") from exc
    pos += meta_len

    header: list[str] = meta["headers"]
    row_count: int = int(meta["row_count"])
    const_corner: list[str] | None = meta.get("corner")
    enc_order: list[str] = meta["enc_order"]

    col_map: dict[str, list[str]] = {}
    if mode == DAAP_MODE_STANDALONE:
        fc_bytes, pos = _read_bytes(view, pos)
        col_map["hier_name"] = _decode_front_coded(fc_bytes, row_count)
    else:
        if base_csv_bytes is None:
            raise DomainError("Area base upload is required to decode a DAAP1 power-layer pack.", code="stored_upload_mismatch")
        base_hiers, base_levels = _extract_base_hier_and_levels(base_csv_bytes)
        if len(base_hiers) != row_count:
            raise DomainError("Area base row count mismatch for DAAP1 power-layer pack.", code="stored_upload_mismatch")
        if meta.get("same_order", True):
            col_map["hier_name"] = base_hiers
            col_map["level"] = base_levels
        else:
            perm_b, pos = _read_bytes(view, pos)
            pview = memoryview(perm_b)
            ppos = 0
            cur = 0
            hiers = [""] * row_count
            levels = [""] * row_count
            for i in range(row_count):
                zz, ppos = _read_uvarint(pview, ppos)
                cur += _zigzag_dec(zz)
                if cur < 0 or cur >= row_count:
                    raise DomainError("Out-of-bounds DAAP1 row permutation.", code="invalid_csv")
                hiers[i] = base_hiers[cur]
                levels[i] = base_levels[cur]
            if ppos != len(pview):
                raise DomainError("Trailing bytes in DAAP1 permutation stream.", code="invalid_csv")
            col_map["hier_name"] = hiers
            col_map["level"] = levels

    if const_corner is not None:
        if len(const_corner) != len(_CORNER_COLS):
            raise DomainError("Corrupt DAAP1 corner header.", code="invalid_csv")
        for ci, cname in enumerate(_CORNER_COLS):
            col_map[cname] = [const_corner[ci]] * row_count

    parsed_cache: dict[str, tuple[bytearray, list[int | None]]] = {}
    for cname in enc_order:
        deps = _DERIVED_MAP.get(cname)
        dep_list = [parsed_cache[d] for d in deps] if (deps and all(d in parsed_cache for d in deps)) else None
        col_vals, tags, mants, pos = _decode_numeric_column(view, pos, row_count, dep_list)
        col_map[cname] = col_vals
        if cname in _INDEP_POWER_COLS or cname in _DERIVED_MAP:
            parsed_cache[cname] = (tags, mants)

    if pos != len(view):
        raise DomainError("Trailing bytes in DAAP1 payload.", code="invalid_csv")

    ordered_cols = [col_map[name] for name in header]
    csv_bytes = _render_csv_bytes(header, ordered_cols, flags)
    if len(csv_bytes) != declared_len:
        raise DomainError("Decoded DAAP1 CSV byte length mismatch.", code="invalid_csv")
    return csv_bytes


def _stream_decompress_prefix(codec: int, comp_data: bytes, need_bytes: int | None, max_bytes: int) -> bytes:
    """Decompress either just enough prefix bytes (`need_bytes`) or bounded full body."""
    if codec == DAAP_CODEC_ZLIB:
        dec: Any = zlib.decompressobj()
    elif codec == DAAP_CODEC_LZMA:
        dec = lzma.LZMADecompressor()
    else:
        raise DomainError("Unsupported DAAP1 compression codec.", code="invalid_csv")
    out = bytearray()
    pos = 0
    chunk_in = 65_536
    try:
        while pos < len(comp_data):
            if need_bytes is not None and len(out) >= need_bytes:
                break
            piece = comp_data[pos : pos + chunk_in]
            pos += len(piece)
            want = (need_bytes - len(out)) if need_bytes is not None else (max_bytes - len(out) + 1)
            chunk = dec.decompress(piece, max(1, want))
            out.extend(chunk)
            if len(out) > max_bytes:
                raise DomainError("Decompressed DAAP1 stream exceeds memory limit.", code="file_too_large", status_code=413)
            if dec.eof:
                break
    except (zlib.error, lzma.LZMAError) as exc:
        raise DomainError("Corrupt DAAP1 compressed payload.", code="invalid_csv") from exc
    return bytes(out)


def _skip_numeric_column(view: memoryview, pos: int, row_count: int) -> int:
    """Advance past an encoded numeric column without allocating Python strings."""
    if pos >= len(view):
        raise DomainError("Truncated DAAP1 column mode.", code="invalid_csv")
    cmode = view[pos]
    pos += 1
    if cmode == _COL_MODE_CONST:
        _, pos = _read_bytes(view, pos)
        return pos
    if cmode not in (_COL_MODE_DENSE, _COL_MODE_DELTA_SUM):
        raise DomainError("Invalid DAAP1 column encoding mode.", code="invalid_csv")
    _, pos = _read_bytes(view, pos)  # tags_b
    _, pos = _read_bytes(view, pos)  # mants_b
    _, pos = _read_bytes(view, pos)  # raw_b
    return pos


def read_daap_hier_names(data: bytes, max_uncompressed_bytes: int) -> list[str]:
    """Low-RAM prefix reader: extracts ONLY `hier_name` from a standalone `DAAP1` Mode 1 pack."""
    if not is_daap_pack(data):
        raise DomainError("Invalid DAAP1 magic header.", code="invalid_csv")
    _, version, mode, codec, _, declared_len = DAAP_HEADER.unpack_from(data, 0)
    if version != DAAP_VERSION or mode != DAAP_MODE_STANDALONE:
        raise DomainError("Standalone DAAP1 Mode 1 pack required for direct hierarchy scan.", code="invalid_csv")
    if declared_len > max_uncompressed_bytes:
        raise DomainError("Uncompressed CSV exceeds the configured size limit.", code="file_too_large", status_code=413)
    body_limit = min(max_uncompressed_bytes * 2 + 1048576, 512 * 1024 * 1024)
    comp = data[DAAP_HEADER_SIZE:]
    # Read initial 256 KiB to inspect meta_len + meta + fc_len; grow only if hier_name stream is larger.
    probe_size = min(body_limit, 262_144)
    while True:
        prefix = _stream_decompress_prefix(codec, comp, probe_size, body_limit)
        if len(prefix) < 4:
            raise DomainError("Truncated DAAP1 metadata length.", code="invalid_csv")
        meta_len = struct.unpack_from("<I", prefix, 0)[0]
        if 4 + meta_len + 10 > len(prefix):
            if probe_size >= body_limit:
                raise DomainError("Truncated DAAP1 metadata.", code="invalid_csv")
            probe_size = min(body_limit, max(probe_size * 2, 4 + meta_len + 65_536))
            continue
        meta = json.loads(prefix[4 : 4 + meta_len].decode("utf-8"))
        row_count = int(meta["row_count"])
        fc_len, fc_start = _read_uvarint(memoryview(prefix), 4 + meta_len)
        total_need = fc_start + fc_len
        if total_need > len(prefix):
            if total_need > body_limit:
                raise DomainError("DAAP1 hierarchy stream exceeds size limit.", code="file_too_large", status_code=413)
            probe_size = total_need
            continue
        return _decode_front_coded(prefix[fc_start : fc_start + fc_len], row_count)


def read_daap_hierarchy_columns(
    data: bytes,
    max_uncompressed_bytes: int,
    *,
    wanted_cols: tuple[str, ...],
    base_hiers: list[str] | None = None,
) -> tuple[list[str], dict[str, list[str]]]:
    """Low-RAM columnar reader: extracts `hier_name` and ONLY requested columns (+ transitive deps)."""
    if not is_daap_pack(data):
        raise DomainError("Invalid DAAP1 magic header.", code="invalid_csv")
    _, version, mode, codec, _, declared_len = DAAP_HEADER.unpack_from(data, 0)
    if version != DAAP_VERSION or mode not in (DAAP_MODE_STANDALONE, DAAP_MODE_POWER_LAYER):
        raise DomainError("Unsupported DAAP1 format version or mode.", code="invalid_csv")
    if declared_len > max_uncompressed_bytes:
        raise DomainError("Uncompressed CSV exceeds the configured size limit.", code="file_too_large", status_code=413)

    body_limit = min(max_uncompressed_bytes * 2 + 1048576, 512 * 1024 * 1024)
    raw_body = _decompress_bounded(codec, data[DAAP_HEADER_SIZE:], body_limit)
    view = memoryview(raw_body)
    meta_len = struct.unpack_from("<I", view, 0)[0]
    pos = 4 + meta_len
    meta = json.loads(bytes(view[4:pos]).decode("utf-8"))
    row_count = int(meta["row_count"])
    enc_order: list[str] = meta["enc_order"]

    if mode == DAAP_MODE_STANDALONE:
        fc_bytes, pos = _read_bytes(view, pos)
        hiers = _decode_front_coded(fc_bytes, row_count)
    else:
        if base_hiers is None or len(base_hiers) != row_count:
            raise DomainError("Area base hierarchy is required for DAAP1 power-layer pack.", code="stored_upload_mismatch")
        if meta.get("same_order", True):
            hiers = base_hiers
        else:
            perm_b, pos = _read_bytes(view, pos)
            pview = memoryview(perm_b)
            ppos = 0
            cur = 0
            hiers = [""] * row_count
            for i in range(row_count):
                zz, ppos = _read_uvarint(pview, ppos)
                cur += _zigzag_dec(zz)
                hiers[i] = base_hiers[cur]

    needed: set[str] = set(wanted_cols)
    stack = list(needed)
    while stack:
        col = stack.pop()
        for dep in _DERIVED_MAP.get(col, ()):
            if dep not in needed:
                needed.add(dep)
                stack.append(dep)

    col_map: dict[str, list[str]] = {}
    parsed_cache: dict[str, tuple[bytearray, list[int | None]]] = {}
    for cname in enc_order:
        if cname not in needed:
            pos = _skip_numeric_column(view, pos, row_count)
            continue
        deps = _DERIVED_MAP.get(cname)
        dep_list = [parsed_cache[d] for d in deps] if (deps and all(d in parsed_cache for d in deps)) else None
        col_vals, tags, mants, pos = _decode_numeric_column(view, pos, row_count, dep_list)
        if cname in wanted_cols:
            col_map[cname] = col_vals
        if cname in _INDEP_POWER_COLS or cname in _DERIVED_MAP:
            parsed_cache[cname] = (tags, mants)
    return hiers, col_map
