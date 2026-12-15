"""Canonical Content-Defined Chunked Netlist Connectivity Pack (`DAFPCON1` v1) & Flyline Query Engine.

DATA & SECURITY BOUNDARY:
- Stores non-PG signal/data netlist connectivity topology for interactive Data Flyline analysis
  (Hard Macros / SRAMs, Flip-Flops, Latches, Combinational std-cells, and Block IO Ports).
- Stores ONLY canonical instance/port names, functional cell kind (`std`/`ff`/`lat`/`macro`/`port`),
  quantized die coordinates (`u16 x_q`, `u16 y_q`), functional pin names, pin direction
  (`INPUT`/`OUTPUT`/`INOUT`/`FEEDTHRU`), and quantized macro pin offsets (`dx_q`, `dy_q`).
- NEVER stores library master names, Vth, drive strength, `SPECIALNETS`/PG rails, routing geometry,
  vias, timing/power numbers, or raw DEF/LEF text.
- **Zero Sequential Global IDs (ECO-friendly CDC + CAS Dedup)**:
  - Nets are sorted lexicographically by UTF-8 `net_name` and cut at Content-Defined Chunking (CDC)
    boundaries (`blake2b(net_name)`), keeping each chunk fully self-contained with its own
    front-coded local node table and pin name table.
  - Small ECO changes alter only the few chunks covering modified hierarchies; unchanged chunks
    retain identical SHA-256 hashes and are reused transparently via `CasChunkStore`.
  - Every artifact (index or chunk) is strictly <= 3.5 MiB so both `di_design_cas_chunk`,
    `di_design_artifact`, and `temp_artifact_fallback` accept it with zero DB DDL.
"""
from __future__ import annotations

from array import array
from collections import deque
from dataclasses import dataclass, field
from hashlib import blake2b, sha256
import json
import lzma
import math
import struct
import sys
import time
from typing import Any, Iterable, Literal, Sequence
import zlib

from pydantic import BaseModel, ConfigDict, Field, model_validator

from common.area_power.errors import DomainError
from ._pack_common import (
    decode_svarints as _decode_svarints,
    decode_uvarints as _decode_uvarints,
    encode_svarints as _encode_svarints,
    encode_uvarints as _encode_uvarints,
    is_printable_ascii as _is_printable,
)
from .cts_pack import dequantize_coord_u16, quantize_coord_u16

CONNECTIVITY_PACK_MAGIC = b"DAFPCON1"
# magic(8), format_version(u8), artifact_type(u8), codec(u8), reserved(u8), body_length(u32)
CONNECTIVITY_PACK_HEADER = struct.Struct("<8sBBBBI")
CONNECTIVITY_PACK_HEADER_SIZE = CONNECTIVITY_PACK_HEADER.size  # 16 bytes

CONNECTIVITY_PACK_FORMAT = "design-atlas.fp-connectivity"
CONNECTIVITY_PACK_FORMAT_VERSION = 1
CONNECTIVITY_ARTIFACT_TYPE_INDEX = 1
CONNECTIVITY_ARTIFACT_TYPE_CHUNK = 2

CONNECTIVITY_CODEC_RAW = 0
CONNECTIVITY_CODEC_ZLIB = 1
CONNECTIVITY_CODEC_LZMA = 2
CONNECTIVITY_CODEC_NAME_TO_CODE: dict[str, int] = {
    "raw": CONNECTIVITY_CODEC_RAW,
    "zlib": CONNECTIVITY_CODEC_ZLIB,
    "lzma": CONNECTIVITY_CODEC_LZMA,
}
CONNECTIVITY_CODEC_CODE_TO_NAME: dict[int, str] = {
    v: k for k, v in CONNECTIVITY_CODEC_NAME_TO_CODE.items()
}

CONNECTIVITY_CHUNK_BODY_MAGIC = b"CONC"
CONNECTIVITY_CHUNK_BODY_VERSION = 1
# magic(4), version(u32), net_count(u32), node_count(u32), pin_conn_count(u32)
CONNECTIVITY_CHUNK_BODY_HEADER = struct.Struct("<4sIIII")

MAX_CONNECTIVITY_PACK_ARTIFACT_BYTES = 3_670_016  # 3.5 MiB
MAX_CONNECTIVITY_PACK_BODY_BYTES = MAX_CONNECTIVITY_PACK_ARTIFACT_BYTES - CONNECTIVITY_PACK_HEADER_SIZE
MAX_CONNECTIVITY_INDEX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024  # 32 MiB zip-bomb guard
MAX_CONNECTIVITY_CHUNK_RAW_BYTES = 16 * 1024 * 1024  # 16 MiB zip-bomb guard

# CDC parameters (raw uncompressed byte estimates per chunk)
CDC_MIN_CHUNK_RAW_BYTES = 48 * 1024
CDC_TARGET_CHUNK_RAW_BYTES = 192 * 1024
CDC_MAX_CHUNK_RAW_BYTES = 768 * 1024

# Functional node kinds (u8)
CONN_NODE_STD = 0
CONN_NODE_FF = 1
CONN_NODE_LAT = 2
CONN_NODE_MACRO = 3
CONN_NODE_PORT = 4

CONN_NODE_KIND_NAMES: tuple[str, ...] = ("std", "ff", "lat", "macro", "port")
CONN_NODE_KIND_TO_CODE: dict[str, int] = {name: idx for idx, name in enumerate(CONN_NODE_KIND_NAMES)}

# Pin direction codes (2-bit)
CONN_DIR_INPUT = 0
CONN_DIR_OUTPUT = 1
CONN_DIR_INOUT = 2
CONN_DIR_FEEDTHRU = 3

CONN_DIR_NAMES: tuple[str, ...] = ("INPUT", "OUTPUT", "INOUT", "FEEDTHRU")
CONN_DIR_TO_CODE: dict[str, int] = {name: idx for idx, name in enumerate(CONN_DIR_NAMES)}

# Net flags (u8)
CONN_NET_FLAG_CLOCK = 1
CONN_NET_FLAG_HIGH_FANOUT = 2

DEFAULT_HIGH_FANOUT_THRESHOLD = 128


def _arr_to_le_bytes(arr: array) -> bytes:
    if sys.byteorder != "little" and arr.itemsize > 1:
        cp = array(arr.typecode, arr)
        cp.byteswap()
        return cp.tobytes()
    return arr.tobytes()


def _arr_from_le_bytes(typecode: str, raw: memoryview | bytes) -> array:
    arr = array(typecode)
    arr.frombytes(raw)
    if sys.byteorder != "little" and arr.itemsize > 1:
        arr.byteswap()
    return arr


def _encode_uvarint_single(v: int) -> bytes:
    out = bytearray()
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


