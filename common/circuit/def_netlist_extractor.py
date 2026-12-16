"""DEF + LEF(+ optional Liberty) Netlist Extractor producing unified `ElaboratedNetlist` for `DAFPNETL` v2.

Allows both `vwp.floorplan` and `vwp.circuit --def` to build the exact same CDC/CAS `DAFPNETL` v2
pack containing full gate-level connectivity (for GCA Schematic/SDC) AND physical coordinates +
macro pin edge offsets (for Floorplan Review Data Flylines).
"""
from __future__ import annotations

from collections import Counter, defaultdict
import os
from pathlib import Path
import re
from typing import Any, Callable, Sequence

from common.floorplan._rust_accel import get_rust_accel
from common.floorplan.classifier import CELL_KIND_FF, CELL_KIND_LAT, infer_cell_kind_from_master
from common.floorplan.lef_parser import CHUNK_BYTES, _iter_raw_chunks
from common.floorplan.models import FloorplanScene, oriented_size, transform_local_point
from common.floorplan.pin_pack import ORIENT_TO_CODE

from .cell_meta import CellMetaLibrary, PinDirection, PinRole
from .netlist_pack import (
    LOGIC_KIND_TO_CODE,
    NETLIST_L0_PROMOTE_RATIO,
    NETLIST_MAX_OVERLAY_DEPTH,
    NetlistOverlayRef,
    NetlistPackIndex,
    PIN_DIR_TO_CODE,
    PIN_ROLE_TO_CODE,
    assemble_netlist_pack_from_rust,
    build_netlist_pack,
    select_netlist_overlay_anchor,
)
from .verilog_parser import ElaboratedInstance, ElaboratedNetlist, ElaboratedPin

_DESIGN_RE = re.compile(rb"^[ \t]*DESIGN[ \t]+(\S+)[ \t]*;", re.IGNORECASE | re.MULTILINE)
_UNITS_RE = re.compile(rb"UNITS\s+DISTANCE\s+MICRONS\s+(\d+)", re.IGNORECASE)
_DIEAREA_RE = re.compile(rb"DIEAREA\s*(.*?);", re.IGNORECASE | re.DOTALL)
_DIE_PT_RE = re.compile(rb"\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)")
_END_SECTIONS: tuple[bytes, ...] = (
    b"COMPONENTS",
    b"PINS",
    b"NETS",
    b"SPECIALNETS",
    b"GROUPS",
    b"REGIONS",
    b"BLOCKAGES",
    b"VIAS",
    b"NONDEFAULTRULES",
    b"PROPERTYDEFINITIONS",
    b"SCANCHAINS",
    b"PINPROPERTIES",
    b"SLOTS",
    b"FILLS",
    b"STYLES",
)
# Only sections with an explicit `END <SECTION>` marker in DEF 5.8.
# Single-statement top-level declarations (`ROW`, `TRACKS`, `GCELLGRID`, `UNITS`, etc.)
# have NO `END` marker and are skipped naturally until the next top-level section keyword.
_TOP_SEC_START_RE = re.compile(
    rb"(?im)^[ \t]*(" + b"|".join(_END_SECTIONS) + rb")\b"
)
_END_SEC_RES: dict[bytes, re.Pattern[bytes]] = {
    kw: re.compile(rb"(?im)^[ \t]*END[ \t]+" + kw + rb"\b")
    for kw in _END_SECTIONS
}
_NO_COUNT_HEADER_SECS: frozenset[bytes] = frozenset({b"PROPERTYDEFINITIONS"})
_COMP_ENTRY_RE = re.compile(
    rb"-\s+(\S+)\s+(\S+).*?\+\s*(?:PLACED|FIXED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)\s+([A-Z]+)",
    re.IGNORECASE | re.DOTALL,
)
_PIN_ENTRY_RE = re.compile(rb"-\s+(\S+)", re.IGNORECASE)
_PIN_NET_RE = re.compile(rb"\+\s*NET\s+(\S+)", re.IGNORECASE)
_PIN_DIR_RE = re.compile(rb"\+\s*DIRECTION\s+(INPUT|OUTPUT|INOUT|FEEDTHRU)\b", re.IGNORECASE)
_PIN_PLACED_RE = re.compile(
    rb"\+\s*(?:PLACED|FIXED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)",
    re.IGNORECASE,
)
_NET_USE_RE = re.compile(rb"\+\s*USE\s+([A-Za-z0-9_]+)", re.IGNORECASE)
_NET_CONN_RE = re.compile(rb"\(\s*(\S+)\s+(\S+)(?:\s+\+\s*SYNTHESIZED)?\s*\)", re.IGNORECASE)
_NET_PROP_CUT_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|VPIN|SUBNET|XTALK|NONDEFAULTRULE|"
    rb"SOURCE|FIXEDBUMP|FREQUENCY|ORIGINAL|USE|PATTERN|ESTCAP|WEIGHT|PROPERTY)\b",
    re.IGNORECASE,
)

