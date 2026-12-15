"""Unified CDC/CAS Netlist Connectivity Pack (`DAFPNETL` v2) & In-Memory Graph Engine.

Single Source of Truth for BOTH:
1. **GCA Schematic / SDC / AI Cone Analysis** (`oa/circuit/` — gate logic kinds, pin roles,
   cell masters, constant propagation, clock/control tracing).
2. **Floorplan Review Data Flyline** (`oa/floorplan/` — Memory/FF/Latch/Combi/Port fanin/fanout
   through combinational logic, macro pin edge offsets, live drag/orient updates).

Architecture (Zero Sequential Global IDs — ECO-friendly CDC + CAS Dedup):
- Every index or binary part is framed with `<8sHHI` (`DAFPNETL`, format_version=2, artifact_type,
  body_length) and strictly <= 3.5 MiB so it stores seamlessly in `di_design_artifact`
  (`artifact_kind='other'`, `view_name='cas_chunk:netlist_pack:<sha256>'`).
- **Part `meta`**: compact JSON+zlib metadata (`top_module`, `source_kind`, optional `die_bbox_um`,
  top-level ports with optional coordinates).
- **Parts `cdc_chunk`**: nets are sorted lexicographically by UTF-8 `net_name` and cut at
  deterministic Content-Defined Chunking (CDC, `blake2b(net_name)`) boundaries (48 KiB..768 KiB raw).
  Each chunk is completely self-contained with its own local master/pin/instance tables (front-coded),
  per-net sorted delta-varint connections, and optional quantized coordinates (`u16 x_q, y_q`) +
  macro pin offsets (`svarint dx_q, dy_q`) when extracted from DEF+LEF.
  Small ECO edits only alter the few chunks covering modified hierarchies; unchanged chunks keep
  identical SHA-256 hashes and are reused across versions via CAS.
"""
from __future__ import annotations

from array import array
from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass
import fnmatch
from hashlib import blake2b, sha256
import json
import math
import os
import struct
import sys
from typing import Any, Callable, Literal, Sequence
import zlib

from pydantic import BaseModel, ConfigDict, Field

from common.floorplan._pack_common import (
    decode_svarints as _decode_svarints,
    decode_uvarints as _decode_uvarints,
    encode_svarints as _encode_svarints,
    encode_uvarints as _encode_uvarints,
    should_cut_cdc_item,
)
from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.cts_pack import dequantize_coord_u16, quantize_coord_u16
from .cell_meta import (
    CODE_TO_LOGIC_KIND,
    CODE_TO_PIN_DIR,
    CODE_TO_PIN_ROLE,
    LOGIC_KIND_TO_CODE,
    PIN_DIR_TO_CODE,
    PIN_ROLE_TO_CODE,
)
from .storage_keys import CIRCUIT_FRAME_HEADER_SIZE, pack_circuit_frame, unpack_circuit_frame
from .verilog_parser import ElaboratedInstance, ElaboratedNetlist

NETLIST_PACK_MAGIC = b"DAFPNETL"
NETLIST_PACK_HEADER_SIZE = CIRCUIT_FRAME_HEADER_SIZE
NETLIST_PACK_FORMAT = "design-atlas.circuit-netlist"
NETLIST_PACK_FORMAT_VERSION = 2

NETLIST_ARTIFACT_TYPE_INDEX = 1
NETLIST_ARTIFACT_TYPE_PART = 2
MAX_PART_BYTES = 3_400_000  # strictly <= 3.5 MiB artifact budget

CDC_CHUNK_BODY_MAGIC = b"NLC2"
CDC_CHUNK_BODY_VERSION = 2
# magic(4), ver(u16), flags(u16), net_count(u32), inst_count(u32), conn_count(u32)
CDC_CHUNK_HEADER = struct.Struct("<4sHHIII")
CDC_FLAG_HAS_COORDS = 1
CDC_FLAG_HAS_PIN_OFFSETS = 2

# Net flag bits (u8)
NET_FLAG_CLOCK = 1
NET_FLAG_CONST_SHIFT = 1  # 2 bits: 0=unknown(-1), 1=const0, 2=const1

# CDC target chunk raw size estimates
CDC_MIN_CHUNK_RAW_BYTES = 48 * 1024
CDC_TARGET_CHUNK_RAW_BYTES = 192 * 1024
CDC_MAX_CHUNK_RAW_BYTES = 768 * 1024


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


def pack_netlist_frame(artifact_type: int, body: bytes) -> bytes:
    return pack_circuit_frame(NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, artifact_type, body)


def unpack_netlist_frame(raw: bytes) -> tuple[int, int, bytes]:
    return unpack_circuit_frame(
        raw,
        expected_magic=NETLIST_PACK_MAGIC,
        expected_version=NETLIST_PACK_FORMAT_VERSION,
        label="Netlist",
    )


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
            raise ValueError("Corrupted varint in DAFPNETL stream.")
    raise ValueError("Truncated varint in DAFPNETL stream.")


def _encode_uvarint_single(v: int) -> bytes:
    out = bytearray()
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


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
            raise ValueError("Corrupted front-coded string in DAFPNETL stream.")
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
    if count > 4_000_000:
        raise ValueError("DAFPNETL string table exceeds limit.")
    out: list[str] = []
    n = len(buf)
    for _ in range(count):
        slen, pos = _read_uvarint(buf, pos)
        if pos + slen > n:
            raise ValueError("Truncated string table in DAFPNETL stream.")
        out.append(bytes(buf[pos : pos + slen]).decode("utf-8", "replace"))
        pos += slen
    return out, pos


def _should_cut_netlist_chunk(net_name: str, current_raw_bytes: int) -> bool:
    """Deterministic CDC cut on net boundaries so small ECOs only alter local chunks."""
    if current_raw_bytes >= CDC_MAX_CHUNK_RAW_BYTES:
        return True
    if current_raw_bytes < CDC_MIN_CHUNK_RAW_BYTES:
        return False
    h = int.from_bytes(blake2b(net_name.encode("utf-8"), digest_size=8).digest(), "little")
    if current_raw_bytes < CDC_TARGET_CHUNK_RAW_BYTES:
        return (h & 0x3FF) == 0
    return (h & 0xFF) == 0


def _quantize_delta(delta_um: float, span_um: float) -> int:
    if span_um <= 1e-6 or abs(delta_um) < 1e-6:
        return 0
    return int(round((delta_um / span_um) * 65535.0))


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


