"""Pydantic schemas, binary frame headers, and artifact validators for `DAFPNETL` v2 netlist packs."""
from __future__ import annotations

from dataclasses import dataclass
import struct
from typing import Any, Literal
import zlib

from pydantic import BaseModel, ConfigDict, Field

from common.floorplan.net_route_pack import DecodedTombstoneLayer
from .storage_keys import CIRCUIT_FRAME_HEADER_SIZE, pack_circuit_frame, unpack_circuit_frame

NETLIST_PACK_MAGIC = b"DAFPNETL"
NETLIST_PACK_HEADER_SIZE = CIRCUIT_FRAME_HEADER_SIZE
NETLIST_PACK_FORMAT = "design-atlas.circuit-netlist"
NETLIST_PACK_FORMAT_VERSION = 2

NETLIST_ARTIFACT_TYPE_INDEX = 1
NETLIST_ARTIFACT_TYPE_PART = 2
NETLIST_ARTIFACT_TYPE_TOMBSTONE = 3
NETLIST_ARTIFACT_TYPE_DIGEST = 4
NETLIST_MAX_OVERLAY_DEPTH = 4
NETLIST_L0_PROMOTE_RATIO = 0.65
NETLIST_LEAF_REANCHOR_RATIO = 0.08
NETLIST_CHECKPOINT_MAX_RATIO = 0.40
MAX_PART_BYTES = 3_400_000  # strictly <= 3.5 MiB artifact budget
NLTB_MAGIC = b"NLTB"
NLDG_MAGIC = b"NLDG"

CDC_CHUNK_BODY_MAGIC = b"NLC2"
CDC_CHUNK_BODY_VERSION = 2
CDC_CHUNK_HEADER = struct.Struct("<4sHHIII")
CDC_FLAG_HAS_COORDS = 1
CDC_FLAG_HAS_PIN_OFFSETS = 2

NET_FLAG_CLOCK = 1
NET_FLAG_CONST_SHIFT = 1  # 2 bits: 0=unknown(-1), 1=const0, 2=const1


class NetlistPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0)
    kind: Literal["meta", "cdc_chunk", "orphans"]
    chunk_index: int = Field(ge=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    byte_length: int = Field(ge=1, le=3_670_016)
    raw_byte_length: int = Field(ge=1)
    net_count: int = Field(default=0, ge=0)
    first_net: str = Field(default="", max_length=2048)
    last_net: str = Field(default="", max_length=2048)


class NetlistPackSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    top_module: str
    source_kind: Literal["verilog", "def"] = "verilog"
    has_coords: bool = False
    instance_count: int = Field(ge=0)
    net_count: int = Field(ge=0)
    port_count: int = Field(ge=0)
    pin_connection_count: int = Field(ge=0)
    logic_kind_counts: dict[str, int] = Field(default_factory=dict)
    top_hierarchies: list[dict[str, Any]] = Field(default_factory=list)
    top_masters: list[dict[str, Any]] = Field(default_factory=list)
    high_fanout_nets: list[dict[str, Any]] = Field(default_factory=list)
    floating_net_count: int = Field(ge=0)
    constant_net_count: int = Field(ge=0)


class NetlistOverlayRef(BaseModel):
    """Bounded-depth ECO overlay metadata stored on `NetlistPackIndex` (depth 1..8)."""

    model_config = ConfigDict(extra="forbid")
    parent_index_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    base_index_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    depth: int = Field(ge=1, le=8)
    ancestor_layer_net_counts: list[int] = Field(min_length=1, max_length=8)
    ancestor_layer_orphan_counts: list[int] = Field(min_length=1, max_length=8)
    tombstone_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    tombstone_byte_length: int = Field(default=0, ge=0)
    own_net_count: int = Field(ge=0)
    own_orphan_count: int = Field(ge=0)
    unchanged_net_count: int = Field(default=0, ge=0)
    changed_net_count: int = Field(default=0, ge=0)
    deleted_net_count: int = Field(default=0, ge=0)
    parent_fp_ver: str | None = Field(default=None, max_length=256)


class NetlistPackIndex(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["design-atlas.circuit-netlist"] = NETLIST_PACK_FORMAT
    format_version: Literal[2] = NETLIST_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=128)
    design_stage: str = ""
    source_label: str = ""
    die_bbox_um: tuple[float, float, float, float] | None = None
    summary: NetlistPackSummary
    parts: list[NetlistPartRef]
    own_orphan_count: int | None = Field(default=None, ge=0)
    overlay: NetlistOverlayRef | None = None


@dataclass(frozen=True)
class PinEndpoint:
    is_port: bool
    node_id: int  # inst_id or port_id
    pin_name: str
    direction: str  # INPUT / OUTPUT / INOUT / UNKNOWN
    role: str  # DATA_IN / DATA_OUT / CLOCK / SELECT / ENABLE / RESET / ...
    net_id: int


@dataclass(frozen=True)
class ResolvedTarget:
    kind: Literal["pin", "instance", "net", "port"]
    node_id: int  # inst_id, net_id, or port_id
    pin_name: str | None = None
    canonical_name: str = ""


def pack_netlist_frame(artifact_type: int, body: bytes) -> bytes:
    return pack_circuit_frame(NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, artifact_type, body)


def unpack_netlist_frame(raw: bytes) -> tuple[int, int, bytes]:
    return unpack_circuit_frame(
        raw,
        expected_magic=NETLIST_PACK_MAGIC,
        expected_version=NETLIST_PACK_FORMAT_VERSION,
        label="Netlist",
    )


def decode_netlist_index(index_frame: bytes) -> NetlistPackIndex:
    _, atype, body = unpack_netlist_frame(index_frame)
    if atype != NETLIST_ARTIFACT_TYPE_INDEX:
        raise ValueError("Expected DAFPNETL index artifact frame.")
    raw_json = zlib.decompress(body)
    return NetlistPackIndex.model_validate_json(raw_json)


def decode_netlist_tombstone_artifact(
    frame: bytes,
) -> tuple[list[DecodedTombstoneLayer], list[DecodedTombstoneLayer]]:
    """Decode a `DAFPNETL` type=3 (`NLTB` v1) tombstone artifact into `(net_layers, orphan_layers)`."""
    _, atype, body = unpack_netlist_frame(frame)
    if atype != NETLIST_ARTIFACT_TYPE_TOMBSTONE:
        raise ValueError("Expected DAFPNETL tombstone artifact (type=3).")
    raw = zlib.decompress(body)
    if len(raw) < 12 or raw[:4] != NLTB_MAGIC:
        raise ValueError("Invalid NLTB tombstone header.")
    ver, n_net_layers, n_orph_layers, _ = struct.unpack_from("<HHHH", raw, 4)
    if ver != 1:
        raise ValueError(f"Unsupported NLTB version {ver}.")
    pos = 12

    def _read_sec(count: int) -> list[DecodedTombstoneLayer]:
        nonlocal pos
        out: list[DecodedTombstoneLayer] = []
        for _ in range(count):
            if pos + 9 > len(raw):
                raise ValueError("Truncated NLTB section.")
            total_cnt, mode, blen = struct.unpack_from("<IBI", raw, pos)
            pos += 9
            if mode not in (0, 1, 2) or pos + blen > len(raw):
                raise ValueError("Malformed NLTB layer entry.")
            bs = raw[pos : pos + blen] if mode == 1 else None
            pos += blen
            if mode == 0:
                dead_cnt = 0
            elif mode == 2:
                dead_cnt = int(total_cnt)
            else:
                dead_cnt = int.from_bytes(bs, "little").bit_count() if bs else 0
            out.append(DecodedTombstoneLayer(net_count=int(total_cnt), dead_count=dead_cnt, mode=int(mode), bitset=bs))
        return out

    net_layers = _read_sec(n_net_layers)
    orph_layers = _read_sec(n_orph_layers)
    return net_layers, orph_layers


def validate_netlist_digest_artifact(frame: bytes) -> tuple[int, int]:
    """Validate a `DAFPNETL` type=4 (`NLDG` v1) digest shard and return `(net_count, orphan_count)`."""
    _, atype, body = unpack_netlist_frame(frame)
    if atype != NETLIST_ARTIFACT_TYPE_DIGEST:
        raise ValueError("Expected DAFPNETL digest artifact (type=4).")
    raw = zlib.decompress(body)
    if len(raw) < 16 or raw[:4] != NLDG_MAGIC:
        raise ValueError("Invalid NLDG digest header.")
    ver, _, n_nets, n_orphs = struct.unpack_from("<HHII", raw, 4)
    if ver != 1:
        raise ValueError(f"Unsupported NLDG version {ver}.")
    expected = 16 + (n_nets + n_orphs) * 12
    if len(raw) != expected:
        raise ValueError(f"NLDG payload length mismatch ({len(raw)} != {expected}).")
    return int(n_nets), int(n_orphs)