def _read_uvarint(buf: memoryview | bytes, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if b < 0x80:
            return val, pos
        shift += 7
        if shift > 63:
            raise DomainError("Corrupted varint in DAFPCON1 stream.", code="invalid_connectivity_pack", status_code=422)
    raise DomainError("Truncated varint in DAFPCON1 stream.", code="invalid_connectivity_pack", status_code=422)


def _encode_front_coded_strings(items: Sequence[str]) -> bytes:
    out = bytearray()
    prev = b""
    for s in items:
        cur = s.encode("utf-8")
        limit = min(len(prev), len(cur))
        p = 0
        while p < limit and prev[p] == cur[p]:
            p += 1
        suffix = cur[p:]
        # inline uvarint for prefix_len and suffix_len
        v = p
        while v >= 0x80:
            out.append((v & 0x7F) | 0x80)
            v >>= 7
        out.append(v)
        v = len(suffix)
        while v >= 0x80:
            out.append((v & 0x7F) | 0x80)
            v >>= 7
        out.append(v)
        out.extend(suffix)
        prev = cur
    return bytes(out)


def _decode_front_coded_strings(buf: memoryview | bytes, pos: int, count: int) -> tuple[list[str], int]:
    out: list[str] = []
    prev = b""
    n = len(buf)
    for _ in range(count):
        plen, pos = _read_uvarint(buf, pos)
        slen, pos = _read_uvarint(buf, pos)
        if plen > len(prev) or pos + slen > n:
            raise DomainError("Corrupted front-coded string in DAFPCON1.", code="invalid_connectivity_pack", status_code=422)
        cur = prev[:plen] + bytes(buf[pos : pos + slen])
        pos += slen
        out.append(cur.decode("utf-8", "replace"))
        prev = cur
    return out, pos


def _encode_string_table(items: Sequence[str]) -> bytes:
    out = bytearray()
    out.extend(_encode_uvarint_single(len(items)))
    for s in items:
        b = s.encode("utf-8")
        out.extend(_encode_uvarint_single(len(b)))
        out.extend(b)
    return bytes(out)


def _decode_string_table(buf: memoryview | bytes, pos: int) -> tuple[list[str], int]:
    count, pos = _read_uvarint(buf, pos)
    if count > 2_000_000:
        raise DomainError("Connectivity pin table exceeds limit.", code="invalid_connectivity_pack", status_code=422)
    out: list[str] = []
    n = len(buf)
    for _ in range(count):
        slen, pos = _read_uvarint(buf, pos)
        if pos + slen > n:
            raise DomainError("Truncated string table in DAFPCON1.", code="invalid_connectivity_pack", status_code=422)
        out.append(bytes(buf[pos : pos + slen]).decode("utf-8", "replace"))
        pos += slen
    return out, pos


def should_cut_connectivity_chunk(net_name: str, current_raw_bytes: int) -> bool:
    """Deterministic CDC cut predicate on net boundaries (matches DAFPNET1 ECO resync behavior)."""
    if current_raw_bytes >= CDC_MAX_CHUNK_RAW_BYTES:
        return True
    if current_raw_bytes < CDC_MIN_CHUNK_RAW_BYTES:
        return False
    h = int.from_bytes(blake2b(net_name.encode("utf-8"), digest_size=8).digest(), "little")
    # Higher probability as chunk grows past target size
    if current_raw_bytes < CDC_TARGET_CHUNK_RAW_BYTES:
        return (h & 0x3FF) == 0  # ~1/1024
    return (h & 0xFF) == 0  # ~1/256


# ---------------------------------------------------------------------------
# Framing
# ---------------------------------------------------------------------------

def pack_connectivity_frame(artifact_type: int, body: bytes, *, codec: str = "zlib") -> bytes:
    if artifact_type not in (CONNECTIVITY_ARTIFACT_TYPE_INDEX, CONNECTIVITY_ARTIFACT_TYPE_CHUNK):
        raise DomainError("Invalid DAFPCON1 artifact_type.", code="invalid_connectivity_pack", status_code=422)
    codec_code = CONNECTIVITY_CODEC_NAME_TO_CODE.get(codec)
    if codec_code is None:
        raise DomainError(f"Unsupported DAFPCON1 codec: {codec}", code="invalid_connectivity_pack", status_code=422)
    if len(body) > MAX_CONNECTIVITY_PACK_BODY_BYTES:
        raise DomainError(
            f"DAFPCON1 artifact exceeds {MAX_CONNECTIVITY_PACK_ARTIFACT_BYTES} bytes ({len(body)} B body).",
            code="file_too_large",
            status_code=413,
        )
    header = CONNECTIVITY_PACK_HEADER.pack(
        CONNECTIVITY_PACK_MAGIC,
        CONNECTIVITY_PACK_FORMAT_VERSION,
        artifact_type,
        codec_code,
        0,
        len(body),
    )
    return header + body


def unpack_connectivity_frame(raw: bytes) -> tuple[int, int, int, bytes]:
    """Validate and unpack a `DAFPCON1` frame -> `(version, artifact_type, codec_code, body_bytes)`."""
    if len(raw) < CONNECTIVITY_PACK_HEADER_SIZE:
        raise DomainError("DAFPCON1 artifact is truncated.", code="invalid_connectivity_pack", status_code=422)
    if len(raw) > MAX_CONNECTIVITY_PACK_ARTIFACT_BYTES:
        raise DomainError("DAFPCON1 artifact exceeds 3.5 MiB limit.", code="file_too_large", status_code=413)
    magic, version, artifact_type, codec_code, reserved, body_len = CONNECTIVITY_PACK_HEADER.unpack_from(raw, 0)
    if magic != CONNECTIVITY_PACK_MAGIC:
        raise DomainError("Invalid DAFPCON1 magic header.", code="invalid_connectivity_pack", status_code=422)
    if version != CONNECTIVITY_PACK_FORMAT_VERSION:
        raise DomainError(f"Unsupported DAFPCON1 version: {version}.", code="invalid_connectivity_pack", status_code=422)
    if artifact_type not in (CONNECTIVITY_ARTIFACT_TYPE_INDEX, CONNECTIVITY_ARTIFACT_TYPE_CHUNK):
        raise DomainError("Invalid DAFPCON1 artifact type.", code="invalid_connectivity_pack", status_code=422)
    if codec_code not in CONNECTIVITY_CODEC_CODE_TO_NAME or reserved != 0:
        raise DomainError("Invalid DAFPCON1 codec or reserved header bits.", code="invalid_connectivity_pack", status_code=422)
    if body_len != len(raw) - CONNECTIVITY_PACK_HEADER_SIZE:
        raise DomainError("DAFPCON1 body length mismatch.", code="invalid_connectivity_pack", status_code=422)
    return version, artifact_type, codec_code, raw[CONNECTIVITY_PACK_HEADER_SIZE:]


def compress_connectivity_body(raw: bytes, *, codec: str = "zlib") -> bytes:
    if codec == "raw":
        return raw
    if codec == "zlib":
        return zlib.compress(raw, level=6)
    if codec == "lzma":
        dict_size = min(max(65536, len(raw)), 2 * 1024 * 1024)
        filters = [{"id": lzma.FILTER_LZMA2, "preset": 3, "dict_size": dict_size}]
        return lzma.compress(raw, format=lzma.FORMAT_RAW, filters=filters)
    raise DomainError(f"Unsupported DAFPCON1 codec: {codec}", code="invalid_connectivity_pack", status_code=422)


def _decompress_bounded(data: bytes, codec_code: int, max_bytes: int) -> bytes:
    if codec_code == CONNECTIVITY_CODEC_RAW:
        if len(data) > max_bytes:
            raise DomainError("DAFPCON1 payload exceeds uncompressed limit.", code="invalid_connectivity_pack", status_code=422)
        return data
    if codec_code == CONNECTIVITY_CODEC_ZLIB:
        dobj = zlib.decompressobj()
        out = dobj.decompress(data, max_bytes + 1)
        if len(out) > max_bytes or dobj.unconsumed_tail:
            raise DomainError("DAFPCON1 zlib payload exceeds uncompressed limit.", code="invalid_connectivity_pack", status_code=422)
        tail = dobj.flush()
        if len(out) + len(tail) > max_bytes:
            raise DomainError("DAFPCON1 zlib payload exceeds uncompressed limit.", code="invalid_connectivity_pack", status_code=422)
        return out + tail
    if codec_code == CONNECTIVITY_CODEC_LZMA:
        dobj = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_LZMA2}])
        out = dobj.decompress(data, max_length=max_bytes + 1)
        if len(out) > max_bytes or not dobj.eof:
            raise DomainError("DAFPCON1 lzma payload exceeds uncompressed limit.", code="invalid_connectivity_pack", status_code=422)
        return out
    raise DomainError("Unsupported DAFPCON1 codec code.", code="invalid_connectivity_pack", status_code=422)