class NetlistGraph:
    """In-memory indexed netlist graph decoded from `DAFPNETL` v2 CDC pack.

    Supports both GCA Schematic cone analysis and Floorplan Data Flyline queries from a single
    shared in-memory instance.
    """

    def __init__(
        self,
        *,
        top_module: str,
        masters: list[str],
        pin_names: list[str],
        hierarchies: list[str],
        inst_names: list[str],
        net_names: list[str],
        port_names: list[str],
        port_dirs: array,  # B
        port_nets: array,  # I
        inst_master_ids: array,  # I
        inst_logic_kinds: array,  # B
        inst_hier_ids: array,  # I
        inst_pin_offsets: array,  # I (len = n_inst + 1)
        inst_pin_name_ids: array,  # I
        inst_pin_dir_roles: array,  # B ((dir << 4) | role)
        inst_pin_net_ids: array,  # I
        net_const_vals: array,  # b (-1 unknown, 0, 1)
        summary: NetlistPackSummary,
        source_kind: str = "verilog",
        die_bbox_um: tuple[float, float, float, float] | None = None,
        has_coords: bool = False,
        inst_x_um: array | None = None,  # f
        inst_y_um: array | None = None,  # f
        port_x_um: array | None = None,  # f
        port_y_um: array | None = None,  # f
        net_is_clock: bytearray | None = None,
        pin_offsets_um: dict[tuple[int, int], tuple[float, float]] | None = None,  # (inst_id, pin_name_id) -> (dx, dy)
    ) -> None:
        self.top_module = top_module
        self.masters = masters
        self.pin_names = pin_names
        self.hierarchies = hierarchies
        self.inst_names = inst_names
        self.net_names = net_names
        self.port_names = port_names
        self.port_dirs = port_dirs
        self.port_nets = port_nets
        self.inst_master_ids = inst_master_ids
        self.inst_logic_kinds = inst_logic_kinds
        self.inst_hier_ids = inst_hier_ids
        self.inst_pin_offsets = inst_pin_offsets
        self.inst_pin_name_ids = inst_pin_name_ids
        self.inst_pin_dir_roles = inst_pin_dir_roles
        self.inst_pin_net_ids = inst_pin_net_ids
        self.net_const_vals = net_const_vals
        self.summary = summary

        # Physical metadata (populated for DEF-sourced packs; optional for Verilog)
        self.source_kind = source_kind
        self.die_bbox_um = die_bbox_um
        self.has_coords = has_coords
        self.inst_x_um = inst_x_um if inst_x_um is not None else array("f")
        self.inst_y_um = inst_y_um if inst_y_um is not None else array("f")
        self.port_x_um = port_x_um if port_x_um is not None else array("f")
        self.port_y_um = port_y_um if port_y_um is not None else array("f")
        self.net_is_clock = net_is_clock if net_is_clock is not None else bytearray(len(net_names))
        self.pin_offsets_um = pin_offsets_um if pin_offsets_um is not None else {}

        # Fast lookup dictionaries (built once on load)
        self._port_index: dict[str, int] = {name: i for i, name in enumerate(port_names)}
        self._pin_name_to_id: dict[str, int] = {name: i for i, name in enumerate(pin_names)}

        # Build net -> drivers / loads adjacency up front
        n_nets = len(net_names)
        drivers: list[list[tuple[bool, int, str, str, str]]] = [[] for _ in range(n_nets)]
        loads: list[list[tuple[bool, int, str, str, str]]] = [[] for _ in range(n_nets)]

        for pid, pname in enumerate(port_names):
            nid = int(port_nets[pid])
            pdir = CODE_TO_PIN_DIR.get(int(port_dirs[pid]), "UNKNOWN")
            if 0 <= nid < n_nets:
                if pdir == "INPUT":
                    drivers[nid].append((True, pid, pname, "OUTPUT", "DATA_OUT"))
                elif pdir == "OUTPUT":
                    loads[nid].append((True, pid, pname, "INPUT", "DATA_IN"))
                else:
                    drivers[nid].append((True, pid, pname, "INOUT", "INOUT"))
                    loads[nid].append((True, pid, pname, "INOUT", "INOUT"))

        for iid in range(len(inst_names)):
            s = int(inst_pin_offsets[iid])
            e = int(inst_pin_offsets[iid + 1])
            for k in range(s, e):
                nid = int(inst_pin_net_ids[k])
                if not (0 <= nid < n_nets):
                    continue
                pname = pin_names[int(inst_pin_name_ids[k])]
                dr = int(inst_pin_dir_roles[k])
                pdir = CODE_TO_PIN_DIR.get((dr >> 4) & 0xF, "UNKNOWN")
                prole = CODE_TO_PIN_ROLE.get(dr & 0xF, "UNKNOWN")
                if pdir == "OUTPUT":
                    drivers[nid].append((False, iid, pname, pdir, prole))
                elif pdir == "INOUT":
                    drivers[nid].append((False, iid, pname, pdir, prole))
                    loads[nid].append((False, iid, pname, pdir, prole))
                else:
                    loads[nid].append((False, iid, pname, pdir, prole))

        self._net_drivers = drivers
        self._net_loads = loads

    def inst_master(self, inst_id: int) -> str:
        return self.masters[int(self.inst_master_ids[inst_id])]

    def inst_logic_kind(self, inst_id: int) -> str:
        return CODE_TO_LOGIC_KIND.get(int(self.inst_logic_kinds[inst_id]), "UNKNOWN")

    def inst_hier(self, inst_id: int) -> str:
        return self.hierarchies[int(self.inst_hier_ids[inst_id])]

    def inst_pin_offset_um(self, inst_id: int, pin_name: str) -> tuple[float, float]:
        if not self.pin_offsets_um or not pin_name:
            return 0.0, 0.0
        pid = self._pin_name_to_id.get(pin_name)
        if pid is None:
            return 0.0, 0.0
        return self.pin_offsets_um.get((inst_id, pid), (0.0, 0.0))

    def inst_pins(self, inst_id: int) -> list[PinEndpoint]:
        s = int(self.inst_pin_offsets[inst_id])
        e = int(self.inst_pin_offsets[inst_id + 1])
        out: list[PinEndpoint] = []
        for k in range(s, e):
            dr = int(self.inst_pin_dir_roles[k])
            out.append(
                PinEndpoint(
                    is_port=False,
                    node_id=inst_id,
                    pin_name=self.pin_names[int(self.inst_pin_name_ids[k])],
                    direction=CODE_TO_PIN_DIR.get((dr >> 4) & 0xF, "UNKNOWN"),
                    role=CODE_TO_PIN_ROLE.get(dr & 0xF, "UNKNOWN"),
                    net_id=int(self.inst_pin_net_ids[k]),
                )
            )
        return out

    def net_drivers(self, net_id: int) -> list[PinEndpoint]:
        return [
            PinEndpoint(is_port=is_p, node_id=nid, pin_name=pn, direction=pd, role=pr, net_id=net_id)
            for is_p, nid, pn, pd, pr in self._net_drivers[net_id]
        ]

    def net_loads(self, net_id: int) -> list[PinEndpoint]:
        return [
            PinEndpoint(is_port=is_p, node_id=nid, pin_name=pn, direction=pd, role=pr, net_id=net_id)
            for is_p, nid, pn, pd, pr in self._net_loads[net_id]
        ]

    def net_const(self, net_id: int) -> int | None:
        val = int(self.net_const_vals[net_id])
        return val if val in (0, 1) else None

    def find_inst_id(self, name: str) -> int | None:
        idx = bisect_left(self.inst_names, name)
        if idx < len(self.inst_names) and self.inst_names[idx] == name:
            return idx
        return None

    def find_net_id(self, name: str) -> int | None:
        idx = bisect_left(self.net_names, name)
        if idx < len(self.net_names) and self.net_names[idx] == name:
            return idx
        return None

    def find_port_id(self, name: str) -> int | None:
        return self._port_index.get(name)

    def resolve_object(self, raw_query: str) -> ResolvedTarget | None:
        """Resolve a GCA/SDC object string (`u_a/u_b/CK`, `u_a/u_b`, `clk_func`, net name) to graph target."""
        q = raw_query.strip().strip("'\"")
        if not q:
            return None
        if q.startswith("\\"):
            q = q[1:].strip()
        candidates = [q]
        if q.startswith(self.top_module + "/"):
            candidates.append(q[len(self.top_module) + 1 :])
        if q.startswith("/"):
            candidates.append(q.lstrip("/"))

        for cand in candidates:
            pid = self.find_port_id(cand)
            if pid is not None:
                return ResolvedTarget(kind="port", node_id=pid, pin_name=self.port_names[pid], canonical_name=self.port_names[pid])

            if "/" in cand:
                inst_part, pin_part = cand.rsplit("/", 1)
                iid = self.find_inst_id(inst_part)
                if iid is not None:
                    for ep in self.inst_pins(iid):
                        if ep.pin_name == pin_part:
                            return ResolvedTarget(
                                kind="pin",
                                node_id=iid,
                                pin_name=ep.pin_name,
                                canonical_name=f"{self.inst_names[iid]}/{ep.pin_name}",
                            )
                    return ResolvedTarget(kind="instance", node_id=iid, canonical_name=self.inst_names[iid])

            iid = self.find_inst_id(cand)
            if iid is not None:
                return ResolvedTarget(kind="instance", node_id=iid, canonical_name=self.inst_names[iid])

            nid = self.find_net_id(cand)
            if nid is not None:
                return ResolvedTarget(kind="net", node_id=nid, canonical_name=self.net_names[nid])

        low = q.lower()
        if "/" in q:
            inst_part, pin_part = q.rsplit("/", 1)
            suffix = "/" + inst_part
            for iid, name in enumerate(self.inst_names):
                if name.endswith(suffix) or name.lower() == inst_part.lower():
                    for ep in self.inst_pins(iid):
                        if ep.pin_name.lower() == pin_part.lower():
                            return ResolvedTarget(
                                kind="pin",
                                node_id=iid,
                                pin_name=ep.pin_name,
                                canonical_name=f"{name}/{ep.pin_name}",
                            )
                    return ResolvedTarget(kind="instance", node_id=iid, canonical_name=name)
        for iid, name in enumerate(self.inst_names):
            if name.lower().endswith(low):
                return ResolvedTarget(kind="instance", node_id=iid, canonical_name=name)
        for nid, name in enumerate(self.net_names):
            if name.lower().endswith(low):
                return ResolvedTarget(kind="net", node_id=nid, canonical_name=name)
        return None

    def search(self, query: str, *, kind: Literal["all", "instance", "net", "port"] = "all", limit: int = 30) -> list[dict[str, Any]]:
        q = query.strip()
        if not q:
            return []
        use_glob = any(ch in q for ch in ("*", "?", "["))
        low = q.lower()
        results: list[dict[str, Any]] = []

        def match(name: str) -> bool:
            if use_glob:
                return fnmatch.fnmatchcase(name.lower(), low)
            return low in name.lower()

        if kind in ("all", "port"):
            for pid, pname in enumerate(self.port_names):
                if match(pname):
                    results.append({
                        "kind": "port",
                        "name": pname,
                        "direction": CODE_TO_PIN_DIR.get(int(self.port_dirs[pid]), "UNKNOWN"),
                    })
                    if len(results) >= limit:
                        return results
        if kind in ("all", "instance"):
            for iid, iname in enumerate(self.inst_names):
                if match(iname):
                    results.append({
                        "kind": "instance",
                        "name": iname,
                        "master": self.inst_master(iid),
                        "logic_kind": self.inst_logic_kind(iid),
                    })
                    if len(results) >= limit:
                        return results
        if kind in ("all", "net"):
            for nid, nname in enumerate(self.net_names):
                if nname.startswith("__CONST_"):
                    continue
                if match(nname):
                    results.append({
                        "kind": "net",
                        "name": nname,
                        "fanout": len(self._net_loads[nid]),
                        "driver_count": len(self._net_drivers[nid]),
                    })
                    if len(results) >= limit:
                        return results
        return results


