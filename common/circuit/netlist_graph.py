"""Rust-backed (`RsNetlistGraph`) in-memory / mmap netlist graph wrapper and CDC/overlay decoders."""
from __future__ import annotations

from array import array
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
import threading
from typing import Any, Callable, Literal
import zlib

from common.floorplan._rust_accel import require_rust_accel
from common.floorplan.net_route_pack import (
    DecodedTombstoneLayer,
    bitset_or_bytes,
    bitset_slice_all_dead,
)
from .netlist_models import (
    NETLIST_ARTIFACT_TYPE_PART,
    NetlistPackIndex,
    NetlistPackSummary,
    NetlistPartRef,
    PinEndpoint,
    ResolvedTarget,
    decode_netlist_index,
    decode_netlist_tombstone_artifact,
    unpack_netlist_frame,
)


def _arr_from_le_bytes(typecode: str, raw: memoryview | bytes) -> array:
    arr = array(typecode)
    arr.frombytes(raw)
    if sys.byteorder != "little" and arr.itemsize > 1:
        arr.byteswap()
    return arr


class _RsIndexedSeq:
    """Zero-bloat sequence proxy backed directly by `RsNetlistGraph` (avoids 5M+ Python str/tuple objects)."""

    __slots__ = ("_getter", "_len", "_contains_fn")

    def __init__(self, getter: Callable[[int], Any], length: int, contains_fn: Callable[[Any], bool] | None = None) -> None:
        self._getter = getter
        self._len = int(length)
        self._contains_fn = contains_fn

    def __len__(self) -> int:
        return self._len

    def __getitem__(self, idx: int | slice) -> Any:
        if isinstance(idx, slice):
            return [self._getter(i) for i in range(*idx.indices(self._len))]
        if idx < 0:
            idx += self._len
        if idx < 0 or idx >= self._len:
            raise IndexError(idx)
        return self._getter(idx)

    def __iter__(self) -> Any:
        g = self._getter
        for i in range(self._len):
            yield g(i)

    def __contains__(self, item: Any) -> bool:
        if self._contains_fn is not None:
            return self._contains_fn(item)
        return any(x == item for x in self)