def decompress_connectivity_chunk_raw(frame_bytes: bytes) -> bytes:
    _, atype, codec_code, body = unpack_connectivity_frame(frame_bytes)
    if atype != CONNECTIVITY_ARTIFACT_TYPE_CHUNK:
        raise DomainError("Expected DAFPCON1 chunk artifact.", code="invalid_connectivity_pack", status_code=422)
    return _decompress_bounded(body, codec_code, MAX_CONNECTIVITY_CHUNK_RAW_BYTES)


# ---------------------------------------------------------------------------
# Index Manifest Models (Pydantic extra="forbid")
# ---------------------------------------------------------------------------

class ConnectivityChunkRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sha256: str = Field(min_length=64, max_length=64)
    byte_length: int = Field(gt=0, le=MAX_CONNECTIVITY_PACK_ARTIFACT_BYTES)
    raw_byte_length: int = Field(gt=0, le=MAX_CONNECTIVITY_CHUNK_RAW_BYTES)
    net_count: int = Field(gt=0)
    node_count: int = Field(gt=0)
    pin_conn_count: int = Field(gt=0)
    first_net: str = Field(min_length=1, max_length=2048)
    last_net: str = Field(min_length=1, max_length=2048)

    @model_validator(mode="after")
    def _validate(self) -> "ConnectivityChunkRef":
        if self.first_net > self.last_net:
            raise ValueError("first_net must be <= last_net.")
        return self


class ConnectivityPackTotals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    net_count: int = Field(ge=0)
    node_count: int = Field(ge=0)
    macro_count: int = Field(ge=0)
    ff_count: int = Field(ge=0)
    lat_count: int = Field(ge=0)
    std_count: int = Field(ge=0)
    port_count: int = Field(ge=0)
    pin_conn_count: int = Field(ge=0)
    chunk_count: int = Field(ge=0)
    compressed_bytes: int = Field(ge=0)
    raw_bytes: int = Field(ge=0)


class ConnectivityPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.fp-connectivity"] = CONNECTIVITY_PACK_FORMAT
    format_version: Literal[1] = CONNECTIVITY_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=128)
    fp_ver: str = Field(min_length=1, max_length=128)
    design_stage: str | None = Field(default=None, max_length=64)
    die_bbox_um: tuple[float, float, float, float]
    dbu_per_micron: int = Field(gt=0, le=1_000_000)
    codec: Literal["raw", "zlib", "lzma"] = "zlib"
    include_clock_nets: bool = False
    high_fanout_threshold: int = Field(default=DEFAULT_HIGH_FANOUT_THRESHOLD, ge=4, le=65_536)
    totals: ConnectivityPackTotals
    chunks: list[ConnectivityChunkRef] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate(self) -> "ConnectivityPackIndex":
        if not _is_printable(self.pack_id) or not _is_printable(self.fp_ver):
            raise ValueError("pack_id and fp_ver must contain printable ASCII.")
        x0, y0, x1, y1 = self.die_bbox_um
        if not (math.isfinite(x0) and math.isfinite(y0) and math.isfinite(x1) and math.isfinite(y1)):
            raise ValueError("die_bbox_um must be finite.")
        if x1 <= x0 or y1 <= y0:
            raise ValueError("die_bbox_um must have positive width and height.")
        if len(self.chunks) != self.totals.chunk_count:
            raise ValueError("chunks length must match totals.chunk_count.")
        return self


def encode_connectivity_index_artifact(index: ConnectivityPackIndex) -> bytes:
    payload = index.model_dump_json(exclude_none=False).encode("utf-8")
    compressed = zlib.compress(payload, level=6)
    return pack_connectivity_frame(CONNECTIVITY_ARTIFACT_TYPE_INDEX, compressed, codec="zlib")


def decode_connectivity_index_artifact(raw: bytes) -> ConnectivityPackIndex:
    _, atype, codec_code, body = unpack_connectivity_frame(raw)
    if atype != CONNECTIVITY_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected DAFPCON1 index artifact.", code="invalid_connectivity_pack", status_code=422)
    json_bytes = _decompress_bounded(body, codec_code, MAX_CONNECTIVITY_INDEX_UNCOMPRESSED_BYTES)
    try:
        parsed = json.loads(json_bytes.decode("utf-8"))
    except Exception as exc:
        raise DomainError(f"Invalid DAFPCON1 index JSON: {exc}", code="invalid_connectivity_pack", status_code=422) from exc
    try:
        return ConnectivityPackIndex.model_validate(parsed)
    except Exception as exc:
        raise DomainError(f"Invalid DAFPCON1 index schema: {exc}", code="invalid_connectivity_pack", status_code=422) from exc


# ---------------------------------------------------------------------------
# Chunk Encode / Decode
# ---------------------------------------------------------------------------

@dataclass(slots=True)
class ConnectivityNodeSpec:
    name: str
    kind: int  # CONN_NODE_*
    x_q: int  # u16
    y_q: int  # u16


@dataclass(slots=True)
class ConnectivityPinConn:
    node_name: str
    dir_code: int  # CONN_DIR_*
    pin_name: str = ""
    pin_dx_q: int = 0
    pin_dy_q: int = 0


@dataclass(slots=True)
class ConnectivityNetRecord:
    net_name: str
    flags: int
    conns: list[ConnectivityPinConn]


@dataclass(slots=True)
class BuiltConnectivityChunk:
    sha256: str
    frame_bytes: bytes
    raw_byte_length: int
    net_count: int
    node_count: int
    pin_conn_count: int
    first_net: str
    last_net: str


@dataclass(slots=True)
class BuiltConnectivityPack:
    index: ConnectivityPackIndex
    index_bytes: bytes
    index_sha256: str
    chunks: list[BuiltConnectivityChunk]


def encode_connectivity_chunk_raw(
    nets: Sequence[ConnectivityNetRecord],
    node_map: dict[str, ConnectivityNodeSpec],
) -> tuple[bytes, int, int]:
    """Encode a sorted slice of nets into a self-contained `CONC` v1 raw body.

    Returns `(raw_bytes, local_node_count, pin_conn_count)`.
    """
    if not nets:
        raise ValueError("Cannot encode empty connectivity chunk.")

    # Collect unique local nodes and sort lexicographically by name for canonical front-coding
    local_node_names_set: set[str] = set()
    pin_name_set: set[str] = set()
    for net in nets:
        for c in net.conns:
            local_node_names_set.add(c.node_name)
            if c.pin_name:
                pin_name_set.add(c.pin_name)

    local_node_names = sorted(local_node_names_set)
    local_node_idx = {name: i for i, name in enumerate(local_node_names)}

    node_kinds = bytearray(len(local_node_names))
    node_x_q = array("H")
    node_y_q = array("H")
    for i, nm in enumerate(local_node_names):
        spec = node_map[nm]
        node_kinds[i] = spec.kind & 0xFF
        node_x_q.append(spec.x_q & 0xFFFF)
        node_y_q.append(spec.y_q & 0xFFFF)

    # Pin table: index 0 is always "" (empty)
    pin_table = [""] + sorted(pin_name_set)
    pin_idx_map = {pn: i for i, pn in enumerate(pin_table)}

    # Sort nets lexicographically by net_name
    sorted_nets = sorted(nets, key=lambda n: n.net_name)
    net_names = [n.net_name for n in sorted_nets]
    net_flags = bytearray(len(sorted_nets))
    net_conn_counts: list[int] = []

    conn_node_deltas: list[int] = []
    conn_dir_pin: list[int] = []
    conn_dx: list[int] = []
    conn_dy: list[int] = []

    for i, net in enumerate(sorted_nets):
        net_flags[i] = net.flags & 0xFF
        # Sort connections canonically by (local_node_idx, dir_code, pin_idx, dx, dy)
        entries: list[tuple[int, int, int, int, int]] = []
        for c in net.conns:
            entries.append((
                local_node_idx[c.node_name],
                c.dir_code & 0x3,
                pin_idx_map.get(c.pin_name, 0),
                int(c.pin_dx_q),
                int(c.pin_dy_q),
            ))
        entries.sort()
        net_conn_counts.append(len(entries))
        prev_nid = 0
        for nid, dcode, pidx, dx, dy in entries:
            conn_node_deltas.append(nid - prev_nid)
            prev_nid = nid
            conn_dir_pin.append((pidx << 2) | dcode)
            conn_dx.append(dx)
            conn_dy.append(dy)

    total_conns = len(conn_node_deltas)
    buf = bytearray()
    buf.extend(
        CONNECTIVITY_CHUNK_BODY_HEADER.pack(
            CONNECTIVITY_CHUNK_BODY_MAGIC,
            CONNECTIVITY_CHUNK_BODY_VERSION,
            len(sorted_nets),
            len(local_node_names),
            total_conns,
        )
    )
    # Stream 0: local nodes
    buf.extend(_encode_front_coded_strings(local_node_names))
    buf.extend(node_kinds)
    buf.extend(_arr_to_le_bytes(node_x_q))
    buf.extend(_arr_to_le_bytes(node_y_q))
    # Stream 1: pin table
    buf.extend(_encode_string_table(pin_table))
    # Stream 2: nets + connections
    buf.extend(_encode_front_coded_strings(net_names))
    buf.extend(net_flags)
    buf.extend(_encode_uvarints(net_conn_counts))
    buf.extend(_encode_uvarints(conn_node_deltas))
    buf.extend(_encode_uvarints(conn_dir_pin))
    buf.extend(_encode_svarints(conn_dx))
    buf.extend(_encode_svarints(conn_dy))
    return bytes(buf), len(local_node_names), total_conns