def _encode_cdc_chunk(
    chunk_nets: Sequence[tuple[str, int, list[tuple[str, str, int, int, int]]]],
    inst_by_name: dict[str, ElaboratedInstance],
    *,
    has_coords: bool,
    has_pin_offsets: bool,
    die_bbox_um: tuple[float, float, float, float] | None,
    inst_coords_um: dict[str, tuple[float, float]],
) -> bytes:
    """Encode a self-contained `NLC2` CDC chunk with zero global sequential IDs.

    `chunk_nets` entries: `(net_name, net_flags, [(inst_name, pin_name, dir_role_u8, dx_q, dy_q), ...])`.
    """
    local_inst_set: set[str] = set()
    master_set: set[str] = set()
    pin_set: set[str] = set()
    for _, _, conns in chunk_nets:
        for iname, pname, _, _, _ in conns:
            local_inst_set.add(iname)
            if pname:
                pin_set.add(pname)

    local_insts = sorted(local_inst_set)
    local_inst_idx = {nm: i for i, nm in enumerate(local_insts)}
    for nm in local_insts:
        master_set.add(inst_by_name[nm].master)

    local_masters = sorted(master_set)
    master_idx = {m: i for i, m in enumerate(local_masters)}
    local_pins = [""] + sorted(pin_set)
    pin_idx = {p: i for i, p in enumerate(local_pins)}

    inst_master_ids: list[int] = []
    inst_logic_kinds = bytearray(len(local_insts))
    inst_x_q = array("H")
    inst_y_q = array("H")

    x0, y0, x1, y1 = die_bbox_um if die_bbox_um is not None else (0.0, 0.0, 1.0, 1.0)
    for i, nm in enumerate(local_insts):
        ei = inst_by_name[nm]
        inst_master_ids.append(master_idx[ei.master])
        inst_logic_kinds[i] = LOGIC_KIND_TO_CODE.get(ei.logic_kind, 0) & 0xFF
        if has_coords:
            cx, cy = inst_coords_um.get(nm, (x0, y0))
            inst_x_q.append(quantize_coord_u16(cx, x0, x1))
            inst_y_q.append(quantize_coord_u16(cy, y0, y1))

    net_names: list[str] = []
    net_flags = bytearray(len(chunk_nets))
    net_conn_counts: list[int] = []
    conn_inst_deltas: list[int] = []
    conn_pin_ids: list[int] = []
    conn_dir_roles = bytearray()
    conn_dx_q: list[int] = []
    conn_dy_q: list[int] = []

    for ni, (nname, nflag, conns) in enumerate(chunk_nets):
        net_names.append(nname)
        net_flags[ni] = nflag & 0xFF
        # Sort canonically by (local_inst_idx, pin_idx, dir_role, dx_q, dy_q)
        rows = [
            (local_inst_idx[iname], pin_idx.get(pname, 0), dr & 0xFF, dx_q, dy_q)
            for iname, pname, dr, dx_q, dy_q in conns
        ]
        rows.sort()
        net_conn_counts.append(len(rows))
        prev_iid = 0
        for iid, pid, dr, dx_q, dy_q in rows:
            conn_inst_deltas.append(iid - prev_iid)
            prev_iid = iid
            conn_pin_ids.append(pid)
            conn_dir_roles.append(dr)
            if has_pin_offsets:
                conn_dx_q.append(dx_q)
                conn_dy_q.append(dy_q)

    chunk_flags = (CDC_FLAG_HAS_COORDS if has_coords else 0) | (CDC_FLAG_HAS_PIN_OFFSETS if has_pin_offsets else 0)
    buf = bytearray()
    buf.extend(
        CDC_CHUNK_HEADER.pack(
            CDC_CHUNK_BODY_MAGIC,
            CDC_CHUNK_BODY_VERSION,
            chunk_flags,
            len(net_names),
            len(local_insts),
            len(conn_inst_deltas),
        )
    )
    buf.extend(_encode_string_table(local_masters))
    buf.extend(_encode_string_table(local_pins))
    buf.extend(_encode_front_coded_strings(local_insts))
    buf.extend(_encode_uvarints(inst_master_ids))
    buf.extend(inst_logic_kinds)
    if has_coords:
        buf.extend(_arr_to_le_bytes(inst_x_q))
        buf.extend(_arr_to_le_bytes(inst_y_q))
    buf.extend(_encode_front_coded_strings(net_names))
    buf.extend(net_flags)
    buf.extend(_encode_uvarints(net_conn_counts))
    buf.extend(_encode_uvarints(conn_inst_deltas))
    buf.extend(_encode_uvarints(conn_pin_ids))
    buf.extend(conn_dir_roles)
    if has_pin_offsets:
        buf.extend(_encode_svarints(conn_dx_q))
        buf.extend(_encode_svarints(conn_dy_q))
    return bytes(buf)


