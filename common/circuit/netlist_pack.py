"""Compact Binary Netlist Connectivity Pack (`DAFPNETL` v1) & In-Memory Graph Engine.

Architecture:
- Follows Design Atlas's Zero-DDL artifact & CAS chunk contract: every index or binary part
  is framed with `<8sHHI` (`DAFPNETL`, format_version=1, artifact_type, body_length) and
  strictly <= 3.5 MiB so it stores seamlessly in `di_design_artifact` (`artifact_kind='other'`).
- Compresses large gate-level netlists via:
  1. Lexicographic sorting + front-coding + zlib for instance & net names (`strings` parts)
  2. Integer string interning (u32 IDs) for cell masters, pin names, and hierarchies
  3. Compact CSR (Compressed Sparse Row) arrays for bidirectional pin↔net connectivity
- Exposes `NetlistGraph` for O(1)/O(log N) object lookup, glob search, and fast fanin/fanout
  cone slicing on the OA server.
"""
from __future__ import annotations

from array import array
from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass
import fnmatch
from hashlib import sha256
import json
import struct
from typing import Any, Callable, Literal
import zlib

from pydantic import BaseModel, ConfigDict, Field

from .cell_meta import (
    CODE_TO_LOGIC_KIND,
    CODE_TO_PIN_DIR,
    CODE_TO_PIN_ROLE,
    LOGIC_KIND_TO_CODE,
    PIN_DIR_TO_CODE,
    PIN_ROLE_TO_CODE,
)
from .verilog_parser import ElaboratedNetlist

NETLIST_PACK_MAGIC = b"DAFPNETL"
NETLIST_PACK_HEADER = struct.Struct("<8sHHI")
NETLIST_PACK_HEADER_SIZE = NETLIST_PACK_HEADER.size
NETLIST_PACK_FORMAT = "design-atlas.circuit-netlist"
NETLIST_PACK_FORMAT_VERSION = 1

NETLIST_ARTIFACT_TYPE_INDEX = 1
NETLIST_ARTIFACT_TYPE_PART = 2
MAX_PART_BYTES = 3_400_000  # strictly <= 3.5 MiB artifact budget

# Sentinel node-ref bit for top-level ports in CSR driver/load arrays:
# Non-negative int >= 0 -> instance_id; negative int -(port_id + 1) -> port_id
PORT_NODE_SENTINEL = -1


class NetlistPartRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    part_no: int = Field(ge=0)
    kind: Literal["meta", "inst_names", "net_names", "cells", "csr"]
    chunk_index: int = Field(ge=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    byte_length: int = Field(ge=1, le=3_670_016)
    raw_byte_length: int = Field(ge=1)


class NetlistPackSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    top_module: str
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
    format_version: Literal[1] = NETLIST_PACK_FORMAT_VERSION
    pack_id: str = Field(min_length=1, max_length=128)
    design_stage: str = ""
    source_label: str = ""
    summary: NetlistPackSummary
    parts: list[NetlistPartRef]


def pack_netlist_frame(artifact_type: int, body: bytes) -> bytes:
    return NETLIST_PACK_HEADER.pack(
        NETLIST_PACK_MAGIC, NETLIST_PACK_FORMAT_VERSION, artifact_type, len(body)
    ) + body


def unpack_netlist_frame(raw: bytes) -> tuple[int, int, bytes]:
    if len(raw) < NETLIST_PACK_HEADER_SIZE:
        raise ValueError("Netlist pack frame is truncated.")
    magic, version, artifact_type, body_len = NETLIST_PACK_HEADER.unpack_from(raw, 0)
    if magic != NETLIST_PACK_MAGIC:
        raise ValueError("Invalid netlist pack magic header.")
    if version != NETLIST_PACK_FORMAT_VERSION:
        raise ValueError(f"Unsupported netlist pack version {version}.")
    body = raw[NETLIST_PACK_HEADER_SIZE:]
    if len(body) != body_len:
        raise ValueError("Netlist pack frame body length mismatch.")
    return version, artifact_type, body


def _encode_front_coded_strings(items: list[str]) -> bytes:
    """Front-code a sorted list of UTF-8 strings into compact bytes."""
    buf = bytearray()
    buf.extend(struct.pack("<I", len(items)))
    prev = b""
    for s in items:
        cur = s.encode("utf-8")
        # Compute shared prefix up to 65535 bytes
        max_p = min(len(prev), len(cur), 65535)
        p = 0
        while p < max_p and prev[p] == cur[p]:
            p += 1
        suffix = cur[p:]
        buf.extend(struct.pack("<HH", p, min(len(suffix), 65535)))
        if len(suffix) >= 65535:
            # Extremely long name fallback: write full length as u32
            buf[-2:] = b"\xff\xff"
            buf.extend(struct.pack("<I", len(suffix)))
        buf.extend(suffix)
        prev = cur
    return bytes(buf)


def _decode_front_coded_strings(raw: bytes) -> list[str]:
    if len(raw) < 4:
        return []
    (count,) = struct.unpack_from("<I", raw, 0)
    off = 4
    out: list[str] = []
    prev = b""
    for _ in range(count):
        prefix_len, suffix_len = struct.unpack_from("<HH", raw, off)
        off += 4
        if suffix_len == 65535:
            (suffix_len,) = struct.unpack_from("<I", raw, off)
            off += 4
        cur = prev[:prefix_len] + raw[off : off + suffix_len]
        off += suffix_len
        out.append(cur.decode("utf-8"))
        prev = cur
    return out


def _split_and_compress_chunks(
    kind: Literal["meta", "inst_names", "net_names", "cells", "csr"],
    raw_bytes: bytes,
    start_part_no: int,
) -> tuple[list[NetlistPartRef], list[bytes]]:
    """Compress raw bytes into <= MAX_PART_BYTES framed parts (splitting raw payload if needed)."""
    compressed = zlib.compress(raw_bytes, level=6)
    if len(compressed) + NETLIST_PACK_HEADER_SIZE <= MAX_PART_BYTES:
        frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_PART, compressed)
        ref = NetlistPartRef(
            part_no=start_part_no,
            kind=kind,
            chunk_index=0,
            sha256=sha256(frame).hexdigest(),
            byte_length=len(frame),
            raw_byte_length=len(raw_bytes),
        )
        return [ref], [frame]

    # Split raw stream into safe pieces so each compressed frame stays well under 3.5 MiB
    slice_size = 6_000_000
    refs: list[NetlistPartRef] = []
    frames: list[bytes] = []
    pno = start_part_no
    cidx = 0
    off = 0
    while off < len(raw_bytes):
        piece = raw_bytes[off : off + slice_size]
        comp = zlib.compress(piece, level=6)
        while len(comp) + NETLIST_PACK_HEADER_SIZE > MAX_PART_BYTES and len(piece) > 65536:
            piece = piece[: len(piece) // 2]
            comp = zlib.compress(piece, level=6)
        frame = pack_netlist_frame(NETLIST_ARTIFACT_TYPE_PART, comp)
        refs.append(
            NetlistPartRef(
                part_no=pno,
                kind=kind,
                chunk_index=cidx,
                sha256=sha256(frame).hexdigest(),
                byte_length=len(frame),
                raw_byte_length=len(piece),
            )
        )
        frames.append(frame)
        off += len(piece)
        pno += 1
        cidx += 1
    return refs, frames


@dataclass(frozen=True)
class PinEndpoint:
    is_port: bool
    node_id: int  # inst_id if not is_port, else port_id
    pin_name: str
    direction: str
    role: str
    net_id: int


@dataclass(frozen=True)
class ResolvedTarget:
    kind: Literal["pin", "instance", "port", "net"]
    node_id: int  # inst_id for pin/instance, port_id for port, net_id for net
    pin_name: str | None = None
    canonical_name: str = ""


class NetlistGraph:
    """In-memory indexed netlist graph decoded from `DAFPNETL` v1 pack."""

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

        # Fast lookup dictionaries (built once on load)
        self._port_index: dict[str, int] = {name: i for i, name in enumerate(port_names)}

        # Build net -> drivers / loads adjacency lazily or up front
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

    def inst_logic_kind(self, inst_id: int) -> str:
        return CODE_TO_LOGIC_KIND.get(int(self.inst_logic_kinds[inst_id]), "UNKNOWN")

    def inst_master(self, inst_id: int) -> str:
        return self.masters[int(self.inst_master_ids[inst_id])]

    def inst_hier(self, inst_id: int) -> str:
        return self.hierarchies[int(self.inst_hier_ids[inst_id])]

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
        # Strip optional leading top_module/ prefix
        candidates = [q]
        if q.startswith(self.top_module + "/"):
            candidates.append(q[len(self.top_module) + 1 :])
        if q.startswith("/"):
            candidates.append(q.lstrip("/"))

        for cand in candidates:
            # 1. Exact port match
            pid = self.find_port_id(cand)
            if pid is not None:
                return ResolvedTarget(kind="port", node_id=pid, pin_name=self.port_names[pid], canonical_name=self.port_names[pid])

            # 2. Exact instance/pin match (split at last '/')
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
                    # Instance matched even if pin wasn't explicit
                    return ResolvedTarget(kind="instance", node_id=iid, canonical_name=self.inst_names[iid])

            # 3. Exact instance match
            iid = self.find_inst_id(cand)
            if iid is not None:
                return ResolvedTarget(kind="instance", node_id=iid, canonical_name=self.inst_names[iid])

            # 4. Exact net match
            nid = self.find_net_id(cand)
            if nid is not None:
                return ResolvedTarget(kind="net", node_id=nid, canonical_name=self.net_names[nid])

        # 5. Suffix/partial fallback (e.g., GCA object without top prefix or slightly different hier)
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


def build_netlist_pack(
    netlist: ElaboratedNetlist,
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Encode an `ElaboratedNetlist` into framed `DAFPNETL` v1 index + binary parts."""
    sorted_insts = sorted(netlist.instances, key=lambda inst: inst.inst_name)
    inst_names = [inst.inst_name for inst in sorted_insts]

    net_set: set[str] = set(netlist.net_constants.keys())
    for _, _, nname in netlist.ports:
        net_set.add(nname)
    for inst in sorted_insts:
        for p in inst.pins:
            net_set.add(p.net_name)
    net_names = sorted(net_set)
    net_to_id = {name: i for i, name in enumerate(net_names)}

    masters = sorted({inst.master for inst in sorted_insts})
    master_to_id = {m: i for i, m in enumerate(masters)}

    pin_name_set: set[str] = set()
    for inst in sorted_insts:
        for p in inst.pins:
            pin_name_set.add(p.pin_name)
    pin_names = sorted(pin_name_set)
    pin_to_id = {p: i for i, p in enumerate(pin_names)}

    hierarchies = sorted({inst.parent_hier for inst in sorted_insts})
    hier_to_id = {h: i for i, h in enumerate(hierarchies)}

    sorted_ports = sorted(netlist.ports, key=lambda p: p[0])
    port_names = [p[0] for p in sorted_ports]
    port_dirs = array("B", (PIN_DIR_TO_CODE.get(p[1], 0) for p in sorted_ports))
    port_nets = array("I", (net_to_id[p[2]] for p in sorted_ports))

    inst_master_ids = array("I")
    inst_logic_kinds = array("B")
    inst_hier_ids = array("I")
    inst_pin_offsets = array("I", [0])
    inst_pin_name_ids = array("I")
    inst_pin_dir_roles = array("B")
    inst_pin_net_ids = array("I")

    net_driver_counts = [0] * len(net_names)
    net_load_counts = [0] * len(net_names)
    for _, pdir, nname in sorted_ports:
        nid = net_to_id[nname]
        if pdir == "INPUT":
            net_driver_counts[nid] += 1
        elif pdir == "OUTPUT":
            net_load_counts[nid] += 1
        else:
            net_driver_counts[nid] += 1
            net_load_counts[nid] += 1

    for inst in sorted_insts:
        inst_master_ids.append(master_to_id[inst.master])
        inst_logic_kinds.append(LOGIC_KIND_TO_CODE.get(inst.logic_kind, 0))
        inst_hier_ids.append(hier_to_id[inst.parent_hier])
        for p in inst.pins:
            nid = net_to_id[p.net_name]
            dcode = PIN_DIR_TO_CODE.get(p.direction, 0)
            rcode = PIN_ROLE_TO_CODE.get(p.role, 0)
            inst_pin_name_ids.append(pin_to_id[p.pin_name])
            inst_pin_dir_roles.append(((dcode & 0xF) << 4) | (rcode & 0xF))
            inst_pin_net_ids.append(nid)
            if p.direction == "OUTPUT":
                net_driver_counts[nid] += 1
            elif p.direction == "INOUT":
                net_driver_counts[nid] += 1
                net_load_counts[nid] += 1
            else:
                net_load_counts[nid] += 1
        inst_pin_offsets.append(len(inst_pin_name_ids))

    net_const_vals = array("b", (netlist.net_constants.get(n, -1) for n in net_names))

    # Build summary stats for instant DB/API inspection
    fanout_rank = sorted(
        (
            (net_load_counts[i], net_driver_counts[i], net_names[i])
            for i in range(len(net_names))
            if not net_names[i].startswith("__CONST_")
        ),
        reverse=True,
    )[:15]
    floating_count = sum(
        1
        for i in range(len(net_names))
        if not net_names[i].startswith("__CONST_") and (net_driver_counts[i] == 0 or net_load_counts[i] == 0)
    )
    top_hiers = [
        {"hierarchy": h, "instance_count": cnt}
        for h, cnt in sorted(netlist.hierarchy_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]
    top_masters = [
        {"master": m, "count": cnt}
        for m, cnt in sorted(netlist.cell_master_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]
    summary = NetlistPackSummary(
        top_module=netlist.top_module,
        instance_count=len(inst_names),
        net_count=len(net_names),
        port_count=len(port_names),
        pin_connection_count=len(inst_pin_name_ids),
        logic_kind_counts=dict(sorted(netlist.logic_kind_counts.items())),
        top_hierarchies=top_hiers,
        top_masters=top_masters,
        high_fanout_nets=[{"net": nm, "fanout": fo, "drivers": dr} for fo, dr, nm in fanout_rank if fo > 0],
        floating_net_count=floating_count,
        constant_net_count=len(netlist.net_constants),
    )

    # Serialize binary sections
    meta_raw = json.dumps(
        {
            "top_module": netlist.top_module,
            "masters": masters,
            "pin_names": pin_names,
            "hierarchies": hierarchies,
            "port_names": port_names,
            "port_dirs": list(port_dirs),
            "port_nets": list(port_nets),
        },
        separators=(",", ":"),
    ).encode("utf-8")

    inst_names_raw = _encode_front_coded_strings(inst_names)
    net_names_raw = _encode_front_coded_strings(net_names)

    cells_raw = (
        struct.pack("<II", len(inst_names), len(net_names))
        + inst_master_ids.tobytes()
        + inst_logic_kinds.tobytes()
        + inst_hier_ids.tobytes()
        + net_const_vals.tobytes()
    )
    csr_raw = (
        struct.pack("<II", len(inst_pin_offsets), len(inst_pin_name_ids))
        + inst_pin_offsets.tobytes()
        + inst_pin_name_ids.tobytes()
        + inst_pin_dir_roles.tobytes()
        + inst_pin_net_ids.tobytes()
    )

    parts_refs: list[NetlistPartRef] = []
    part_frames: list[bytes] = []
    for kind, raw in (
        ("meta", meta_raw),
        ("inst_names", inst_names_raw),
        ("net_names", net_names_raw),
        ("cells", cells_raw),
        ("csr", csr_raw),
    ):
        refs, frames = _split_and_compress_chunks(kind, raw, len(parts_refs))  # type: ignore[arg-type]
        parts_refs.extend(refs)
        part_frames.extend(frames)

    index = NetlistPackIndex(
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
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
    buckets: dict[str, list[tuple[int, bytes]]] = defaultdict(list)
    for pref in index.parts:
        frame = load_part(pref)
        if sha256(frame).hexdigest() != pref.sha256:
            raise ValueError(f"Checksum mismatch for netlist part {pref.part_no}.")
        _, atype, body = unpack_netlist_frame(frame)
        if atype != NETLIST_ARTIFACT_TYPE_PART:
            raise ValueError(f"Part {pref.part_no} is not a DAFPNETL part frame.")
        buckets[pref.kind].append((pref.chunk_index, zlib.decompress(body)))

    def join_section(kind: str) -> bytes:
        chunks = sorted(buckets.get(kind, []), key=lambda x: x[0])
        return b"".join(data for _, data in chunks)

    meta = json.loads(join_section("meta").decode("utf-8"))
    inst_names = _decode_front_coded_strings(join_section("inst_names"))
    net_names = _decode_front_coded_strings(join_section("net_names"))

    cells_raw = join_section("cells")
    n_inst, n_net = struct.unpack_from("<II", cells_raw, 0)
    off = 8
    inst_master_ids = array("I")
    inst_master_ids.frombytes(cells_raw[off : off + 4 * n_inst])
    off += 4 * n_inst
    inst_logic_kinds = array("B")
    inst_logic_kinds.frombytes(cells_raw[off : off + n_inst])
    off += n_inst
    inst_hier_ids = array("I")
    inst_hier_ids.frombytes(cells_raw[off : off + 4 * n_inst])
    off += 4 * n_inst
    net_const_vals = array("b")
    net_const_vals.frombytes(cells_raw[off : off + n_net])

    csr_raw = join_section("csr")
    n_off, n_pins = struct.unpack_from("<II", csr_raw, 0)
    off = 8
    inst_pin_offsets = array("I")
    inst_pin_offsets.frombytes(csr_raw[off : off + 4 * n_off])
    off += 4 * n_off
    inst_pin_name_ids = array("I")
    inst_pin_name_ids.frombytes(csr_raw[off : off + 4 * n_pins])
    off += 4 * n_pins
    inst_pin_dir_roles = array("B")
    inst_pin_dir_roles.frombytes(csr_raw[off : off + n_pins])
    off += n_pins
    inst_pin_net_ids = array("I")
    inst_pin_net_ids.frombytes(csr_raw[off : off + 4 * n_pins])

    return NetlistGraph(
        top_module=meta["top_module"],
        masters=meta["masters"],
        pin_names=meta["pin_names"],
        hierarchies=meta["hierarchies"],
        inst_names=inst_names,
        net_names=net_names,
        port_names=meta["port_names"],
        port_dirs=array("B", meta["port_dirs"]),
        port_nets=array("I", meta["port_nets"]),
        inst_master_ids=inst_master_ids,
        inst_logic_kinds=inst_logic_kinds,
        inst_hier_ids=inst_hier_ids,
        inst_pin_offsets=inst_pin_offsets,
        inst_pin_name_ids=inst_pin_name_ids,
        inst_pin_dir_roles=inst_pin_dir_roles,
        inst_pin_net_ids=inst_pin_net_ids,
        net_const_vals=net_const_vals,
        summary=index.summary,
    )