@dataclass(slots=True)
class DecodedConnectivityChunk:
    node_names: list[str]
    node_kinds: bytearray
    node_x_q: array
    node_y_q: array
    pin_table: list[str]
    net_names: list[str]
    net_flags: bytearray
    net_conn_counts: list[int]
    conn_node_indices: array  # u32 local node idx (reconstructed from per-net deltas)
    conn_dir_pin: list[int]
    conn_pin_dx_q: list[int]
    conn_pin_dy_q: list[int]


def decode_connectivity_chunk_raw(raw: bytes) -> DecodedConnectivityChunk:
    if len(raw) < CONNECTIVITY_CHUNK_BODY_HEADER.size:
        raise DomainError("Truncated DAFPCON1 chunk body.", code="invalid_connectivity_pack", status_code=422)
    magic, ver, net_count, node_count, pin_conn_count = CONNECTIVITY_CHUNK_BODY_HEADER.unpack_from(raw, 0)
    if magic != CONNECTIVITY_CHUNK_BODY_MAGIC or ver != CONNECTIVITY_CHUNK_BODY_VERSION:
        raise DomainError("Invalid DAFPCON1 chunk body header.", code="invalid_connectivity_pack", status_code=422)

    mv = memoryview(raw)
    pos = CONNECTIVITY_CHUNK_BODY_HEADER.size

    # Stream 0: nodes
    node_names, pos = _decode_front_coded_strings(mv, pos, node_count)
    if pos + node_count + node_count * 4 > len(mv):
        raise DomainError("Truncated DAFPCON1 node arrays.", code="invalid_connectivity_pack", status_code=422)
    node_kinds = bytearray(mv[pos : pos + node_count])
    pos += node_count
    node_x_q = _arr_from_le_bytes("H", mv[pos : pos + node_count * 2])
    pos += node_count * 2
    node_y_q = _arr_from_le_bytes("H", mv[pos : pos + node_count * 2])
    pos += node_count * 2

    # Stream 1: pin table
    pin_table, pos = _decode_string_table(mv, pos)

    # Stream 2: nets + connections
    net_names, pos = _decode_front_coded_strings(mv, pos, net_count)
    if pos + net_count > len(mv):
        raise DomainError("Truncated DAFPCON1 net flags.", code="invalid_connectivity_pack", status_code=422)
    net_flags = bytearray(mv[pos : pos + net_count])
    pos += net_count

    net_conn_counts, pos = _decode_uvarints(mv, pos, net_count)
    conn_deltas, pos = _decode_uvarints(mv, pos, pin_conn_count)
    conn_dir_pin, pos = _decode_uvarints(mv, pos, pin_conn_count)
    conn_dx, pos = _decode_svarints(mv, pos, pin_conn_count)
    conn_dy, pos = _decode_svarints(mv, pos, pin_conn_count)

    # Reconstruct local node indices from per-net deltas
    conn_node_indices = array("I")
    idx_cursor = 0
    for ccnt in net_conn_counts:
        if idx_cursor + ccnt > pin_conn_count:
            raise DomainError("DAFPCON1 net connection counts overflow.", code="invalid_connectivity_pack", status_code=422)
        acc = 0
        for k in range(ccnt):
            acc += conn_deltas[idx_cursor + k]
            if acc >= node_count:
                raise DomainError("DAFPCON1 connection node index out of range.", code="invalid_connectivity_pack", status_code=422)
            conn_node_indices.append(acc)
        idx_cursor += ccnt
    if idx_cursor != pin_conn_count:
        raise DomainError("DAFPCON1 net connection count sum mismatch.", code="invalid_connectivity_pack", status_code=422)

    return DecodedConnectivityChunk(
        node_names=node_names,
        node_kinds=node_kinds,
        node_x_q=node_x_q,
        node_y_q=node_y_q,
        pin_table=pin_table,
        net_names=net_names,
        net_flags=net_flags,
        net_conn_counts=net_conn_counts,
        conn_node_indices=conn_node_indices,
        conn_dir_pin=conn_dir_pin,
        conn_pin_dx_q=conn_dx,
        conn_pin_dy_q=conn_dy,
    )