def _decode_cdc_chunk(raw: bytes) -> dict[str, Any]:
    if len(raw) < CDC_CHUNK_HEADER.size:
        raise ValueError("Truncated DAFPNETL CDC chunk body.")
    magic, ver, chunk_flags, net_count, inst_count, conn_count = CDC_CHUNK_HEADER.unpack_from(raw, 0)
    if magic != CDC_CHUNK_BODY_MAGIC or ver != CDC_CHUNK_BODY_VERSION:
        raise ValueError("Invalid DAFPNETL CDC chunk body header.")

    mv = memoryview(raw)
    pos = CDC_CHUNK_HEADER.size
    has_coords = bool(chunk_flags & CDC_FLAG_HAS_COORDS)
    has_pin_offsets = bool(chunk_flags & CDC_FLAG_HAS_PIN_OFFSETS)

    local_masters, pos = _decode_string_table(mv, pos)
    local_pins, pos = _decode_string_table(mv, pos)
    local_insts, pos = _decode_front_coded_strings(mv, pos, inst_count)
    inst_master_ids, pos = _decode_uvarints(mv, pos, inst_count)
    if pos + inst_count > len(mv):
        raise ValueError("Truncated DAFPNETL instance logic kinds.")
    inst_logic_kinds = bytearray(mv[pos : pos + inst_count])
    pos += inst_count

    inst_x_q = array("H")
    inst_y_q = array("H")
    if has_coords:
        if pos + inst_count * 4 > len(mv):
            raise ValueError("Truncated DAFPNETL instance coordinates.")
        inst_x_q = _arr_from_le_bytes("H", mv[pos : pos + inst_count * 2])
        pos += inst_count * 2
        inst_y_q = _arr_from_le_bytes("H", mv[pos : pos + inst_count * 2])
        pos += inst_count * 2

    net_names, pos = _decode_front_coded_strings(mv, pos, net_count)
    if pos + net_count > len(mv):
        raise ValueError("Truncated DAFPNETL net flags.")
    net_flags = bytearray(mv[pos : pos + net_count])
    pos += net_count

    net_conn_counts, pos = _decode_uvarints(mv, pos, net_count)
    conn_inst_deltas, pos = _decode_uvarints(mv, pos, conn_count)
    conn_pin_ids, pos = _decode_uvarints(mv, pos, conn_count)
    if pos + conn_count > len(mv):
        raise ValueError("Truncated DAFPNETL connection dir/roles.")
    conn_dir_roles = bytearray(mv[pos : pos + conn_count])
    pos += conn_count

    conn_dx_q: list[int] = []
    conn_dy_q: list[int] = []
    if has_pin_offsets:
        conn_dx_q, pos = _decode_svarints(mv, pos, conn_count)
        conn_dy_q, pos = _decode_svarints(mv, pos, conn_count)

    # Reconstruct local inst indices from per-net deltas
    conn_inst_indices = array("I")
    cursor = 0
    for ccnt in net_conn_counts:
        if cursor + ccnt > conn_count:
            raise ValueError("DAFPNETL connection count overflow.")
        acc = 0
        for k in range(ccnt):
            acc += conn_inst_deltas[cursor + k]
            if acc >= inst_count:
                raise ValueError("DAFPNETL connection instance index out of range.")
            conn_inst_indices.append(acc)
        cursor += ccnt
    if cursor != conn_count:
        raise ValueError("DAFPNETL connection count sum mismatch.")

    return {
        "has_coords": has_coords,
        "has_pin_offsets": has_pin_offsets,
        "local_masters": local_masters,
        "local_pins": local_pins,
        "local_insts": local_insts,
        "inst_master_ids": inst_master_ids,
        "inst_logic_kinds": inst_logic_kinds,
        "inst_x_q": inst_x_q,
        "inst_y_q": inst_y_q,
        "net_names": net_names,
        "net_flags": net_flags,
        "net_conn_counts": net_conn_counts,
        "conn_inst_indices": conn_inst_indices,
        "conn_pin_ids": conn_pin_ids,
        "conn_dir_roles": conn_dir_roles,
        "conn_dx_q": conn_dx_q,
        "conn_dy_q": conn_dy_q,
    }