_SKIP_NET_USES: frozenset[bytes] = frozenset({b"POWER", b"GROUND", b"ANALOG"})
_CLOCK_NET_USES: frozenset[bytes] = frozenset({b"CLOCK"})


def _unescape_def_bytes(raw: bytes) -> str:
    if b"\\" in raw:
        return raw.replace(b"\\", b"").decode("utf-8", "replace").strip()
    return raw.decode("utf-8", "replace").strip()


def _trim_tail_preserve_line_boundary(buf: bytearray, keep: int = 256) -> None:
    """Drop processed prefix while never exposing a mid-line byte at offset 0."""
    if len(buf) <= keep:
        return
    last_nl = buf.rfind(b"\n")
    if last_nl > 0:
        del buf[:last_nl]
    if len(buf) > keep + 1:
        del buf[: len(buf) - keep]
        buf[0:0] = b"#"


def _iter_def_section_statements(def_path: Path, target_sections: frozenset[bytes]) -> Any:
    current_sec: bytes | None = None
    end_re: re.Pattern[bytes] | None = None
    buf = bytearray()
    seen_design = False
    seen_units = False
    seen_diearea = False

    for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
        buf.extend(chunk)

        while True:
            if current_sec is None:
                m = _TOP_SEC_START_RE.search(buf)
                if not (seen_design and seen_units and seen_diearea):
                    header_slice = buf[: m.start()] if m else buf
                    if not seen_design:
                        dm = _DESIGN_RE.search(header_slice)
                        if dm:
                            seen_design = True
                            yield (b"__DESIGN__", dm.group(1))
                    if not seen_units:
                        um = _UNITS_RE.search(header_slice)
                        if um:
                            seen_units = True
                            yield (b"__UNITS__", um.group(1))
                    if not seen_diearea:
                        am = _DIEAREA_RE.search(header_slice)
                        if am:
                            seen_diearea = True
                            yield (b"__DIEAREA__", am.group(1))
                if not m:
                    if not seen_diearea and len(buf) < 65536 and b"DIEAREA" in buf.upper():
                        break
                    _trim_tail_preserve_line_boundary(buf)
                    break
                sec_kw = m.group(1).upper()
                if sec_kw in _NO_COUNT_HEADER_SECS:
                    hdr_end = buf.find(b"\n", m.end())
                else:
                    # DEF section headers end with `;` (e.g. `COMPONENTS 12345 ;`)
                    semi_pos = buf.find(b";", m.end())
                    nl_pos = buf.find(b"\n", m.end())
                    if semi_pos >= 0 and (nl_pos < 0 or semi_pos < nl_pos):
                        hdr_end = semi_pos
                    else:
                        hdr_end = nl_pos
                if hdr_end < 0:
                    del buf[: m.start()]
                    break
                del buf[: hdr_end + 1]
                end_re = _END_SEC_RES[sec_kw]
                current_sec = sec_kw if sec_kw in target_sections else b"__SKIP__"
                continue

            if current_sec == b"__SKIP__":
                assert end_re is not None
                em = end_re.search(buf)
                if not em:
                    _trim_tail_preserve_line_boundary(buf)
                    break
                nl = buf.find(b"\n", em.end())
                if nl < 0:
                    del buf[: em.start()]
                    break
                del buf[: nl + 1]
                current_sec = None
                end_re = None
                continue

            assert end_re is not None
            em = end_re.search(buf)
            if em:
                sec_body = bytes(buf[: em.start()])
                nl = buf.find(b"\n", em.end())
                if nl < 0:
                    del buf[: em.end()]
                else:
                    del buf[: nl + 1]
                sec_out = current_sec
                current_sec = None
                end_re = None
                last_s = sec_body.rfind(b";")
                if last_s >= 0:
                    for stmt in sec_body[:last_s].split(b";"):
                        yield (sec_out, stmt)
                if nl < 0:
                    break
                continue

            last_semi = buf.rfind(b";")
            if last_semi < 0:
                break
            ready = bytes(buf[:last_semi])
            del buf[: last_semi + 1]
            for stmt in ready.split(b";"):
                yield (current_sec, stmt)
            break

    if current_sec and current_sec != b"__SKIP__" and buf:
        assert end_re is not None
        em = end_re.search(buf)
        tail = bytes(buf[: em.start()]) if em else bytes(buf)
        last_s = tail.rfind(b";")
        if last_s >= 0:
            for stmt in tail[:last_s].split(b";"):
                yield (current_sec, stmt)