def build_connectivity_pack(
    *,
    pack_id: str,
    fp_ver: str,
    design_stage: str | None,
    die_bbox_um: tuple[float, float, float, float],
    dbu_per_micron: int,
    nets: Sequence[ConnectivityNetRecord],
    node_map: dict[str, ConnectivityNodeSpec],
    codec: Literal["raw", "zlib", "lzma"] = "zlib",
    include_clock_nets: bool = False,
    high_fanout_threshold: int = DEFAULT_HIGH_FANOUT_THRESHOLD,
) -> BuiltConnectivityPack:
    """Build a canonical CDC-chunked `DAFPCON1` pack ready for CAS upload or local dry-run."""
    sorted_nets = sorted(nets, key=lambda n: n.net_name)

    chunks: list[BuiltConnectivityChunk] = []
    cur_batch: list[ConnectivityNetRecord] = []
    cur_est_bytes = 0

    def _flush_batch(batch: list[ConnectivityNetRecord]) -> None:
        if not batch:
            return
        raw_body, n_nodes, n_conns = encode_connectivity_chunk_raw(batch, node_map)
        comp_body = compress_connectivity_body(raw_body, codec=codec)
        frame = pack_connectivity_frame(CONNECTIVITY_ARTIFACT_TYPE_CHUNK, comp_body, codec=codec)
        csha = sha256(frame).hexdigest()
        chunks.append(
            BuiltConnectivityChunk(
                sha256=csha,
                frame_bytes=frame,
                raw_byte_length=len(raw_body),
                net_count=len(batch),
                node_count=n_nodes,
                pin_conn_count=n_conns,
                first_net=batch[0].net_name,
                last_net=batch[-1].net_name,
            )
        )

    for net in sorted_nets:
        est = 24 + len(net.net_name) + len(net.conns) * 20
        if cur_batch and (cur_est_bytes + est > CDC_MAX_CHUNK_RAW_BYTES or should_cut_connectivity_chunk(net.net_name, cur_est_bytes)):
            _flush_batch(cur_batch)
            cur_batch = []
            cur_est_bytes = 0
        cur_batch.append(net)
        cur_est_bytes += est
    _flush_batch(cur_batch)

    # Count distinct nodes participating in at least one net
    used_nodes: set[str] = set()
    total_conns = 0
    for net in sorted_nets:
        total_conns += len(net.conns)
        for c in net.conns:
            used_nodes.add(c.node_name)

    kind_counts = [0, 0, 0, 0, 0]
    for nm in used_nodes:
        spec = node_map.get(nm)
        if spec is not None and 0 <= spec.kind < 5:
            kind_counts[spec.kind] += 1

    chunk_refs = [
        ConnectivityChunkRef(
            sha256=c.sha256,
            byte_length=len(c.frame_bytes),
            raw_byte_length=c.raw_byte_length,
            net_count=c.net_count,
            node_count=c.node_count,
            pin_conn_count=c.pin_conn_count,
            first_net=c.first_net,
            last_net=c.last_net,
        )
        for c in chunks
    ]
    totals = ConnectivityPackTotals(
        net_count=len(sorted_nets),
        node_count=len(used_nodes),
        std_count=kind_counts[CONN_NODE_STD],
        ff_count=kind_counts[CONN_NODE_FF],
        lat_count=kind_counts[CONN_NODE_LAT],
        macro_count=kind_counts[CONN_NODE_MACRO],
        port_count=kind_counts[CONN_NODE_PORT],
        pin_conn_count=total_conns,
        chunk_count=len(chunks),
        compressed_bytes=sum(len(c.frame_bytes) for c in chunks),
        raw_bytes=sum(c.raw_byte_length for c in chunks),
    )
    index = ConnectivityPackIndex(
        pack_id=pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        die_bbox_um=die_bbox_um,
        dbu_per_micron=dbu_per_micron,
        codec=codec,
        include_clock_nets=include_clock_nets,
        high_fanout_threshold=high_fanout_threshold,
        totals=totals,
        chunks=chunk_refs,
    )
    index_bytes = encode_connectivity_index_artifact(index)
    index_sha = sha256(index_bytes).hexdigest()
    return BuiltConnectivityPack(
        index=index,
        index_bytes=index_bytes,
        index_sha256=index_sha,
        chunks=chunks,
    )


# ---------------------------------------------------------------------------
# In-Memory Bipartite CSR Graph & Fast Flyline Query Engine
# ---------------------------------------------------------------------------

@dataclass
class ConnectivityGraph:
    """Compact in-memory Node <-> Net bipartite CSR graph for millisecond Data Flyline queries."""

    die_bbox_um: tuple[float, float, float, float]
    node_names: list[str]
    name_to_id: dict[str, int]
    node_kinds: bytearray
    node_x_um: array  # float32
    node_y_um: array  # float32

    pin_names: list[str]
    net_names: list[str]
    net_flags: bytearray
    net_fanouts: array  # u32 (receiver count per net)

    # Net -> Drivers CSR
    net_drv_offsets: array  # u32 (len = n_nets + 1)
    net_drv_nodes: array  # u32
    net_drv_pins: array  # u32 (index into pin_names)
    net_drv_dx: array  # float32 (um offset from node center)
    net_drv_dy: array  # float32

    # Net -> Loads CSR
    net_load_offsets: array  # u32 (len = n_nets + 1)
    net_load_nodes: array  # u32
    net_load_pins: array  # u32
    net_load_dx: array  # float32
    net_load_dy: array  # float32

    # Node -> Outgoing (driven) nets CSR (stores net_id + driver pin info on that net)
    node_out_offsets: array  # u32 (len = n_nodes + 1)
    node_out_nets: array  # u32
    node_out_pins: array  # u32
    node_out_dx: array  # float32
    node_out_dy: array  # float32

    # Node -> Incoming (received) nets CSR (stores net_id + load pin info on that net)
    node_in_offsets: array  # u32 (len = n_nodes + 1)
    node_in_nets: array  # u32
    node_in_pins: array  # u32
    node_in_dx: array  # float32
    node_in_dy: array  # float32

    approx_bytes: int = 0

    @classmethod
    def from_raw_chunks(
        cls,
        index: ConnectivityPackIndex,
        raw_chunk_bodies: Sequence[bytes],
    ) -> "ConnectivityGraph":
        x0, y0, x1, y1 = index.die_bbox_um
        span_x = max(x1 - x0, 1e-6)
        span_y = max(y1 - y0, 1e-6)
        scale_x = span_x / 65535.0
        scale_y = span_y / 65535.0

        node_names: list[str] = []
        name_to_id: dict[str, int] = {}
        node_kinds = bytearray()
        node_x_um = array("f")
        node_y_um = array("f")

        pin_names: list[str] = [""]
        pin_to_id: dict[str, int] = {"": 0}

        net_names: list[str] = []
        net_flags = bytearray()
        net_fanouts = array("I")

        # Temporary flat arrays while assembling CSR
        net_drv_offsets = array("I", [0])
        net_drv_nodes = array("I")
        net_drv_pins = array("I")
        net_drv_dx = array("f")
        net_drv_dy = array("f")

        net_load_offsets = array("I", [0])
        net_load_nodes = array("I")
        net_load_pins = array("I")
        net_load_dx = array("f")
        net_load_dy = array("f")

        # Count degrees for node -> net CSR
        node_out_deg: list[int] = []
        node_in_deg: list[int] = []

        # Temporary edge lists for node -> net (built cleanly in 2nd pass from net CSR)
        for raw_body in raw_chunk_bodies:
            ch = decode_connectivity_chunk_raw(raw_body)
            # Map local nodes -> global node IDs
            local_to_global = array("I")
            for li, nm in enumerate(ch.node_names):
                gid = name_to_id.get(nm)
                if gid is None:
                    gid = len(node_names)
                    name_to_id[nm] = gid
                    node_names.append(nm)
                    node_kinds.append(ch.node_kinds[li])
                    node_x_um.append(dequantize_coord_u16(ch.node_x_q[li], x0, x1))
                    node_y_um.append(dequantize_coord_u16(ch.node_y_q[li], y0, y1))
                    node_out_deg.append(0)
                    node_in_deg.append(0)
                local_to_global.append(gid)

            # Map local pin names -> global pin IDs
            local_pin_to_global = array("I")
            for pnm in ch.pin_table:
                pid = pin_to_id.get(pnm)
                if pid is None:
                    pid = len(pin_names)
                    pin_to_id[pnm] = pid
                    pin_names.append(pnm)
                local_pin_to_global.append(pid)

            cursor = 0
            for ni, net_name in enumerate(ch.net_names):
                ccnt = ch.net_conn_counts[ni]
                nflag = ch.net_flags[ni]
                net_names.append(net_name)
                net_flags.append(nflag)

                drv_start = len(net_drv_nodes)
                load_start = len(net_load_nodes)
                for k in range(ccnt):
                    ci = cursor + k
                    g_nid = local_to_global[ch.conn_node_indices[ci]]
                    dp = ch.conn_dir_pin[ci]
                    dcode = dp & 0x3
                    l_pidx = dp >> 2
                    g_pid = local_pin_to_global[l_pidx] if l_pidx < len(local_pin_to_global) else 0
                    dx_um = ch.conn_pin_dx_q[ci] * scale_x
                    dy_um = ch.conn_pin_dy_q[ci] * scale_y

                    is_drv = dcode in (CONN_DIR_OUTPUT, CONN_DIR_INOUT, CONN_DIR_FEEDTHRU)
                    is_load = dcode in (CONN_DIR_INPUT, CONN_DIR_INOUT, CONN_DIR_FEEDTHRU)
                    if is_drv:
                        net_drv_nodes.append(g_nid)
                        net_drv_pins.append(g_pid)
                        net_drv_dx.append(dx_um)
                        net_drv_dy.append(dy_um)
                        node_out_deg[g_nid] += 1
                    if is_load:
                        net_load_nodes.append(g_nid)
                        net_load_pins.append(g_pid)
                        net_load_dx.append(dx_um)
                        net_load_dy.append(dy_um)
                        node_in_deg[g_nid] += 1
                cursor += ccnt
                net_drv_offsets.append(len(net_drv_nodes))
                net_load_offsets.append(len(net_load_nodes))
                net_fanouts.append(len(net_load_nodes) - load_start)

        n_nodes = len(node_names)
        n_nets = len(net_names)

        # Build Node -> Outgoing nets CSR
        node_out_offsets = array("I", [0]) * (n_nodes + 1)
        acc = 0
        for i in range(n_nodes):
            node_out_offsets[i] = acc
            acc += node_out_deg[i]
        node_out_offsets[n_nodes] = acc
        total_out = acc

        node_out_nets = array("I", [0]) * total_out
        node_out_pins = array("I", [0]) * total_out
        node_out_dx = array("f", [0.0]) * total_out
        node_out_dy = array("f", [0.0]) * total_out
        out_cursor = array("I", node_out_offsets[:-1])

        for net_id in range(n_nets):
            s = net_drv_offsets[net_id]
            e = net_drv_offsets[net_id + 1]
            for j in range(s, e):
                nid = net_drv_nodes[j]
                pos = out_cursor[nid]
                out_cursor[nid] = pos + 1
                node_out_nets[pos] = net_id
                node_out_pins[pos] = net_drv_pins[j]
                node_out_dx[pos] = net_drv_dx[j]
                node_out_dy[pos] = net_drv_dy[j]

        # Build Node -> Incoming nets CSR
        node_in_offsets = array("I", [0]) * (n_nodes + 1)
        acc = 0
        for i in range(n_nodes):
            node_in_offsets[i] = acc
            acc += node_in_deg[i]
        node_in_offsets[n_nodes] = acc
        total_in = acc

        node_in_nets = array("I", [0]) * total_in
        node_in_pins = array("I", [0]) * total_in
        node_in_dx = array("f", [0.0]) * total_in
        node_in_dy = array("f", [0.0]) * total_in
        in_cursor = array("I", node_in_offsets[:-1])

        for net_id in range(n_nets):
            s = net_load_offsets[net_id]
            e = net_load_offsets[net_id + 1]
            for j in range(s, e):
                nid = net_load_nodes[j]
                pos = in_cursor[nid]
                in_cursor[nid] = pos + 1
                node_in_nets[pos] = net_id
                node_in_pins[pos] = net_load_pins[j]
                node_in_dx[pos] = net_load_dx[j]
                node_in_dy[pos] = net_load_dy[j]

        approx = (
            sum(len(s) + 48 for s in node_names)
            + sum(len(s) + 48 for s in net_names)
            + len(node_kinds)
            + len(net_flags)
            + (len(node_x_um) + len(node_y_um) + len(net_fanouts)) * 4
            + (len(net_drv_nodes) + len(net_load_nodes) + total_out + total_in) * 16
        )
        return cls(
            die_bbox_um=index.die_bbox_um,
            node_names=node_names,
            name_to_id=name_to_id,
            node_kinds=node_kinds,
            node_x_um=node_x_um,
            node_y_um=node_y_um,
            pin_names=pin_names,
            net_names=net_names,
            net_flags=net_flags,
            net_fanouts=net_fanouts,
            net_drv_offsets=net_drv_offsets,
            net_drv_nodes=net_drv_nodes,
            net_drv_pins=net_drv_pins,
            net_drv_dx=net_drv_dx,
            net_drv_dy=net_drv_dy,
            net_load_offsets=net_load_offsets,
            net_load_nodes=net_load_nodes,
            net_load_pins=net_load_pins,
            net_load_dx=net_load_dx,
            net_load_dy=net_load_dy,
            node_out_offsets=node_out_offsets,
            node_out_nets=node_out_nets,
            node_out_pins=node_out_pins,
            node_out_dx=node_out_dx,
            node_out_dy=node_out_dy,
            node_in_offsets=node_in_offsets,
            node_in_nets=node_in_nets,
            node_in_pins=node_in_pins,
            node_in_dx=node_in_dx,
            node_in_dy=node_in_dy,
            approx_bytes=approx,
        )

    def resolve_target_id(self, raw_name: str) -> int | None:
        nid = self.name_to_id.get(raw_name)
        if nid is not None:
            return nid
        stripped = raw_name.strip().lstrip("/")
        if stripped != raw_name:
            nid = self.name_to_id.get(stripped)
            if nid is not None:
                return nid
        return None