def _pack_part_frame(kind: Literal["meta", "cdc_chunk", "orphans"], chunk_index: int, part_no: int, raw: bytes, *, net_count: int = 0, first_net: str = "", last_net: str = "") -> tuple[NetlistPartRef, bytes]:
    comp = zlib.compress(raw, level=6)
    frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_PART, comp)
    if len(frame) > MAX_PART_BYTES + NETLIST_PACK_HEADER_SIZE:
        raise ValueError(f"DAFPNETL part ({kind} #{chunk_index}) exceeds 3.5 MiB artifact budget ({len(frame)} B).")
    ref = NetlistPartRef(
        part_no=part_no,
        kind=kind,
        chunk_index=chunk_index,
        sha256=sha256(frame).hexdigest(),
        byte_length=len(frame),
        raw_byte_length=len(raw),
        net_count=net_count,
        first_net=first_net,
        last_net=last_net,
    )
    return ref, frame


def _pack_orphan_rows_cdc(
    orphan_rows: list[list[Any]],
    parts_refs: list[NetlistPartRef],
    part_frames: list[bytes],
) -> None:
    """Pack orphan instance rows into ECO-stable CDC chunks (<= 4096 rows per chunk)."""
    if not orphan_rows:
        return
    if len(orphan_rows) <= 4096:
        orph_raw = json.dumps(orphan_rows, separators=(",", ":")).encode("utf-8")
        oref, oframe = _pack_part_frame("orphans", 0, len(parts_refs), orph_raw)
        parts_refs.append(oref)
        part_frames.append(oframe)
        return
    chunk_idx = 0
    cur: list[list[Any]] = []
    for row in orphan_rows:
        if cur and should_cut_cdc_item(str(row[0]).encode("utf-8"), len(cur), 1024, 2048, 4096):
            orph_raw = json.dumps(cur, separators=(",", ":")).encode("utf-8")
            oref, oframe = _pack_part_frame("orphans", chunk_idx, len(parts_refs), orph_raw)
            parts_refs.append(oref)
            part_frames.append(oframe)
            chunk_idx += 1
            cur = []
        cur.append(row)
    if cur:
        orph_raw = json.dumps(cur, separators=(",", ":")).encode("utf-8")
        oref, oframe = _pack_part_frame("orphans", chunk_idx, len(parts_refs), orph_raw)
        parts_refs.append(oref)
        part_frames.append(oframe)