def extract_def_elaborated_netlist(
    def_path: Path,
    *,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    cell_lib: CellMetaLibrary | None = None,
    scene: FloorplanScene | None = None,
    include_clock_nets: bool = True,
    max_net_pins: int = 8192,
) -> ElaboratedNetlist:
    """Parse DEF `PINS`, `COMPONENTS`, and `NETS` into a unified `ElaboratedNetlist` with physical metadata."""
    lef = lef_macros or {}
    lib = cell_lib or CellMetaLibrary()

    # Build fast LEF pin-direction lookup (supplements CellMetaLibrary)
    lef_pin_dirs: dict[str, dict[str, PinDirection]] = {}
    lef_sizes: dict[str, tuple[float, float]] = {}
    lef_is_block: set[str] = set()
    for mname, info in lef.items():
        lef_sizes[mname] = (float(info.get("width") or 0.0), float(info.get("height") or 0.0))
        if str(info.get("class") or "").upper() in ("BLOCK", "PAD", "RING"):
            lef_is_block.add(mname)
        pdict: dict[str, PinDirection] = {}
        for ps in info.get("pin_shapes") or ():
            if len(ps) >= 2:
                dc = int(ps[1]) & 0x3
                pdict[str(ps[0])] = ("INPUT", "OUTPUT", "INOUT", "INOUT")[dc]  # type: ignore[assignment]
        for pnm in info.get("input_pins") or ():
            pdict.setdefault(str(pnm), "INPUT")
        for pnm in info.get("output_pins") or ():
            s = str(pnm)
            pdict[s] = "INOUT" if pdict.get(s) == "INPUT" else "OUTPUT"
        if pdict:
            lef_pin_dirs[mname] = pdict

    top_module = scene.design_name if scene is not None else def_path.stem
    dbu = int(scene.stats.get("dbu_per_micron") or 1000) if scene is not None else 1000
    die_bbox: tuple[float, float, float, float] | None = scene.die_bbox if scene is not None else None

    inst_master: dict[str, str] = {}
    inst_logic_kind: dict[str, str] = {}
    inst_coords_um: dict[str, tuple[float, float]] = {}
    macro_geom: dict[str, tuple[str, float, float, float, float, str, float, float]] = {}

    port_dir_map: dict[str, PinDirection] = {}
    port_net_map: dict[str, str] = {}
    port_coords_um: dict[str, tuple[float, float]] = {}

    # Pre-seed Hard Macros & Ports from FloorplanScene if provided
    if scene is not None:
        for m in scene.macros:
            ow, oh = oriented_size(m.width, m.height, m.orient)
            cx = m.llx + ow * 0.5
            cy = m.lly + oh * 0.5
            inst_master[m.inst_name] = m.master
            inst_logic_kind[m.inst_name] = "MACRO"
            inst_coords_um[m.inst_name] = (cx, cy)
            macro_geom[m.inst_name] = (m.master, m.llx, m.lly, m.width, m.height, m.orient, cx, cy)
        for p in scene.pins:
            pd: PinDirection = p.direction if p.direction in ("INPUT", "OUTPUT", "INOUT") else "INOUT"
            port_dir_map[p.name] = pd
            port_coords_um[p.name] = (float(p.x), float(p.y))

    inst_pins_acc: dict[str, list[ElaboratedPin]] = defaultdict(list)
    pin_offsets_um: dict[tuple[str, str], tuple[float, float]] = {}
    clock_nets: set[str] = set()

    raw_nets_deferred: list[tuple[str, bool, list[tuple[str, str]]]] = []
    saw_components = False

    def _classify_instance_logic_kind(master_name: str, is_macro: bool) -> str:
        if is_macro or master_name in lef_is_block:
            return "MACRO"
        # Prefer CellMetaLibrary (exact Liberty/heuristic gate symbols: ICG, MUX, AND, BUF, FF, LATCH...)
        lk = lib.get_or_infer(master_name).logic_kind
        if lk != "UNKNOWN":
            return lk
        linfo = lef.get(master_name)
        if linfo:
            ck = linfo.get("cell_kind")
            if ck == CELL_KIND_FF or ck == "ff":
                return "FF"
            if ck == CELL_KIND_LAT or ck == "lat":
                return "LATCH"
            if linfo.get("is_sequential"):
                return "FF"
        fc = infer_cell_kind_from_master(master_name, linfo)
        if fc == "ff":
            return "FF"
        if fc == "lat":
            return "LATCH"
        return "COMBO"

    def _resolve_pin_dir_role(master_name: str, pin_name: str) -> tuple[PinDirection, PinRole]:
        l_dir = lef_pin_dirs.get(master_name, {}).get(pin_name)
        pm = lib.pin_meta(master_name, pin_name)
        pdir: PinDirection = l_dir if l_dir is not None else pm.direction
        prole: PinRole = pm.role
        if pdir == "OUTPUT" and prole == "DATA_IN":
            prole = "DATA_OUT"
        elif pdir == "INPUT" and prole == "DATA_OUT":
            prole = "DATA_IN"
        elif pdir == "INOUT" and prole in ("UNKNOWN", "DATA_IN", "DATA_OUT"):
            prole = "INOUT"
        return pdir, prole

    def _resolve_macro_pin_offset(inst_name: str, pin_name: str) -> tuple[float, float] | None:
        mg = macro_geom.get(inst_name)
        if mg is None:
            return None
        m_master, llx, lly, w, h, orient, cx, cy = mg
        linfo = lef.get(m_master)
        if not linfo:
            return None
        pcenters = linfo.get("pin_centers")
        if not pcenters:
            return None
        uv = pcenters.get(pin_name)
        if uv is None:
            return None
        wx, wy = transform_local_point(float(uv[0]), float(uv[1]), w, h, orient, llx, lly)
        return (wx - cx, wy - cy)

    def _ingest_net(net_name: str, is_clock: bool, pairs: list[tuple[str, str]]) -> None:
        if len(pairs) > max_net_pins:
            return
        if is_clock:
            clock_nets.add(net_name)
        for itok, ptok in pairs:
            if itok == "PIN":
                port_net_map[ptok] = net_name
                port_dir_map.setdefault(ptok, "INOUT")
                continue
            if itok not in inst_master:
                continue
            mname = inst_master[itok]
            pdir, prole = _resolve_pin_dir_role(mname, ptok)
            if is_clock and pdir == "INPUT" and prole == "DATA_IN":
                prole = "CLOCK"
            inst_pins_acc[itok].append(
                ElaboratedPin(pin_name=ptok, net_name=net_name, direction=pdir, role=prole)
            )
            if itok in macro_geom:
                off = _resolve_macro_pin_offset(itok, ptok)
                if off is not None and (abs(off[0]) > 1e-4 or abs(off[1]) > 1e-4):
                    pin_offsets_um[(itok, ptok)] = off

    for sec, stmt in _iter_def_section_statements(def_path, frozenset({b"PINS", b"COMPONENTS", b"NETS"})):
        if sec == b"__DESIGN__":
            if scene is None:
                top_module = _unescape_def_bytes(stmt) or top_module
            continue
        if sec == b"__UNITS__":
            try:
                v = int(stmt)
                if v > 0:
                    dbu = v
            except ValueError:
                pass
            continue
        if sec == b"__DIEAREA__":
            if die_bbox is None:
                pts = [(int(m.group(1)) / dbu, int(m.group(2)) / dbu) for m in _DIE_PT_RE.finditer(stmt)]
                if pts:
                    xs = [p[0] for p in pts]
                    ys = [p[1] for p in pts]
                    if max(xs) > min(xs) and max(ys) > min(ys):
                        die_bbox = (min(xs), min(ys), max(xs), max(ys))
            continue

        if sec == b"PINS":
            pm = _PIN_ENTRY_RE.search(stmt)
            if not pm:
                continue
            pname = _unescape_def_bytes(pm.group(1))
            dm = _PIN_DIR_RE.search(stmt)
            raw_dir = dm.group(1).decode("ascii", "replace").upper() if dm else "INOUT"
            pdir: PinDirection = raw_dir if raw_dir in ("INPUT", "OUTPUT", "INOUT") else "INOUT"
            port_dir_map[pname] = pdir
            nm_m = _PIN_NET_RE.search(stmt)
            if nm_m:
                port_net_map[pname] = _unescape_def_bytes(nm_m.group(1))
            if pname not in port_coords_um:
                pl = _PIN_PLACED_RE.search(stmt)
                if pl:
                    port_coords_um[pname] = (int(pl.group(1)) / dbu, int(pl.group(2)) / dbu)
            continue

        if sec == b"COMPONENTS":
            saw_components = True
            cm = _COMP_ENTRY_RE.search(stmt)
            if not cm:
                continue
            iname = _unescape_def_bytes(cm.group(1))
            if iname in macro_geom:
                continue
            mname = _unescape_def_bytes(cm.group(2))
            lx = int(cm.group(3)) / dbu
            ly = int(cm.group(4)) / dbu
            ori = cm.group(5).decode("ascii", "replace").upper()
            mw, mh = lef_sizes.get(mname, (0.0, 0.0))
            ow, oh = oriented_size(mw, mh, ori)
            cx = lx + ow * 0.5
            cy = ly + oh * 0.5
            inst_master[iname] = mname
            inst_coords_um[iname] = (cx, cy)
            is_mac = mname in lef_is_block
            inst_logic_kind[iname] = _classify_instance_logic_kind(mname, is_mac)
            if is_mac:
                macro_geom[iname] = (mname, lx, ly, mw, mh, ori, cx, cy)
            continue

        if sec == b"NETS":
            dash = stmt.find(b"-")
            if dash < 0:
                continue
            use_m = _NET_USE_RE.search(stmt, dash + 1)
            is_clock = False
            if use_m:
                uval = use_m.group(1).upper()
                if uval in _SKIP_NET_USES:
                    continue
                if uval in _CLOCK_NET_USES:
                    if not include_clock_nets:
                        continue
                    is_clock = True
            prop_m = _NET_PROP_CUT_RE.search(stmt, dash + 1)
            head = stmt[dash + 1 : prop_m.start()] if prop_m else stmt[dash + 1 :]
            head = head.lstrip()
            if not head:
                continue
            sp = -1
            for idx, ch in enumerate(head):
                if ch in (32, 9, 10, 13):
                    sp = idx
                    break
            if sp <= 0:
                continue
            net_name = _unescape_def_bytes(head[:sp])
            if not net_name:
                continue
            conn_region = head[sp + 1 :]
            pairs = [(_unescape_def_bytes(m.group(1)), _unescape_def_bytes(m.group(2))) for m in _NET_CONN_RE.finditer(conn_region)]
            if not pairs or len(pairs) > max_net_pins:
                continue
            if not saw_components and len(inst_master) <= len(macro_geom):
                raw_nets_deferred.append((net_name, is_clock, pairs))
            else:
                _ingest_net(net_name, is_clock, pairs)

    for net_name, is_clock, pairs in raw_nets_deferred:
        _ingest_net(net_name, is_clock, pairs)

    # Assemble ElaboratedInstances & summary counters
    instances: list[ElaboratedInstance] = []
    hier_counts: Counter[str] = Counter()
    lk_counts: Counter[str] = Counter()
    master_counts: Counter[str] = Counter()

    for iname, mname in inst_master.items():
        lk = inst_logic_kind.get(iname, "COMBO")
        phier = iname.rsplit("/", 1)[0] if "/" in iname else ""
        pins = inst_pins_acc.get(iname, [])
        instances.append(
            ElaboratedInstance(
                inst_name=iname,
                master=mname,
                logic_kind=lk,
                parent_hier=phier,
                pins=pins,
            )
        )
        hier_counts[phier] += 1
        lk_counts[lk] += 1
        master_counts[mname] += 1

    ports: list[tuple[str, PinDirection, str]] = [
        (pname, port_dir_map.get(pname, "INOUT"), port_net_map.get(pname, pname))
        for pname in sorted(set(port_dir_map.keys()) | set(port_net_map.keys()))
    ]

    return ElaboratedNetlist(
        top_module=top_module,
        ports=ports,
        instances=instances,
        net_constants={},
        hierarchy_counts=dict(hier_counts),
        logic_kind_counts=dict(lk_counts),
        cell_master_counts=dict(master_counts),
        source_kind="def",
        die_bbox_um=die_bbox,
        clock_nets=clock_nets,
        inst_coords_um=inst_coords_um,
        port_coords_um=port_coords_um,
        pin_offsets_um=pin_offsets_um,
    )