class NetlistGraph:
    """In-memory / zero-copy mmap netlist graph backed by `RsNetlistGraph` (`_floorplan_rs`).

    Supports both GCA Schematic cone analysis and Floorplan Data Flyline queries from a single
    shared instance.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        raise RuntimeError("Instantiate NetlistGraph via decode_netlist_graph() or NetlistGraph.from_rust().")

    @classmethod
    def from_rust(
        cls,
        rs_graph: Any,
        *,
        top_module: str,
        summary: NetlistPackSummary,
        source_kind: str = "verilog",
        die_bbox_um: tuple[float, float, float, float] | None = None,
    ) -> "NetlistGraph":
        obj = cls.__new__(cls)
        obj._rs = rs_graph
        obj.top_module = top_module
        obj.summary = summary
        obj.source_kind = source_kind
        obj.die_bbox_um = die_bbox_um
        has_coords = bool(rs_graph.has_coords_flag())
        obj.has_coords = has_coords
        obj.masters = rs_graph.masters_list()
        obj.pin_names = rs_graph.pin_names_list()
        obj.hierarchies = rs_graph.hierarchies_list()
        obj.port_names = rs_graph.port_names_list()
        obj.port_dirs = array("B", rs_graph.port_dirs_bytes())
        obj.port_nets = _arr_from_le_bytes("I", rs_graph.port_nets_u32_bytes())
        obj.port_x_um = _arr_from_le_bytes("f", rs_graph.port_x_f32_bytes()) if has_coords else array("f")
        obj.port_y_um = _arr_from_le_bytes("f", rs_graph.port_y_f32_bytes()) if has_coords else array("f")

        n_insts = int(rs_graph.n_insts())
        n_nets = int(rs_graph.n_nets())
        obj.inst_names = _RsIndexedSeq(
            rs_graph.inst_name,
            n_insts,
            lambda s: isinstance(s, str) and rs_graph.find_inst_id(s) is not None,
        )
        obj.net_names = _RsIndexedSeq(
            rs_graph.net_name,
            n_nets,
            lambda s: isinstance(s, str) and rs_graph.find_net_id(s) is not None,
        )
        obj.inst_logic_kinds = _RsIndexedSeq(rs_graph.inst_logic_kind_code, n_insts)
        obj.inst_x_um = _RsIndexedSeq(rs_graph.inst_x, n_insts if has_coords else 0)
        obj.inst_y_um = _RsIndexedSeq(rs_graph.inst_y, n_insts if has_coords else 0)
        obj.net_const_vals = _RsIndexedSeq(rs_graph.net_const, n_nets)
        obj.net_is_clock = _RsIndexedSeq(rs_graph.net_is_clock_val, n_nets)
        obj._net_drivers = _RsIndexedSeq(rs_graph.net_drivers_raw, n_nets)
        obj._net_loads = _RsIndexedSeq(rs_graph.net_loads_raw, n_nets)
        obj.pin_offsets_um = {}
        obj._port_index = {name: i for i, name in enumerate(obj.port_names)}
        obj._pin_name_to_id = {name: i for i, name in enumerate(obj.pin_names)}
        return obj

    def is_mmap_backed(self) -> bool:
        return bool(self._rs.is_mmap_backed())

    def estimated_memory_bytes(self) -> int:
        return int(self._rs.memory_bytes())

    def save_disk_snapshot(self, snapshot_path: str | Path) -> int:
        """Atomically persist a Rust-backed `RsNetlistGraph` snapshot (`NGSC0002`) + `.meta.json` to local disk."""
        dst = Path(snapshot_path)
        dst.parent.mkdir(parents=True, exist_ok=True)
        meta_path = dst.with_suffix(".meta.json")
        meta_tmp = dst.with_suffix(f".meta.tmp.{os.getpid()}.{threading.get_ident()}.json")
        meta_payload = {
            "format": "NGSC0002",
            "top_module": self.top_module,
            "source_kind": self.source_kind,
            "die_bbox_um": list(self.die_bbox_um) if self.die_bbox_um is not None else None,
        }
        written = int(self._rs.save_snapshot_rs(str(dst)))
        try:
            meta_tmp.write_text(json.dumps(meta_payload, separators=(",", ":")), encoding="utf-8")
            os.replace(meta_tmp, meta_path)
        except Exception:
            try:
                meta_tmp.unlink(missing_ok=True)
            except Exception:
                pass
            raise
        return written

    @classmethod
    def load_disk_snapshot(
        cls,
        snapshot_path: str | Path,
        *,
        summary: NetlistPackSummary,
    ) -> "NetlistGraph | None":
        """Open a pre-built `NGSC0002` snapshot as a zero-copy Rust `mmap` (returns `None` on miss/mismatch)."""
        rs_mod = require_rust_accel()
        dst = Path(snapshot_path)
        meta_path = dst.with_suffix(".meta.json")
        if not dst.is_file() or not meta_path.is_file():
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if meta.get("format") != "NGSC0002":
                return None
            raw_bbox = meta.get("die_bbox_um")
            die_bbox = (
                (float(raw_bbox[0]), float(raw_bbox[1]), float(raw_bbox[2]), float(raw_bbox[3]))
                if isinstance(raw_bbox, list) and len(raw_bbox) == 4
                else None
            )
            rs_g = rs_mod.RsNetlistGraph.load_snapshot_rs(str(dst))
            return cls.from_rust(
                rs_g,
                top_module=str(meta.get("top_module") or summary.top_module or ""),
                summary=summary,
                source_kind=str(meta.get("source_kind") or summary.source_kind or "verilog"),
                die_bbox_um=die_bbox,
            )
        except Exception:
            return None

    def inst_master(self, inst_id: int) -> str:
        return self._rs.inst_master(inst_id)

    def inst_logic_kind(self, inst_id: int) -> str:
        return self._rs.inst_logic_kind(inst_id)

    def inst_hier(self, inst_id: int) -> str:
        return self._rs.inst_hier(inst_id)

    def inst_pin_offset_um(self, inst_id: int, pin_name: str) -> tuple[float, float]:
        return self._rs.inst_pin_offset_um(inst_id, pin_name)

    def inst_pins(self, inst_id: int) -> list[PinEndpoint]:
        return [
            PinEndpoint(
                is_port=False,
                node_id=inst_id,
                pin_name=pn,
                direction=pd,
                role=pr,
                net_id=nid,
            )
            for pn, pd, pr, nid in self._rs.inst_pins_raw(inst_id)
        ]

    def net_driver_count(self, net_id: int) -> int:
        return int(self._rs.net_driver_count(net_id))

    def net_load_count(self, net_id: int) -> int:
        return int(self._rs.net_load_count(net_id))

    def net_has_clock_load(self, net_id: int) -> bool:
        return bool(self._rs.net_has_clock_load(net_id))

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
        return self._rs.find_inst_id(name)

    def find_net_id(self, name: str) -> int | None:
        return self._rs.find_net_id(name)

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

        fb = self._rs.resolve_object_fallback(q)
        if fb is None:
            return None
        rkind, rnid, rpin, rcanon = fb
        return ResolvedTarget(kind=rkind, node_id=int(rnid), pin_name=(rpin or None), canonical_name=rcanon)

    def search(self, query: str, *, kind: Literal["all", "instance", "net", "port"] = "all", limit: int = 30) -> list[dict[str, Any]]:
        eff_limit = max(0, int(limit))
        if eff_limit == 0:
            return []
        return list(self._rs.search(query, kind, eff_limit))


def decode_netlist_graph(
    index_frame: bytes,
    load_part: Callable[[NetlistPartRef], bytes],
    *,
    load_cas_frame: Callable[[str], bytes] | None = None,
) -> NetlistGraph:
    index = decode_netlist_index(index_frame)
    if index.overlay is not None:
        return _decode_netlist_graph_overlay(index, load_part, load_cas_frame=load_cas_frame)

    rs_mod = require_rust_accel()
    meta_raw_rs: bytes | None = None
    cdc_part_specs_rs: list[tuple[int, bytes, str]] = []
    orphan_rows_rs: list[tuple[str, str, int, float, float]] = []
    for pref in index.parts:
        frame = load_part(pref)
        if pref.kind == "cdc_chunk":
            cdc_part_specs_rs.append((pref.chunk_index, frame, pref.sha256))
            continue
        if sha256(frame).hexdigest() != pref.sha256:
            raise ValueError(f"Checksum mismatch for netlist part {pref.part_no}.")
        _, atype, body = unpack_netlist_frame(frame)
        if atype != NETLIST_ARTIFACT_TYPE_PART:
            raise ValueError(f"Part {pref.part_no} is not a DAFPNETL part frame.")
        raw = zlib.decompress(body)
        if pref.kind == "meta":
            meta_raw_rs = raw
        elif pref.kind == "orphans":
            for row in json.loads(raw.decode("utf-8")):
                ix = float(row[3]) if len(row) >= 5 else 0.0
                iy = float(row[4]) if len(row) >= 5 else 0.0
                orphan_rows_rs.append((str(row[0]), str(row[1]), int(row[2]) & 0xFF, ix, iy))
    if meta_raw_rs is None:
        raise ValueError("DAFPNETL pack is missing meta part.")
    meta_rs = json.loads(meta_raw_rs.decode("utf-8"))
    top_module_rs = str(meta_rs["top_module"])
    source_kind_rs = str(meta_rs.get("source_kind") or index.summary.source_kind or "verilog")
    has_coords_rs = bool(meta_rs.get("has_coords"))
    raw_bbox_rs = meta_rs.get("die_bbox_um")
    die_bbox_rs: tuple[float, float, float, float] | None = (
        (float(raw_bbox_rs[0]), float(raw_bbox_rs[1]), float(raw_bbox_rs[2]), float(raw_bbox_rs[3]))
        if isinstance(raw_bbox_rs, list) and len(raw_bbox_rs) == 4
        else index.die_bbox_um
    )
    cdc_part_specs_rs.sort(key=lambda kv: kv[0])
    specs_in = [(fb, sh, None, 0, True) for _, fb, sh in cdc_part_specs_rs]
    ports_in = [
        (
            str(prow[0]),
            int(prow[1]) & 0xFF,
            str(prow[2]),
            float(prow[3]) if len(prow) >= 5 else 0.0,
            float(prow[4]) if len(prow) >= 5 else 0.0,
        )
        for prow in (meta_rs.get("ports") or ())
    ]
    rs_g = rs_mod.RsNetlistGraph.decode_from_parts_rs(
        specs_in, orphan_rows_rs, ports_in, die_bbox_rs, has_coords_rs, False, 0
    )
    return NetlistGraph.from_rust(
        rs_g,
        top_module=top_module_rs,
        summary=index.summary,
        source_kind=source_kind_rs,
        die_bbox_um=die_bbox_rs,
    )


def _decode_netlist_graph_overlay(
    top_index: NetlistPackIndex,
    load_part: Callable[[NetlistPartRef], bytes],
    *,
    load_cas_frame: Callable[[str], bytes] | None = None,
) -> NetlistGraph:
    """Resolve a bounded-depth overlay `DAFPNETL` v2 chain (`L0..Ld`) into an exact `NetlistGraph` via Rust."""
    if load_cas_frame is None:
        raise ValueError("Overlay netlist_pack requires load_cas_frame callback to load ancestor layers.")
    rs_mod = require_rust_accel()

    chain_rev: list[NetlistPackIndex] = [top_index]
    tombs_net_rev: list[list[DecodedTombstoneLayer]] = []
    tombs_orph_rev: list[list[DecodedTombstoneLayer]] = []
    cur = top_index
    visited: set[str] = set()
    for _ in range(16):
        ov = cur.overlay
        if ov is None:
            tombs_net_rev.append([])
            tombs_orph_rev.append([])
            break
        if ov.tombstone_sha256:
            tframe = load_cas_frame(ov.tombstone_sha256)
            if sha256(tframe).hexdigest() != ov.tombstone_sha256:
                raise ValueError(f"Checksum mismatch for netlist tombstone {ov.tombstone_sha256[:12]}.")
            nlayers, olayers = decode_netlist_tombstone_artifact(tframe)
            tombs_net_rev.append(nlayers)
            tombs_orph_rev.append(olayers)
        else:
            tombs_net_rev.append([])
            tombs_orph_rev.append([])
        psha = ov.parent_index_sha256
        if psha in visited:
            raise ValueError("Cycle detected in netlist_pack overlay chain.")
        visited.add(psha)
        pframe = load_cas_frame(psha)
        if sha256(pframe).hexdigest() != psha:
            raise ValueError(f"Checksum mismatch for ancestor netlist index {psha[:12]}.")
        cur = decode_netlist_index(pframe)
        chain_rev.append(cur)

    indices = list(reversed(chain_rev))
    tombs_net = list(reversed(tombs_net_rev))
    tombs_orph = list(reversed(tombs_orph_rev))
    depth_len = len(indices)

    def _merge_tomb_layers(layers: list[DecodedTombstoneLayer]) -> tuple[bool, bytes | None]:
        combined_bs: bytes | None = None
        for tl in layers:
            if tl.mode == 2:
                return True, None
            if tl.mode == 1 and tl.bitset is not None:
                combined_bs = bitset_or_bytes(combined_bs, tl.bitset)
        return False, combined_bs

    net_all_dead: list[bool] = [False] * depth_len
    net_eff_tombs: list[bytes | None] = [None] * depth_len
    orph_all_dead: list[bool] = [False] * depth_len
    orph_eff_tombs: list[bytes | None] = [None] * depth_len
    for k in range(depth_len - 1):
        n_for_k = [tombs_net[j][k] for j in range(k + 1, depth_len) if k < len(tombs_net[j])]
        if n_for_k:
            dead_k, bs_k = _merge_tomb_layers(n_for_k)
            net_all_dead[k] = dead_k
            net_eff_tombs[k] = bs_k
        o_for_k = [tombs_orph[j][k] for j in range(k + 1, depth_len) if k < len(tombs_orph[j])]
        if o_for_k:
            dead_o, bs_o = _merge_tomb_layers(o_for_k)
            orph_all_dead[k] = dead_o
            orph_eff_tombs[k] = bs_o

    meta_raw: bytes | None = None
    for pref in top_index.parts:
        if pref.kind == "meta":
            frame = load_part(pref)
            if sha256(frame).hexdigest() != pref.sha256:
                raise ValueError(f"Checksum mismatch for netlist meta part {pref.part_no}.")
            _, atype, body = unpack_netlist_frame(frame)
            if atype != NETLIST_ARTIFACT_TYPE_PART:
                raise ValueError("Invalid netlist meta part frame.")
            meta_raw = zlib.decompress(body)
            break
    if meta_raw is None:
        raise ValueError("Overlay DAFPNETL pack is missing top meta part.")
    meta = json.loads(meta_raw.decode("utf-8"))
    top_module = str(meta["top_module"])
    source_kind = str(meta.get("source_kind") or top_index.summary.source_kind or "verilog")
    has_coords = bool(meta.get("has_coords"))
    raw_bbox = meta.get("die_bbox_um")
    die_bbox: tuple[float, float, float, float] | None = (
        (float(raw_bbox[0]), float(raw_bbox[1]), float(raw_bbox[2]), float(raw_bbox[3]))
        if isinstance(raw_bbox, list) and len(raw_bbox) == 4
        else top_index.die_bbox_um
    )

    specs_ov: list[tuple[bytes, str, bytes | None, int, bool]] = []
    orphan_rows_ov: list[tuple[str, str, int, float, float]] = []
    for k, idx_k in enumerate(indices):
        is_top = k == depth_len - 1
        if not net_all_dead[k]:
            tomb_k = net_eff_tombs[k]
            cdc_refs = sorted([p for p in idx_k.parts if p.kind == "cdc_chunk"], key=lambda p: p.chunk_index)
            flat_off = 0
            for pref in cdc_refs:
                n_in_chunk = pref.net_count
                if tomb_k is not None and n_in_chunk > 0 and bitset_slice_all_dead(tomb_k, flat_off, n_in_chunk):
                    flat_off += n_in_chunk
                    continue
                frame = load_part(pref) if is_top else load_cas_frame(pref.sha256)
                specs_ov.append((frame, pref.sha256, tomb_k, flat_off, is_top))
                flat_off += n_in_chunk
        if not orph_all_dead[k]:
            otomb_k = orph_eff_tombs[k]
            orph_refs = sorted([p for p in idx_k.parts if p.kind == "orphans"], key=lambda p: p.chunk_index)
            o_flat_off = 0
            for pref in orph_refs:
                frame = load_part(pref) if is_top else load_cas_frame(pref.sha256)
                if sha256(frame).hexdigest() != pref.sha256:
                    raise ValueError(f"Checksum mismatch for netlist orphans part {pref.sha256[:12]}.")
                _, atype, body = unpack_netlist_frame(frame)
                if atype != NETLIST_ARTIFACT_TYPE_PART:
                    raise ValueError("Invalid netlist orphans part frame.")
                orows = json.loads(zlib.decompress(body).decode("utf-8"))
                for oi, row in enumerate(orows):
                    fi = o_flat_off + oi
                    if otomb_k is not None:
                        bi = fi >> 3
                        if bi < len(otomb_k) and (otomb_k[bi] & (1 << (fi & 7))):
                            continue
                    ix = float(row[3]) if len(row) >= 5 else 0.0
                    iy = float(row[4]) if len(row) >= 5 else 0.0
                    orphan_rows_ov.append((str(row[0]), str(row[1]), int(row[2]) & 0xFF, ix, iy))
                o_flat_off += len(orows)
    ports_ov = [
        (
            str(prow[0]),
            int(prow[1]) & 0xFF,
            str(prow[2]),
            float(prow[3]) if len(prow) >= 5 else 0.0,
            float(prow[4]) if len(prow) >= 5 else 0.0,
        )
        for prow in (meta.get("ports") or ())
    ]
    rs_g = rs_mod.RsNetlistGraph.decode_from_parts_rs(
        specs_ov, orphan_rows_ov, ports_ov, die_bbox, has_coords, True, 0
    )
    return NetlistGraph.from_rust(
        rs_g,
        top_module=top_module,
        summary=top_index.summary,
        source_kind=source_kind,
        die_bbox_um=die_bbox,
    )