def build_netlist_pack(
    netlist: ElaboratedNetlist,
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
    workers: int | None = None,
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Encode an `ElaboratedNetlist` (Verilog or DEF+LEF) into framed `DAFPNETL` v2 CDC/CAS pack."""
    sorted_insts = sorted(netlist.instances, key=lambda inst: inst.inst_name)
    inst_by_name: dict[str, ElaboratedInstance] = {inst.inst_name: inst for inst in sorted_insts}

    has_coords = bool(netlist.die_bbox_um and (netlist.inst_coords_um or netlist.port_coords_um))
    has_pin_offsets = bool(has_coords and netlist.pin_offsets_um)
    die_bbox = netlist.die_bbox_um
    span_x = max(die_bbox[2] - die_bbox[0], 1e-6) if die_bbox else 1.0
    span_y = max(die_bbox[3] - die_bbox[1], 1e-6) if die_bbox else 1.0

    # Group pin connections by net_name
    net_conns: dict[str, list[tuple[str, str, int, int, int]]] = defaultdict(list)
    net_driver_counts: dict[str, int] = defaultdict(int)
    net_load_counts: dict[str, int] = defaultdict(int)
    connected_insts: set[str] = set()
    total_pin_conns = 0

    for nname in netlist.net_constants.keys():
        net_conns.setdefault(nname, [])
    for _, pdir, nname in netlist.ports:
        net_conns.setdefault(nname, [])
        if pdir == "INPUT":
            net_driver_counts[nname] += 1
        elif pdir == "OUTPUT":
            net_load_counts[nname] += 1
        else:
            net_driver_counts[nname] += 1
            net_load_counts[nname] += 1

    for inst in sorted_insts:
        iname = inst.inst_name
        for p in inst.pins:
            connected_insts.add(iname)
            dcode = PIN_DIR_TO_CODE.get(p.direction, 0)
            rcode = PIN_ROLE_TO_CODE.get(p.role, 0)
            dr = ((dcode & 0xF) << 4) | (rcode & 0xF)
            dx_q = 0
            dy_q = 0
            if has_pin_offsets:
                off = netlist.pin_offsets_um.get((iname, p.pin_name))
                if off is not None:
                    dx_q = _quantize_delta(off[0], span_x)
                    dy_q = _quantize_delta(off[1], span_y)
            net_conns[p.net_name].append((iname, p.pin_name, dr, dx_q, dy_q))
            total_pin_conns += 1
            if p.direction == "OUTPUT":
                net_driver_counts[p.net_name] += 1
            elif p.direction == "INOUT":
                net_driver_counts[p.net_name] += 1
                net_load_counts[p.net_name] += 1
            else:
                net_load_counts[p.net_name] += 1

    sorted_net_names = sorted(net_conns.keys())
    clock_nets = netlist.clock_nets

    # Build summary stats
    fanout_rank = sorted(
        (
            (net_load_counts[nm], net_driver_counts[nm], nm)
            for nm in sorted_net_names
            if not nm.startswith("__CONST_")
        ),
        reverse=True,
    )[:15]
    floating_count = sum(
        1
        for nm in sorted_net_names
        if not nm.startswith("__CONST_") and (net_driver_counts[nm] == 0 or net_load_counts[nm] == 0)
    )
    top_hiers = [
        {"hierarchy": h, "instance_count": cnt}
        for h, cnt in sorted(netlist.hierarchy_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]
    top_masters = [
        {"master": m, "count": cnt}
        for m, cnt in sorted(netlist.cell_master_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]

    sorted_ports = sorted(netlist.ports, key=lambda p: p[0])
    source_kind_lit: Literal["verilog", "def"] = "def" if netlist.source_kind == "def" else "verilog"
    summary = NetlistPackSummary(
        top_module=netlist.top_module,
        source_kind=source_kind_lit,
        has_coords=has_coords,
        instance_count=len(sorted_insts),
        net_count=len(sorted_net_names),
        port_count=len(sorted_ports),
        pin_connection_count=total_pin_conns,
        logic_kind_counts=dict(sorted(netlist.logic_kind_counts.items())),
        top_hierarchies=top_hiers,
        top_masters=top_masters,
        high_fanout_nets=[{"net": nm, "fanout": fo, "drivers": dr} for fo, dr, nm in fanout_rank if fo > 0],
        floating_net_count=floating_count,
        constant_net_count=len(netlist.net_constants),
    )

    parts_refs: list[NetlistPartRef] = []
    part_frames: list[bytes] = []

    # Part 0: `meta` (ports + die_bbox + top_module + source_kind)
    ports_meta: list[list[Any]] = []
    for pname, pdir, nname in sorted_ports:
        row: list[Any] = [pname, PIN_DIR_TO_CODE.get(pdir, 0), nname]
        if has_coords:
            px, py = netlist.port_coords_um.get(pname, (0.0, 0.0))
            row.append(round(float(px), 3))
            row.append(round(float(py), 3))
        ports_meta.append(row)
    meta_raw = json.dumps(
        {
            "top_module": netlist.top_module,
            "source_kind": source_kind_lit,
            "has_coords": has_coords,
            "die_bbox_um": list(die_bbox) if die_bbox is not None else None,
            "ports": ports_meta,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    mref, mframe = _pack_part_frame("meta", 0, 0, meta_raw)
    parts_refs.append(mref)
    part_frames.append(mframe)

    # Parts 1..K: CDC chunks over canonically sorted nets (Rust Rayon or Python fallback)
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "encode_netlist_cdc_chunks_rs") and sorted_net_names:
        eff_workers = min(workers or (os.cpu_count() or 4), 16)
        rs_nets: list[tuple[str, int, list[tuple[str, str, int, int, int]]]] = []
        for nm in sorted_net_names:
            cval = netlist.net_constants.get(nm, -1)
            const_bits = 1 if cval == 0 else (2 if cval == 1 else 0)
            nflag = (NET_FLAG_CLOCK if nm in clock_nets else 0) | (const_bits << NET_FLAG_CONST_SHIFT)
            rs_nets.append((nm, nflag, net_conns[nm]))
        rs_inst_meta: dict[str, tuple[str, int, float, float]] = {}
        for iname in connected_insts:
            ei = inst_by_name.get(iname)
            mname = ei.master if ei is not None else "UNKNOWN"
            lk_c = LOGIC_KIND_TO_CODE.get(ei.logic_kind, 0) if ei is not None else 0
            cx, cy = netlist.inst_coords_um.get(iname, (0.0, 0.0)) if has_coords else (0.0, 0.0)
            rs_inst_meta[iname] = (mname, lk_c, float(cx), float(cy))
        rs_chunks = rs_mod.encode_netlist_cdc_chunks_rs(
            rs_nets,
            rs_inst_meta,
            bool(has_coords),
            bool(has_pin_offsets),
            die_bbox if die_bbox is not None else (0.0, 0.0, 1.0, 1.0),
            eff_workers,
        )
        for cidx, framed_b, sha_s, raw_len, ncnt, fnm, lnm in rs_chunks:
            fb = bytes(framed_b)
            parts_refs.append(
                NetlistPartRef(
                    part_no=len(parts_refs),
                    kind="cdc_chunk",
                    chunk_index=int(cidx),
                    sha256=str(sha_s),
                    byte_length=len(fb),
                    raw_byte_length=int(raw_len),
                    net_count=int(ncnt),
                    first_net=str(fnm)[:256],
                    last_net=str(lnm)[:256],
                )
            )
            part_frames.append(fb)
    else:
        cdc_idx = 0
        cur_batch: list[tuple[str, int, list[tuple[str, str, int, int, int]]]] = []
        cur_est_bytes = 0

        def _flush_cdc() -> None:
            nonlocal cdc_idx, cur_batch, cur_est_bytes
            if not cur_batch:
                return
            raw_chunk = _encode_cdc_chunk(
                cur_batch,
                inst_by_name,
                has_coords=has_coords,
                has_pin_offsets=has_pin_offsets,
                die_bbox_um=die_bbox,
                inst_coords_um=netlist.inst_coords_um,
            )
            cref, cframe = _pack_part_frame(
                "cdc_chunk",
                cdc_idx,
                len(parts_refs),
                raw_chunk,
                net_count=len(cur_batch),
                first_net=cur_batch[0][0],
                last_net=cur_batch[-1][0],
            )
            parts_refs.append(cref)
            part_frames.append(cframe)
            cdc_idx += 1
            cur_batch = []
            cur_est_bytes = 0

        for nm in sorted_net_names:
            conns = net_conns[nm]
            cval = netlist.net_constants.get(nm, -1)
            const_bits = 1 if cval == 0 else (2 if cval == 1 else 0)
            nflag = (NET_FLAG_CLOCK if nm in clock_nets else 0) | (const_bits << NET_FLAG_CONST_SHIFT)
            est = 28 + len(nm) + len(conns) * 28
            if cur_batch and (cur_est_bytes + est > CDC_MAX_CHUNK_RAW_BYTES or _should_cut_netlist_chunk(nm, cur_est_bytes)):
                _flush_cdc()
            cur_batch.append((nm, nflag, conns))
            cur_est_bytes += est
        _flush_cdc()

    # Optional `orphans` part(s) with CDC chunking when large
    orphan_insts = [inst for inst in sorted_insts if inst.inst_name not in connected_insts]
    if orphan_insts:
        orphan_rows = []
        for ei in orphan_insts:
            row = [ei.inst_name, ei.master, LOGIC_KIND_TO_CODE.get(ei.logic_kind, 0)]
            if has_coords:
                cx, cy = netlist.inst_coords_um.get(ei.inst_name, (0.0, 0.0))
                row.extend([round(float(cx), 3), round(float(cy), 3)])
            orphan_rows.append(row)
        _pack_orphan_rows_cdc(orphan_rows, parts_refs, part_frames)

    index = NetlistPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        die_bbox_um=die_bbox,
        summary=summary,
        parts=parts_refs,
    )
    index_body = zlib.compress(index.model_dump_json().encode("utf-8"), level=6)
    index_frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_INDEX, index_body)
    return index_frame, part_frames, index


def assemble_netlist_pack_from_rust(
    rs_out: dict[str, Any],
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Wrap pre-encoded Rust `build_def_netlist_pack_rs` CDC parts into `(index_frame, part_frames, index)`."""
    has_coords = bool(rs_out["has_coords"])
    die_bbox = tuple(float(v) for v in rs_out["die_bbox_um"]) if rs_out.get("die_bbox_um") is not None else None
    top_module = str(rs_out["top_module"])
    summary = NetlistPackSummary(
        top_module=top_module,
        source_kind="def",
        has_coords=has_coords,
        instance_count=int(rs_out["instance_count"]),
        net_count=int(rs_out["net_count"]),
        port_count=int(rs_out["port_count"]),
        pin_connection_count=int(rs_out["pin_connection_count"]),
        logic_kind_counts={str(k): int(v) for k, v in rs_out["logic_kind_counts"]},
        top_hierarchies=[{"hierarchy": str(h), "instance_count": int(c)} for h, c in rs_out["top_hierarchies"]],
        top_masters=[{"master": str(m), "count": int(c)} for m, c in rs_out["top_masters"]],
        high_fanout_nets=[{"net": str(nm), "fanout": int(fo), "drivers": int(dr)} for nm, fo, dr in rs_out["high_fanout_nets"]],
        floating_net_count=int(rs_out["floating_net_count"]),
        constant_net_count=0,
    )
    parts_refs: list[NetlistPartRef] = []
    part_frames: list[bytes] = []

    ports_meta: list[list[Any]] = []
    for pname, pdir_c, nname, px, py in rs_out["ports_meta"]:
        row: list[Any] = [str(pname), int(pdir_c), str(nname)]
        if has_coords:
            row.append(round(float(px), 3))
            row.append(round(float(py), 3))
        ports_meta.append(row)
    meta_raw = json.dumps(
        {
            "top_module": top_module,
            "source_kind": "def",
            "has_coords": has_coords,
            "die_bbox_um": list(die_bbox) if die_bbox is not None else None,
            "ports": ports_meta,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    mref, mframe = _pack_part_frame("meta", 0, 0, meta_raw)
    parts_refs.append(mref)
    part_frames.append(mframe)

    for _kind, cidx, framed_b, sha_s, raw_len, ncnt, fnm, lnm in rs_out["cdc_parts"]:
        fb = bytes(framed_b)
        parts_refs.append(
            NetlistPartRef(
                part_no=len(parts_refs),
                kind="cdc_chunk",
                chunk_index=int(cidx),
                sha256=str(sha_s),
                byte_length=len(fb),
                raw_byte_length=int(raw_len),
                net_count=int(ncnt),
                first_net=str(fnm)[:256],
                last_net=str(lnm)[:256],
            )
        )
        part_frames.append(fb)

    raw_orphans = rs_out.get("orphan_rows") or []
    if raw_orphans:
        orphan_rows: list[list[Any]] = []
        for iname, mname, lk_c, cx, cy in raw_orphans:
            orow: list[Any] = [str(iname), str(mname), int(lk_c)]
            if has_coords:
                orow.append(round(float(cx), 3))
                orow.append(round(float(cy), 3))
            orphan_rows.append(orow)
        _pack_orphan_rows_cdc(orphan_rows, parts_refs, part_frames)

    index = NetlistPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        die_bbox_um=die_bbox,  # type: ignore[arg-type]
        summary=summary,
        parts=parts_refs,
    )
    index_body = zlib.compress(index.model_dump_json().encode("utf-8"), level=6)
    index_frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_INDEX, index_body)
    return index_frame, part_frames, index


def decode_netlist_index(index_frame: bytes) -> NetlistPackIndex:
    _, atype, body = unpack_netlist_frame(index_frame)
    if atype != NETLIST_ARTIFACT_TYPE_INDEX:
        raise ValueError("Expected DAFPNETL index artifact frame.")
    raw_json = zlib.decompress(body)
    return NetlistPackIndex.model_validate_json(raw_json)


def decode_netlist_graph(
    index_frame: bytes,
    load_part: Callable[[NetlistPartRef], bytes],
) -> NetlistGraph:
    index = decode_netlist_index(index_frame)
    meta_raw: bytes | None = None
    cdc_chunks_ordered: list[tuple[int, bytes]] = []
    orphan_raws: list[bytes] = []

    for pref in index.parts:
        frame = load_part(pref)
        if sha256(frame).hexdigest() != pref.sha256:
            raise ValueError(f"Checksum mismatch for netlist part {pref.part_no}.")
        _, atype, body = unpack_netlist_frame(frame)
        if atype != NETLIST_ARTIFACT_TYPE_PART:
            raise ValueError(f"Part {pref.part_no} is not a DAFPNETL part frame.")
        raw = zlib.decompress(body)
        if pref.kind == "meta":
            meta_raw = raw
        elif pref.kind == "cdc_chunk":
            cdc_chunks_ordered.append((pref.chunk_index, raw))
        elif pref.kind == "orphans":
            orphan_raws.append(raw)

    if meta_raw is None:
        raise ValueError("DAFPNETL pack is missing meta part.")
    meta = json.loads(meta_raw.decode("utf-8"))
    top_module = str(meta["top_module"])
    source_kind = str(meta.get("source_kind") or index.summary.source_kind or "verilog")
    has_coords = bool(meta.get("has_coords"))
    raw_bbox = meta.get("die_bbox_um")
    die_bbox: tuple[float, float, float, float] | None = (
        (float(raw_bbox[0]), float(raw_bbox[1]), float(raw_bbox[2]), float(raw_bbox[3]))
        if isinstance(raw_bbox, list) and len(raw_bbox) == 4
        else index.die_bbox_um
    )
    x0, y0, x1, y1 = die_bbox if die_bbox is not None else (0.0, 0.0, 1.0, 1.0)
    scale_x = max(x1 - x0, 1e-6) / 65535.0
    scale_y = max(y1 - y0, 1e-6) / 65535.0

    cdc_chunks_ordered.sort(key=lambda kv: kv[0])
    decoded_chunks = [_decode_cdc_chunk(raw) for _, raw in cdc_chunks_ordered]

    # Collect unique instances and nets across all CDC chunks, then sort canonically
    # so `find_inst_id` / `find_net_id` binary search stays O(log N).
    inst_info: dict[str, tuple[str, int, float, float]] = {}  # name -> (master, logic_kind_code, x_um, y_um)
    net_names: list[str] = []
    net_const_vals = array("b")
    net_is_clock = bytearray()

    for ch in decoded_chunks:
        l_masters = ch["local_masters"]
        l_insts = ch["local_insts"]
        l_mids = ch["inst_master_ids"]
        l_lkinds = ch["inst_logic_kinds"]
        ch_coords = ch["has_coords"]
        l_xq = ch["inst_x_q"]
        l_yq = ch["inst_y_q"]
        for li, iname in enumerate(l_insts):
            if iname not in inst_info:
                ix = dequantize_coord_u16(l_xq[li], x0, x1) if ch_coords else 0.0
                iy = dequantize_coord_u16(l_yq[li], y0, y1) if ch_coords else 0.0
                inst_info[iname] = (l_masters[l_mids[li]], int(l_lkinds[li]), ix, iy)

    for oraw in orphan_raws:
        for row in json.loads(oraw.decode("utf-8")):
            iname = str(row[0])
            if iname not in inst_info:
                ix = float(row[3]) if len(row) >= 5 else 0.0
                iy = float(row[4]) if len(row) >= 5 else 0.0
                inst_info[iname] = (str(row[1]), int(row[2]), ix, iy)

    inst_names = sorted(inst_info.keys())
    inst_to_id = {nm: i for i, nm in enumerate(inst_names)}

    masters_set: set[str] = set()
    hiers_set: set[str] = set()
    for nm in inst_names:
        m_name = inst_info[nm][0]
        masters_set.add(m_name)
        hiers_set.add(nm.rsplit("/", 1)[0] if "/" in nm else "")
    masters = sorted(masters_set)
    master_to_id = {m: i for i, m in enumerate(masters)}
    hierarchies = sorted(hiers_set)
    hier_to_id = {h: i for i, h in enumerate(hierarchies)}

    inst_master_ids = array("I")
    inst_logic_kinds = array("B")
    inst_hier_ids = array("I")
    inst_x_um = array("f")
    inst_y_um = array("f")
    for nm in inst_names:
        m_name, lk_code, ix, iy = inst_info[nm]
        inst_master_ids.append(master_to_id[m_name])
        inst_logic_kinds.append(lk_code & 0xFF)
        inst_hier_ids.append(hier_to_id[nm.rsplit("/", 1)[0] if "/" in nm else ""])
        if has_coords:
            inst_x_um.append(ix)
            inst_y_um.append(iy)

    # Assemble global nets & per-instance pin connections
    pin_names: list[str] = [""]
    pin_to_id: dict[str, int] = {"": 0}
    inst_pin_lists: list[list[tuple[int, int, int]]] = [[] for _ in range(len(inst_names))]
    pin_offsets_um: dict[tuple[int, int], tuple[float, float]] = {}

    for ch in decoded_chunks:
        l_insts = ch["local_insts"]
        l_pins = ch["local_pins"]
        ch_pin_to_global = [0] * len(l_pins)
        for pi, pnm in enumerate(l_pins):
            gpid = pin_to_id.get(pnm)
            if gpid is None:
                gpid = len(pin_names)
                pin_to_id[pnm] = gpid
                pin_names.append(pnm)
            ch_pin_to_global[pi] = gpid

        l_inst_to_global = [inst_to_id[nm] for nm in l_insts]
        ch_has_off = ch["has_pin_offsets"]
        dx_arr = ch["conn_dx_q"]
        dy_arr = ch["conn_dy_q"]

        cursor = 0
        for ni, nname in enumerate(ch["net_names"]):
            gnid = len(net_names)
            net_names.append(nname)
            nf = ch["net_flags"][ni]
            net_is_clock.append(1 if (nf & NET_FLAG_CLOCK) else 0)
            cbits = (nf >> NET_FLAG_CONST_SHIFT) & 0x3
            net_const_vals.append(0 if cbits == 1 else (1 if cbits == 2 else -1))

            ccnt = ch["net_conn_counts"][ni]
            for k in range(ccnt):
                ci = cursor + k
                giid = l_inst_to_global[ch["conn_inst_indices"][ci]]
                gpid = ch_pin_to_global[ch["conn_pin_ids"][ci]]
                dr = ch["conn_dir_roles"][ci]
                inst_pin_lists[giid].append((gpid, dr, gnid))
                if ch_has_off:
                    dxq = dx_arr[ci]
                    dyq = dy_arr[ci]
                    if dxq != 0 or dyq != 0:
                        pin_offsets_um[(giid, gpid)] = (dxq * scale_x, dyq * scale_y)
            cursor += ccnt

    # Ensure net_names are globally sorted (chunks are already ordered lexicographically by net_name)
    net_to_id = {nm: i for i, nm in enumerate(net_names)}

    # Build flat CSR arrays for instances -> pins
    inst_pin_offsets = array("I", [0])
    inst_pin_name_ids = array("I")
    inst_pin_dir_roles = array("B")
    inst_pin_net_ids = array("I")
    for plist in inst_pin_lists:
        for gpid, dr, gnid in plist:
            inst_pin_name_ids.append(gpid)
            inst_pin_dir_roles.append(dr)
            inst_pin_net_ids.append(gnid)
        inst_pin_offsets.append(len(inst_pin_name_ids))

    # Ports from meta
    port_names: list[str] = []
    port_dirs = array("B")
    port_nets = array("I")
    port_x_um = array("f")
    port_y_um = array("f")
    for prow in meta.get("ports") or ():
        pname = str(prow[0])
        pdir_code = int(prow[1]) & 0xFF
        pnet = str(prow[2])
        pnid = net_to_id.get(pnet)
        if pnid is None:
            pnid = len(net_names)
            net_names.append(pnet)
            net_to_id[pnet] = pnid
            net_const_vals.append(-1)
            net_is_clock.append(0)
        port_names.append(pname)
        port_dirs.append(pdir_code)
        port_nets.append(pnid)
        if has_coords:
            port_x_um.append(float(prow[3]) if len(prow) >= 5 else 0.0)
            port_y_um.append(float(prow[4]) if len(prow) >= 5 else 0.0)

    return NetlistGraph(
        top_module=top_module,
        masters=masters,
        pin_names=pin_names,
        hierarchies=hierarchies,
        inst_names=inst_names,
        net_names=net_names,
        port_names=port_names,
        port_dirs=port_dirs,
        port_nets=port_nets,
        inst_master_ids=inst_master_ids,
        inst_logic_kinds=inst_logic_kinds,
        inst_hier_ids=inst_hier_ids,
        inst_pin_offsets=inst_pin_offsets,
        inst_pin_name_ids=inst_pin_name_ids,
        inst_pin_dir_roles=inst_pin_dir_roles,
        inst_pin_net_ids=inst_pin_net_ids,
        net_const_vals=net_const_vals,
        summary=index.summary,
        source_kind=source_kind,
        die_bbox_um=die_bbox,
        has_coords=has_coords,
        inst_x_um=inst_x_um,
        inst_y_um=inst_y_um,
        port_x_um=port_x_um,
        port_y_um=port_y_um,
        net_is_clock=net_is_clock,
        pin_offsets_um=pin_offsets_um,
    )