def build_def_netlist_pack(
    def_path: Path,
    *,
    pack_id: str,
    design_stage: str = "",
    source_label: str = "",
    lef_macros: dict[str, dict[str, Any]] | None = None,
    cell_lib: CellMetaLibrary | None = None,
    scene: FloorplanScene | None = None,
    def_section_index: Any = None,
    include_clock_nets: bool = True,
    max_net_pins: int = 8192,
    workers: int | None = None,
    overlay_anchors: Sequence[dict[str, Any]] | None = None,
    fetch_digest_shards: Callable[[Sequence[str]], list[bytes] | None] | None = None,
    build_digest: bool = False,
    max_overlay_depth: int = NETLIST_MAX_OVERLAY_DEPTH,
    l0_promote_ratio: float = NETLIST_L0_PROMOTE_RATIO,
    overlay_extras_out: dict[str, Any] | None = None,
) -> tuple[bytes, list[bytes], NetlistPackIndex]:
    """Build unified `DAFPNETL` v2 CDC/CAS pack directly from DEF+LEF(+Liberty) using Rust Rayon when available."""
    rs_mod = get_rust_accel()
    if rs_mod is not None and hasattr(rs_mod, "build_def_netlist_pack_rs") and def_path.is_file():
        lef = lef_macros or {}
        lib = cell_lib or CellMetaLibrary()

        lef_sizes: dict[str, tuple[float, float]] = {}
        lef_is_block: list[str] = []
        lef_pin_dirs: dict[str, dict[str, int]] = {}
        lef_pin_centers: dict[str, dict[str, tuple[float, float]]] = {}
        lef_cell_kinds: dict[str, int] = {}

        for mname, info in lef.items():
            lef_sizes[mname] = (float(info.get("width") or 0.0), float(info.get("height") or 0.0))
            if str(info.get("class") or "").upper() in ("BLOCK", "PAD", "RING"):
                lef_is_block.append(mname)
            pdict: dict[str, int] = {}
            for ps in info.get("pin_shapes") or ():
                if len(ps) >= 2:
                    dc = int(ps[1]) & 0x3
                    pdict[str(ps[0])] = (1, 2, 3, 3)[dc]  # 1=INPUT, 2=OUTPUT, 3=INOUT
            for pnm in info.get("input_pins") or ():
                pdict.setdefault(str(pnm), 1)
            for pnm in info.get("output_pins") or ():
                s = str(pnm)
                pdict[s] = 3 if pdict.get(s) == 1 else 2
            if pdict:
                lef_pin_dirs[mname] = pdict
            pc = info.get("pin_centers")
            if isinstance(pc, dict) and pc:
                lef_pin_centers[mname] = {
                    str(pn): (float(v[0]), float(v[1]))
                    for pn, v in pc.items()
                    if isinstance(v, (tuple, list)) and len(v) >= 2
                }
            ck = info.get("cell_kind")
            if ck == CELL_KIND_FF or ck == "ff":
                lef_cell_kinds[mname] = 1
            elif ck == CELL_KIND_LAT or ck == "lat":
                lef_cell_kinds[mname] = 2
            elif info.get("is_sequential"):
                lef_cell_kinds[mname] = 1

        lib_logic_kinds: dict[str, int] = {}
        lib_pin_meta: dict[str, dict[str, tuple[int, int]]] = {}
        for mname, cm in getattr(lib, "_cells", {}).items():
            if cm.logic_kind and cm.logic_kind != "UNKNOWN":
                lib_logic_kinds[mname] = LOGIC_KIND_TO_CODE.get(cm.logic_kind, 0)
            if cm.pins:
                lib_pin_meta[mname] = {
                    pn: (PIN_DIR_TO_CODE.get(pm.direction, 0), PIN_ROLE_TO_CODE.get(pm.role, 0))
                    for pn, pm in cm.pins.items()
                }

        scene_macros: list[tuple[str, str, float, float, float, float, int]] = []
        scene_ports: list[tuple[str, int, float, float]] = []
        top_module = scene.design_name if scene is not None else def_path.stem.removesuffix(".def")
        dbu = float(scene.stats.get("dbu_per_micron") or 1000.0) if scene is not None else 1000.0
        if def_section_index is not None and getattr(def_section_index, "dbu", 0):
            dbu = float(def_section_index.dbu)
        die_bbox = scene.die_bbox if scene is not None else None
        if scene is not None:
            for m in scene.macros:
                scene_macros.append(
                    (m.inst_name, m.master, float(m.llx), float(m.lly), float(m.width), float(m.height), ORIENT_TO_CODE.get(m.orient, 0))
                )
            for p in scene.pins:
                pdc = PIN_DIR_TO_CODE.get(p.direction, 3) if p.direction in ("INPUT", "OUTPUT", "INOUT") else 3
                scene_ports.append((p.name, pdc, float(p.x), float(p.y)))

        comp_ranges = list(getattr(def_section_index, "comp_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
        pin_ranges = list(getattr(def_section_index, "pin_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
        net_ranges = list(getattr(def_section_index, "net_ranges", ()) or ()) if (def_section_index is not None and not getattr(def_section_index, "is_gz", False)) else []
        eff_workers = min(workers or (os.cpu_count() or 4), 16)

        if hasattr(rs_mod, "parse_def_netlist_store_rs") and (overlay_anchors or build_digest):
            rs_store = rs_mod.parse_def_netlist_store_rs(
                str(def_path),
                comp_ranges,
                pin_ranges,
                net_ranges,
                lef_sizes,
                lef_is_block,
                lef_pin_dirs,
                lef_pin_centers,
                lef_cell_kinds,
                lib_logic_kinds,
                lib_pin_meta,
                scene_macros,
                scene_ports,
                top_module,
                dbu,
                die_bbox,
                bool(include_clock_nets),
                int(max_net_pins),
                eff_workers,
            )
            best_anc, best_plan, ov_reason = select_netlist_overlay_anchor(
                rs_store,
                overlay_anchors=overlay_anchors,
                fetch_digest_shards=fetch_digest_shards,
                source_kind="def",
                max_overlay_depth=max_overlay_depth,
                l0_promote_ratio=l0_promote_ratio,
                workers=eff_workers,
            )
            eff_max = max(0, min(8, int(max_overlay_depth)))
            new_depth = (int(best_anc["depth"]) + 1) if (best_anc is not None and best_plan is not None) else 0
            want_dig = bool(build_digest) and (new_depth == 0 or new_depth < eff_max)
            rs_out = rs_store.encode_pack(best_plan, want_dig, new_depth, eff_workers)
            overlay_ref: NetlistOverlayRef | None = None
            if best_anc is not None and best_plan is not None:
                tomb_b = bytes(best_plan.tombstone_bytes)
                overlay_ref = NetlistOverlayRef(
                    parent_index_sha256=str(best_anc["index_sha256"]),
                    base_index_sha256=str(best_anc["base_index_sha256"]),
                    depth=new_depth,
                    ancestor_layer_net_counts=list(best_plan.ancestor_net_counts),
                    ancestor_layer_orphan_counts=list(best_plan.ancestor_orphan_counts),
                    tombstone_sha256=str(best_plan.tombstone_sha256),
                    tombstone_byte_length=len(tomb_b),
                    own_net_count=int(rs_out["own_net_count"]),
                    own_orphan_count=int(rs_out["own_orphan_count"]),
                    unchanged_net_count=int(best_plan.unchanged_nets),
                    changed_net_count=int(best_plan.changed_nets),
                    deleted_net_count=int(best_plan.deleted_nets),
                    parent_fp_ver=best_anc.get("fp_ver"),
                )
            if overlay_extras_out is not None:
                overlay_extras_out["tombstone_sha256"] = str(best_plan.tombstone_sha256) if overlay_ref is not None else None
                overlay_extras_out["tombstone_bytes"] = bytes(best_plan.tombstone_bytes) if overlay_ref is not None else None
                overlay_extras_out["digest_shards"] = [
                    (str(ds), bytes(db), int(dc)) for ds, db, dc in (rs_out.get("digest_shards") or [])
                ]
                overlay_extras_out["overlay_stats"] = {
                    "mode": "overlay" if overlay_ref is not None else "base",
                    "reason": ov_reason,
                    "depth": new_depth,
                    "own_net_count": int(rs_out["own_net_count"]),
                    "own_orphan_count": int(rs_out["own_orphan_count"]),
                    "digest_shard_count": len(overlay_extras_out["digest_shards"]),
                }
            return assemble_netlist_pack_from_rust(
                rs_out,
                pack_id=pack_id,
                design_stage=design_stage,
                source_label=source_label,
                overlay=overlay_ref,
            )

        rs_out = rs_mod.build_def_netlist_pack_rs(
            str(def_path),
            comp_ranges,
            pin_ranges,
            net_ranges,
            lef_sizes,
            lef_is_block,
            lef_pin_dirs,
            lef_pin_centers,
            lef_cell_kinds,
            lib_logic_kinds,
            lib_pin_meta,
            scene_macros,
            scene_ports,
            top_module,
            dbu,
            die_bbox,
            bool(include_clock_nets),
            int(max_net_pins),
            eff_workers,
        )
        return assemble_netlist_pack_from_rust(
            rs_out,
            pack_id=pack_id,
            design_stage=design_stage,
            source_label=source_label,
        )

    elab = extract_def_elaborated_netlist(
        def_path,
        lef_macros=lef_macros,
        cell_lib=cell_lib,
        scene=scene,
        include_clock_nets=include_clock_nets,
        max_net_pins=max_net_pins,
    )
    return build_netlist_pack(
        elab,
        pack_id=pack_id,
        design_stage=design_stage,
        source_label=source_label,
        workers=workers,
        overlay_anchors=overlay_anchors,
        fetch_digest_shards=fetch_digest_shards,
        build_digest=build_digest,
        max_overlay_depth=max_overlay_depth,
        l0_promote_ratio=l0_promote_ratio,
        overlay_extras_out=overlay_extras_out,
    )