def _module_group_key(name: str, kind: int, depth: int = 2) -> str:
    if kind == CONN_NODE_PORT:
        return "IO_PORTS"
    if kind == CONN_NODE_MACRO:
        return name
    parts = [p for p in name.split("/") if p]
    if len(parts) <= 1:
        return parts[0] if parts else name
    return "/".join(parts[: min(depth, len(parts) - 1)])


def query_connectivity_flylines(
    graph: ConnectivityGraph,
    *,
    targets: Sequence[str],
    mode: Literal["through_combi", "direct_1hop", "multi_hop"] = "through_combi",
    direction: Literal["both", "fanin", "fanout"] = "both",
    max_depth: int = 16,
    max_fanout: int = 64,
    max_lines: int = 600,
    include_clock: bool = False,
    include_port: bool = True,
    endpoint_kinds: Sequence[str] | None = None,
    min_distance_um: float = 0.0,
    bundle_by_module: bool = False,
    max_visited_per_target: int = 25_000,
) -> dict[str, Any]:
    """Compute Fusion-Compiler-style Data Flylines for one or more selected cells/macros/ports."""
    t0 = time.perf_counter()

    allowed_endpoint_codes: set[int] | None = None
    if endpoint_kinds:
        allowed_endpoint_codes = {
            CONN_NODE_KIND_TO_CODE[k]
            for k in endpoint_kinds
            if k in CONN_NODE_KIND_TO_CODE
        }

    resolved_targets: list[dict[str, Any]] = []
    target_ids: list[int] = []
    missing_targets: list[str] = []
    seen_target_ids: set[int] = set()

    for raw_t in targets:
        nid = graph.resolve_target_id(raw_t)
        if nid is None:
            missing_targets.append(raw_t)
            continue
        if nid in seen_target_ids:
            continue
        seen_target_ids.add(nid)
        target_ids.append(nid)
        resolved_targets.append({
            "name": graph.node_names[nid],
            "kind": CONN_NODE_KIND_NAMES[graph.node_kinds[nid]],
            "x_um": round(float(graph.node_x_um[nid]), 3),
            "y_um": round(float(graph.node_y_um[nid]), 3),
        })

    want_fanin = direction in ("both", "fanin")
    want_fanout = direction in ("both", "fanout")
    eff_depth = 1 if mode == "direct_1hop" else max(1, min(int(max_depth), 32))
    eff_max_fanout = max(1, int(max_fanout))

    # Deduplicated candidate lines keyed by (dir_tag, src_id, dst_id, src_pin_id, dst_pin_id)
    # Wait: for macro pins we keep pin distinction so different bus pins show separately,
    # while reconvergent combi paths between the exact same (target_pin, endpoint_pin) merge into weight++
    line_records: dict[tuple[str, int, int, int, int], dict[str, Any]] = {}
    skipped_high_fanout_nets: set[int] = set()
    skipped_clock_nets: set[int] = set()

    node_kinds = graph.node_kinds
    node_x = graph.node_x_um
    node_y = graph.node_y_um
    net_flags = graph.net_flags
    net_fanouts = graph.net_fanouts

    def _net_allowed(net_id: int) -> bool:
        if not include_clock and (net_flags[net_id] & CONN_NET_FLAG_CLOCK):
            skipped_clock_nets.add(net_id)
            return False
        if net_fanouts[net_id] > eff_max_fanout:
            skipped_high_fanout_nets.add(net_id)
            return False
        return True

    def _endpoint_allowed(nid: int) -> bool:
        k = node_kinds[nid]
        if not include_port and k == CONN_NODE_PORT:
            return False
        if allowed_endpoint_codes is not None and k not in allowed_endpoint_codes:
            return False
        return True

    def _record_line(
        *,
        dir_label: str,
        src_id: int,
        src_pin_id: int,
        src_dx: float,
        src_dy: float,
        dst_id: int,
        dst_pin_id: int,
        dst_dx: float,
        dst_dy: float,
        hops: int,
        net_id: int,
    ) -> None:
        sx = float(node_x[src_id]) + src_dx
        sy = float(node_y[src_id]) + src_dy
        dx = float(node_x[dst_id]) + dst_dx
        dy = float(node_y[dst_id]) + dst_dy
        dist = abs(dx - sx) + abs(dy - sy)
        if dist < min_distance_um:
            return
        # Merge reconvergent paths between same (dir, src, dst, target_pin)
        key = (dir_label, src_id, dst_id, src_pin_id, dst_pin_id)
        prev = line_records.get(key)
        if prev is not None:
            prev["weight"] += 1
            if hops < prev["hops"]:
                prev["hops"] = hops
                prev["net_name"] = graph.net_names[net_id]
            return
        line_records[key] = {
            "direction": dir_label,
            "src_name": graph.node_names[src_id],
            "src_kind": CONN_NODE_KIND_NAMES[node_kinds[src_id]],
            "src_x_um": round(float(node_x[src_id]), 3),
            "src_y_um": round(float(node_y[src_id]), 3),
            "src_pin": graph.pin_names[src_pin_id],
            "src_pin_dx_um": round(src_dx, 3),
            "src_pin_dy_um": round(src_dy, 3),
            "dst_name": graph.node_names[dst_id],
            "dst_kind": CONN_NODE_KIND_NAMES[node_kinds[dst_id]],
            "dst_x_um": round(float(node_x[dst_id]), 3),
            "dst_y_um": round(float(node_y[dst_id]), 3),
            "dst_pin": graph.pin_names[dst_pin_id],
            "dst_pin_dx_um": round(dst_dx, 3),
            "dst_pin_dy_um": round(dst_dy, 3),
            "hops": hops,
            "net_name": graph.net_names[net_id],
            "distance_um": round(dist, 2),
            "weight": 1,
        }

    for tid in target_ids:
        # ---- FANOUT (tid -> downstream) ----
        if want_fanout:
            # Queue entries: (curr_node, depth, origin_pin_id, origin_dx, origin_dy, first_net_id)
            visited_out: set[int] = {tid}
            q_out: deque[tuple[int, int, int, float, float, int]] = deque()
            s_net = graph.node_out_offsets[tid]
            e_net = graph.node_out_offsets[tid + 1]
            for j in range(s_net, e_net):
                net_id = graph.node_out_nets[j]
                if not _net_allowed(net_id):
                    continue
                t_pin = graph.node_out_pins[j]
                t_dx = float(graph.node_out_dx[j])
                t_dy = float(graph.node_out_dy[j])
                ls = graph.net_load_offsets[net_id]
                le = graph.net_load_offsets[net_id + 1]
                for lk in range(ls, le):
                    nxt = graph.net_load_nodes[lk]
                    if nxt == tid:
                        continue
                    nxt_kind = node_kinds[nxt]
                    nxt_pin = graph.net_load_pins[lk]
                    nxt_dx = float(graph.net_load_dx[lk])
                    nxt_dy = float(graph.net_load_dy[lk])
                    is_stop = (mode == "direct_1hop") or (nxt_kind != CONN_NODE_STD)
                    if is_stop or mode == "multi_hop":
                        if _endpoint_allowed(nxt):
                            _record_line(
                                dir_label="fanout",
                                src_id=tid,
                                src_pin_id=t_pin,
                                src_dx=t_dx,
                                src_dy=t_dy,
                                dst_id=nxt,
                                dst_pin_id=nxt_pin,
                                dst_dx=nxt_dx,
                                dst_dy=nxt_dy,
                                hops=1,
                                net_id=net_id,
                            )
                    if not is_stop and eff_depth > 1 and nxt not in visited_out and len(visited_out) < max_visited_per_target:
                        visited_out.add(nxt)
                        q_out.append((nxt, 1, t_pin, t_dx, t_dy, net_id))

            while q_out:
                cur, depth, orig_pin, orig_dx, orig_dy, first_net = q_out.popleft()
                if depth >= eff_depth:
                    continue
                cs = graph.node_out_offsets[cur]
                ce = graph.node_out_offsets[cur + 1]
                for j in range(cs, ce):
                    net_id = graph.node_out_nets[j]
                    if not _net_allowed(net_id):
                        continue
                    ls = graph.net_load_offsets[net_id]
                    le = graph.net_load_offsets[net_id + 1]
                    for lk in range(ls, le):
                        nxt = graph.net_load_nodes[lk]
                        if nxt == tid or nxt == cur:
                            continue
                        nxt_kind = node_kinds[nxt]
                        nxt_pin = graph.net_load_pins[lk]
                        nxt_dx = float(graph.net_load_dx[lk])
                        nxt_dy = float(graph.net_load_dy[lk])
                        is_endpoint = nxt_kind != CONN_NODE_STD
                        if is_endpoint or mode == "multi_hop":
                            if _endpoint_allowed(nxt):
                                _record_line(
                                    dir_label="fanout",
                                    src_id=tid,
                                    src_pin_id=orig_pin,
                                    src_dx=orig_dx,
                                    src_dy=orig_dy,
                                    dst_id=nxt,
                                    dst_pin_id=nxt_pin,
                                    dst_dx=nxt_dx,
                                    dst_dy=nxt_dy,
                                    hops=depth + 1,
                                    net_id=first_net,
                                )
                        if not is_endpoint and depth + 1 < eff_depth and nxt not in visited_out and len(visited_out) < max_visited_per_target:
                            visited_out.add(nxt)
                            q_out.append((nxt, depth + 1, orig_pin, orig_dx, orig_dy, first_net))

        # ---- FANIN (upstream -> tid) ----
        if want_fanin:
            visited_in: set[int] = {tid}
            q_in: deque[tuple[int, int, int, float, float, int]] = deque()
            s_net = graph.node_in_offsets[tid]
            e_net = graph.node_in_offsets[tid + 1]
            for j in range(s_net, e_net):
                net_id = graph.node_in_nets[j]
                if not _net_allowed(net_id):
                    continue
                t_pin = graph.node_in_pins[j]
                t_dx = float(graph.node_in_dx[j])
                t_dy = float(graph.node_in_dy[j])
                ds = graph.net_drv_offsets[net_id]
                de = graph.net_drv_offsets[net_id + 1]
                for dk in range(ds, de):
                    prv = graph.net_drv_nodes[dk]
                    if prv == tid:
                        continue
                    prv_kind = node_kinds[prv]
                    prv_pin = graph.net_drv_pins[dk]
                    prv_dx = float(graph.net_drv_dx[dk])
                    prv_dy = float(graph.net_drv_dy[dk])
                    is_stop = (mode == "direct_1hop") or (prv_kind != CONN_NODE_STD)
                    if is_stop or mode == "multi_hop":
                        if _endpoint_allowed(prv):
                            _record_line(
                                dir_label="fanin",
                                src_id=prv,
                                src_pin_id=prv_pin,
                                src_dx=prv_dx,
                                src_dy=prv_dy,
                                dst_id=tid,
                                dst_pin_id=t_pin,
                                dst_dx=t_dx,
                                dst_dy=t_dy,
                                hops=1,
                                net_id=net_id,
                            )
                    if not is_stop and eff_depth > 1 and prv not in visited_in and len(visited_in) < max_visited_per_target:
                        visited_in.add(prv)
                        q_in.append((prv, 1, t_pin, t_dx, t_dy, net_id))

            while q_in:
                cur, depth, orig_pin, orig_dx, orig_dy, first_net = q_in.popleft()
                if depth >= eff_depth:
                    continue
                cs = graph.node_in_offsets[cur]
                ce = graph.node_in_offsets[cur + 1]
                for j in range(cs, ce):
                    net_id = graph.node_in_nets[j]
                    if not _net_allowed(net_id):
                        continue
                    ds = graph.net_drv_offsets[net_id]
                    de = graph.net_drv_offsets[net_id + 1]
                    for dk in range(ds, de):
                        prv = graph.net_drv_nodes[dk]
                        if prv == tid or prv == cur:
                            continue
                        prv_kind = node_kinds[prv]
                        prv_pin = graph.net_drv_pins[dk]
                        prv_dx = float(graph.net_drv_dx[dk])
                        prv_dy = float(graph.net_drv_dy[dk])
                        is_endpoint = prv_kind != CONN_NODE_STD
                        if is_endpoint or mode == "multi_hop":
                            if _endpoint_allowed(prv):
                                _record_line(
                                    dir_label="fanin",
                                    src_id=prv,
                                    src_pin_id=prv_pin,
                                    src_dx=prv_dx,
                                    src_dy=prv_dy,
                                    dst_id=tid,
                                    dst_pin_id=orig_pin,
                                    dst_dx=orig_dx,
                                    dst_dy=orig_dy,
                                    hops=depth + 1,
                                    net_id=first_net,
                                )
                        if not is_endpoint and depth + 1 < eff_depth and prv not in visited_in and len(visited_in) < max_visited_per_target:
                            visited_in.add(prv)
                            q_in.append((prv, depth + 1, orig_pin, orig_dx, orig_dy, first_net))

    all_lines = list(line_records.values())
    total_fanin = sum(1 for ln in all_lines if ln["direction"] == "fanin")
    total_fanout = sum(1 for ln in all_lines if ln["direction"] == "fanout")
    unique_fanin_ep = len({ln["src_name"] for ln in all_lines if ln["direction"] == "fanin"})
    unique_fanout_ep = len({ln["dst_name"] for ln in all_lines if ln["direction"] == "fanout"})
    max_dist = max((ln["distance_um"] for ln in all_lines), default=0.0)
    avg_dist = round(sum(ln["distance_um"] for ln in all_lines) / len(all_lines), 2) if all_lines else 0.0

    # Deterministic priority sort: longest distance first (most useful for floorplan review)
    all_lines.sort(key=lambda ln: (-ln["distance_um"], ln["hops"], ln["src_name"], ln["dst_name"]))

    eff_max_lines = max(1, min(int(max_lines), 3000))
    truncated = len(all_lines) > eff_max_lines
    shown_lines = all_lines[:eff_max_lines]

    bundles: list[dict[str, Any]] = []
    if bundle_by_module and all_lines:
        grp: dict[tuple[str, str, str], dict[str, Any]] = {}
        for ln in all_lines:
            is_in = ln["direction"] == "fanin"
            target_nm = ln["dst_name"] if is_in else ln["src_name"]
            ep_nm = ln["src_name"] if is_in else ln["dst_name"]
            ep_kind_code = CONN_NODE_KIND_TO_CODE.get(ln["src_kind"] if is_in else ln["dst_kind"], CONN_NODE_STD)
            mod_key = _module_group_key(ep_nm, ep_kind_code)
            bkey = (ln["direction"], target_nm, mod_key)
            rec = grp.get(bkey)
            tx = (ln["dst_x_um"] + ln["dst_pin_dx_um"]) if is_in else (ln["src_x_um"] + ln["src_pin_dx_um"])
            ty = (ln["dst_y_um"] + ln["dst_pin_dy_um"]) if is_in else (ln["src_y_um"] + ln["src_pin_dy_um"])
            ex = (ln["src_x_um"] + ln["src_pin_dx_um"]) if is_in else (ln["dst_x_um"] + ln["dst_pin_dx_um"])
            ey = (ln["src_y_um"] + ln["src_pin_dy_um"]) if is_in else (ln["dst_y_um"] + ln["dst_pin_dy_um"])
            if rec is None:
                rec = {
                    "direction": ln["direction"],
                    "target_name": target_nm,
                    "group_name": mod_key,
                    "target_x_sum": tx,
                    "target_y_sum": ty,
                    "ep_x_sum": ex,
                    "ep_y_sum": ey,
                    "dist_sum": ln["distance_um"],
                    "max_distance_um": ln["distance_um"],
                    "count": 1,
                    "sample_nets": [ln["net_name"]],
                }
                grp[bkey] = rec
            else:
                rec["target_x_sum"] += tx
                rec["target_y_sum"] += ty
                rec["ep_x_sum"] += ex
                rec["ep_y_sum"] += ey
                rec["dist_sum"] += ln["distance_um"]
                if ln["distance_um"] > rec["max_distance_um"]:
                    rec["max_distance_um"] = ln["distance_um"]
                rec["count"] += 1
                if len(rec["sample_nets"]) < 4 and ln["net_name"] not in rec["sample_nets"]:
                    rec["sample_nets"].append(ln["net_name"])
        for rec in grp.values():
            c = rec["count"]
            is_in = rec["direction"] == "fanin"
            tx = round(rec["target_x_sum"] / c, 3)
            ty = round(rec["target_y_sum"] / c, 3)
            ex = round(rec["ep_x_sum"] / c, 3)
            ey = round(rec["ep_y_sum"] / c, 3)
            bundles.append({
                "direction": rec["direction"],
                "target_name": rec["target_name"],
                "group_name": rec["group_name"],
                "src_x_um": ex if is_in else tx,
                "src_y_um": ey if is_in else ty,
                "dst_x_um": tx if is_in else ex,
                "dst_y_um": ty if is_in else ey,
                "count": c,
                "avg_distance_um": round(rec["dist_sum"] / c, 2),
                "max_distance_um": round(rec["max_distance_um"], 2),
                "sample_nets": rec["sample_nets"],
            })
        bundles.sort(key=lambda b: (-b["count"], -b["avg_distance_um"], b["group_name"]))

    query_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return {
        "mode": mode,
        "direction": direction,
        "max_depth": eff_depth,
        "max_fanout": eff_max_fanout,
        "resolved_targets": resolved_targets,
        "missing_targets": missing_targets,
        "lines": shown_lines,
        "bundles": bundles,
        "stats": {
            "total_fanin": total_fanin,
            "total_fanout": total_fanout,
            "shown_lines": len(shown_lines),
            "total_lines": len(all_lines),
            "truncated": truncated,
            "skipped_high_fanout_nets": len(skipped_high_fanout_nets),
            "skipped_clock_nets": len(skipped_clock_nets),
            "unique_fanin_endpoints": unique_fanin_ep,
            "unique_fanout_endpoints": unique_fanout_ep,
            "max_distance_um": round(max_dist, 2),
            "avg_distance_um": avg_dist,
            "query_ms": query_ms,
        },
    }
