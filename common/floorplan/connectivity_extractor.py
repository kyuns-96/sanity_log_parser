"""Local DEF + LEF Netlist Connectivity Extractor for `DAFPCON1` Data Flyline Pack.

Streams DEF `UNITS`, `PINS`, `COMPONENTS`, and `NETS` (supports uncompressed `.def` and `.def.gz`),
skips `SPECIALNETS` and all `+ ROUTED`/`+ FIXED`/`+ COVER` wire geometry for high throughput,
and builds a canonical CDC-chunked `BuiltConnectivityPack` suitable for cross-version CAS dedup.
"""
from __future__ import annotations

from hashlib import sha256
from pathlib import Path
import re
import time
from typing import Any, Literal

from .classifier import CELL_KIND_FF, CELL_KIND_LAT, CELL_KIND_TO_CODE, infer_cell_kind_from_master
from .connectivity_pack import (
    BuiltConnectivityPack,
    CONN_DIR_FEEDTHRU,
    CONN_DIR_INOUT,
    CONN_DIR_INPUT,
    CONN_DIR_OUTPUT,
    CONN_NET_FLAG_CLOCK,
    CONN_NET_FLAG_HIGH_FANOUT,
    CONN_NODE_FF,
    CONN_NODE_LAT,
    CONN_NODE_MACRO,
    CONN_NODE_PORT,
    CONN_NODE_STD,
    ConnectivityNetRecord,
    ConnectivityNodeSpec,
    ConnectivityPinConn,
    DEFAULT_HIGH_FANOUT_THRESHOLD,
    build_connectivity_pack,
)
from .cts_pack import quantize_coord_u16
from .lef_parser import CHUNK_BYTES, _iter_raw_chunks
from .models import FloorplanScene, oriented_size, transform_local_point

_UNITS_RE = re.compile(rb"UNITS\s+DISTANCE\s+MICRONS\s+(\d+)", re.IGNORECASE)
_TOP_SEC_START_RE = re.compile(
    rb"(?im)^[ \t]*(COMPONENTS|PINS|NETS|SPECIALNETS|GROUPS|REGIONS|BLOCKAGES|VIAS|TRACKS|GCELLGRID)\b"
)
_COMP_ENTRY_RE = re.compile(
    rb"-\s+(\S+)\s+(\S+).*?\+\s*(?:PLACED|FIXED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)\s+([A-Z]+)",
    re.IGNORECASE | re.DOTALL,
)
_PIN_ENTRY_RE = re.compile(rb"-\s+(\S+)", re.IGNORECASE)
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

_FALLBACK_OUT_PINS: frozenset[str] = frozenset({
    "Q", "QN", "QB", "Q_N", "Z", "ZN", "ZB", "Y", "YN", "O", "OUT", "CO", "COUT", "S", "SUM", "SO",
    "GCLK", "ECK", "DO", "DOUT", "RDATA", "QA", "QB",
})
_FALLBACK_OUT_PREFIXES: tuple[str, ...] = ("Q[", "QN[", "DO[", "DOUT[", "RDATA[", "QA[", "QB[", "RD[", "OUT[")
_SKIP_NET_USES: frozenset[bytes] = frozenset({b"POWER", b"GROUND", b"ANALOG"})
_SKIP_CLOCK_USES: frozenset[bytes] = frozenset({b"CLOCK"})


def _unescape_def_bytes(raw: bytes) -> str:
    if b"\\" in raw:
        return raw.replace(b"\\", b"").decode("utf-8", "replace").strip()
    return raw.decode("utf-8", "replace").strip()


def _infer_pin_dir(
    master_pin_dirs: dict[str, dict[str, int]],
    master_name: str,
    pin_name: str,
) -> int:
    pdict = master_pin_dirs.get(master_name)
    if pdict is not None:
        code = pdict.get(pin_name)
        if code is not None:
            return code
        code = pdict.get(pin_name.upper())
        if code is not None:
            return code
    up = pin_name.upper()
    if up in _FALLBACK_OUT_PINS or any(up.startswith(pfx) for pfx in _FALLBACK_OUT_PREFIXES):
        return CONN_DIR_OUTPUT
    return CONN_DIR_INPUT


def _build_master_tables(
    lef_macros: dict[str, dict[str, Any]],
) -> tuple[dict[str, dict[str, int]], dict[str, int], dict[str, tuple[float, float]]]:
    """Build fast lookup tables from parsed LEF macros.

    Returns `(master_pin_dirs, master_node_kind, master_size_um)`.
    """
    pin_dirs: dict[str, dict[str, int]] = {}
    node_kinds: dict[str, int] = {}
    sizes: dict[str, tuple[float, float]] = {}

    for mname, info in lef_macros.items():
        w = float(info.get("width") or 0.0)
        h = float(info.get("height") or 0.0)
        sizes[mname] = (w, h)

        # Functional kind for std-cells (lef_parser stores str 'std'|'ff'|'lat' or int code)
        ck = info.get("cell_kind")
        if ck == CELL_KIND_FF or ck == "ff":
            node_kinds[mname] = CONN_NODE_FF
        elif ck == CELL_KIND_LAT or ck == "lat":
            node_kinds[mname] = CONN_NODE_LAT
        elif ck is not None and ck in ("std", 0):
            node_kinds[mname] = CONN_NODE_STD
        elif info.get("is_sequential"):
            node_kinds[mname] = CONN_NODE_FF
        else:
            node_kinds[mname] = CELL_KIND_TO_CODE.get(infer_cell_kind_from_master(mname, info), CONN_NODE_STD)

        pdict: dict[str, int] = {}
        # pin_shapes has exact 2-bit direction codes including INOUT/FEEDTHRU if extracted
        for ps in info.get("pin_shapes") or ():
            if len(ps) >= 2:
                pnm = str(ps[0])
                pdict[pnm] = int(ps[1]) & 0x3
        for pnm in info.get("input_pins") or ():
            pdict.setdefault(str(pnm), CONN_DIR_INPUT)
        for pnm in info.get("output_pins") or ():
            s = str(pnm)
            if pdict.get(s) == CONN_DIR_INPUT:
                pdict[s] = CONN_DIR_INOUT
            else:
                pdict[s] = CONN_DIR_OUTPUT
        if pdict:
            pin_dirs[mname] = pdict

    return pin_dirs, node_kinds, sizes


def _port_dir_to_internal_dir(port_dir: str) -> int:
    """Convert block-level IO port DIRECTION into internal-netlist signal role.

    - Block INPUT port drives internal nets -> CONN_DIR_OUTPUT
    - Block OUTPUT port receives internal nets -> CONN_DIR_INPUT
    """
    u = port_dir.upper()
    if u == "INPUT":
        return CONN_DIR_OUTPUT
    if u == "OUTPUT":
        return CONN_DIR_INPUT
    if u == "FEEDTHRU":
        return CONN_DIR_FEEDTHRU
    return CONN_DIR_INOUT


def _quantize_delta(delta_um: float, span_um: float) -> int:
    if span_um <= 1e-6 or abs(delta_um) < 1e-6:
        return 0
    return int(round((delta_um / span_um) * 65535.0))


def _iter_def_section_statements(def_path: Path, target_sections: frozenset[bytes]) -> Any:
    """Stream `(section_name_bytes, statement_bytes)` pairs for requested DEF sections."""
    current_sec: bytes | None = None
    end_marker: bytes | None = None
    buf = bytearray()
    dbu_found = False

    for chunk in _iter_raw_chunks(def_path, CHUNK_BYTES):
        buf.extend(chunk)
        # Parse UNITS from the very beginning before entering big sections
        if not dbu_found and current_sec is None:
            um = _UNITS_RE.search(buf)
            if um:
                dbu_found = True
                yield (b"__UNITS__", um.group(1))

        while True:
            if current_sec is None:
                m = _TOP_SEC_START_RE.search(buf)
                if not m:
                    # Keep small tail in case keyword split across chunk boundary
                    if len(buf) > 128:
                        del buf[:-128]
                    break
                sec_kw = m.group(1).upper()
                # Wait for newline after section header line
                nl = buf.find(b"\n", m.end())
                if nl < 0:
                    del buf[: m.start()]
                    break
                del buf[: nl + 1]
                if sec_kw in target_sections:
                    current_sec = sec_kw
                    end_marker = b"END " + sec_kw
                else:
                    # Fast-skip unwanted sections like SPECIALNETS
                    current_sec = b"__SKIP__"
                    end_marker = b"END " + sec_kw
                continue

            # Inside a section
            if current_sec == b"__SKIP__":
                assert end_marker is not None
                ep = buf.find(end_marker)
                if ep < 0:
                    # Try case-insensitive fallback only if upper didn't match
                    low_ep = buf.lower().find(end_marker.lower())
                    if low_ep < 0:
                        if len(buf) > 64:
                            del buf[:-64]
                        break
                    ep = low_ep
                nl = buf.find(b"\n", ep)
                if nl < 0:
                    del buf[:ep]
                    break
                del buf[: nl + 1]
                current_sec = None
                end_marker = None
                continue

            # Inside a target section: yield semicolon-terminated statements until `END <SEC>`
            semi = buf.find(b";")
            assert end_marker is not None
            ep = buf.find(end_marker)
            if ep >= 0 and (semi < 0 or ep < semi):
                # Reached end of section
                nl = buf.find(b"\n", ep)
                if nl < 0:
                    # Might be EOF without trailing newline; handle after loop
                    break
                del buf[: nl + 1]
                current_sec = None
                end_marker = None
                continue

            if semi < 0:
                # Check lowercase END marker
                low_ep = buf.lower().find(end_marker.lower())
                if low_ep >= 0:
                    nl = buf.find(b"\n", low_ep)
                    if nl >= 0:
                        del buf[: nl + 1]
                        current_sec = None
                        end_marker = None
                        continue
                break

            stmt = bytes(buf[:semi])
            del buf[: semi + 1]
            yield (current_sec, stmt)

    # Flush trailing statement if file ended without newline after END
    if current_sec and current_sec != b"__SKIP__" and buf:
        semi = buf.find(b";")
        if semi >= 0:
            yield (current_sec, bytes(buf[:semi]))


def extract_def_connectivity_pack(
    def_path: Path,
    *,
    lef_macros: dict[str, dict[str, Any]],
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None = None,
    codec: Literal["raw", "zlib", "lzma"] = "zlib",
    include_clock_nets: bool = False,
    high_fanout_threshold: int = DEFAULT_HIGH_FANOUT_THRESHOLD,
    max_net_pins: int = 4096,
    timing_out: dict[str, float] | None = None,
) -> BuiltConnectivityPack | None:
    """Extract canonical CDC-chunked `DAFPCON1` connectivity pack from DEF + LEF."""
    t0 = time.perf_counter()
    x0, y0, x1, y1 = scene.die_bbox
    span_x = max(x1 - x0, 1e-6)
    span_y = max(y1 - y0, 1e-6)
    dbu = int(scene.stats.get("dbu_per_micron") or 1000)

    master_pin_dirs, master_node_kinds, master_sizes = _build_master_tables(lef_macros)

    node_map: dict[str, ConnectivityNodeSpec] = {}
    inst_master: dict[str, str] = {}
    port_internal_dir: dict[str, int] = {}

    # Pre-seed Hard Macros from scene.macros (authoritative bbox + orient)
    macro_geom: dict[str, tuple[str, float, float, float, float, str, float, float]] = {}
    for m in scene.macros:
        ow, oh = oriented_size(m.width, m.height, m.orient)
        cx = m.llx + ow * 0.5
        cy = m.lly + oh * 0.5
        node_map[m.inst_name] = ConnectivityNodeSpec(
            name=m.inst_name,
            kind=CONN_NODE_MACRO,
            x_q=quantize_coord_u16(cx, x0, x1),
            y_q=quantize_coord_u16(cy, y0, y1),
        )
        inst_master[m.inst_name] = m.master
        macro_geom[m.inst_name] = (m.master, m.llx, m.lly, m.width, m.height, m.orient, cx, cy)

    # Pre-seed Block IO Ports from scene.pins
    for p in scene.pins:
        node_map[p.name] = ConnectivityNodeSpec(
            name=p.name,
            kind=CONN_NODE_PORT,
            x_q=quantize_coord_u16(p.x, x0, x1),
            y_q=quantize_coord_u16(p.y, y0, y1),
        )
        port_internal_dir[p.name] = _port_dir_to_internal_dir(p.direction)

    # Stream DEF PINS, COMPONENTS, and NETS
    # Note: in standard DEF, PINS & COMPONENTS precede NETS. If NETS ever precedes COMPONENTS,
    # we fall back to buffering raw net statements and resolving them after the pass.
    raw_net_records: list[tuple[str, int, list[tuple[str, str]]]] = []
    saw_components = False
    nets_before_components = False

    nets: list[ConnectivityNetRecord] = []

    def _resolve_macro_pin_offset(inst_name: str, pin_name: str) -> tuple[int, int]:
        mg = macro_geom.get(inst_name)
        if mg is None:
            return 0, 0
        m_master, llx, lly, w, h, orient, cx, cy = mg
        linfo = lef_macros.get(m_master)
        if not linfo:
            return 0, 0
        pcenters = linfo.get("pin_centers")
        if not pcenters:
            return 0, 0
        uv = pcenters.get(pin_name)
        if uv is None:
            return 0, 0
        wx, wy = transform_local_point(float(uv[0]), float(uv[1]), w, h, orient, llx, lly)
        return _quantize_delta(wx - cx, span_x), _quantize_delta(wy - cy, span_y)

    def _build_net_record(net_name: str, nflag: int, pairs: list[tuple[str, str]]) -> ConnectivityNetRecord | None:
        if len(pairs) < 2 or len(pairs) > max_net_pins:
            return None
        conns: list[ConnectivityPinConn] = []
        load_count = 0
        for inst_tok, pin_tok in pairs:
            if inst_tok == "PIN":
                pnode = node_map.get(pin_tok)
                if pnode is None:
                    # Port referenced in NETS but missing coordinates -> anchor at die center
                    node_map[pin_tok] = ConnectivityNodeSpec(
                        name=pin_tok,
                        kind=CONN_NODE_PORT,
                        x_q=32768,
                        y_q=32768,
                    )
                    port_internal_dir.setdefault(pin_tok, CONN_DIR_INOUT)
                dcode = port_internal_dir.get(pin_tok, CONN_DIR_INOUT)
                if dcode in (CONN_DIR_INPUT, CONN_DIR_INOUT, CONN_DIR_FEEDTHRU):
                    load_count += 1
                conns.append(ConnectivityPinConn(node_name=pin_tok, dir_code=dcode, pin_name=""))
            else:
                if inst_tok not in node_map:
                    continue
                mname = inst_master.get(inst_tok, "")
                dcode = _infer_pin_dir(master_pin_dirs, mname, pin_tok)
                if dcode in (CONN_DIR_INPUT, CONN_DIR_INOUT, CONN_DIR_FEEDTHRU):
                    load_count += 1
                dx_q, dy_q = _resolve_macro_pin_offset(inst_tok, pin_tok) if inst_tok in macro_geom else (0, 0)
                conns.append(
                    ConnectivityPinConn(
                        node_name=inst_tok,
                        dir_code=dcode,
                        pin_name=pin_tok,
                        pin_dx_q=dx_q,
                        pin_dy_q=dy_q,
                    )
                )
        if len(conns) < 2:
            return None
        if load_count > high_fanout_threshold:
            nflag |= CONN_NET_FLAG_HIGH_FANOUT
        return ConnectivityNetRecord(net_name=net_name, flags=nflag, conns=conns)

    t_scan0 = time.perf_counter()
    for sec, stmt in _iter_def_section_statements(def_path, frozenset({b"PINS", b"COMPONENTS", b"NETS"})):
        if sec == b"__UNITS__":
            try:
                parsed_dbu = int(stmt)
                if parsed_dbu > 0:
                    dbu = parsed_dbu
            except ValueError:
                pass
            continue

        if sec == b"PINS":
            pm = _PIN_ENTRY_RE.search(stmt)
            if not pm:
                continue
            pname = _unescape_def_bytes(pm.group(1))
            dm = _PIN_DIR_RE.search(stmt)
            pdir = dm.group(1).decode("ascii", "replace").upper() if dm else "INOUT"
            port_internal_dir[pname] = _port_dir_to_internal_dir(pdir)
            if pname not in node_map:
                pl = _PIN_PLACED_RE.search(stmt)
                if pl:
                    px = int(pl.group(1)) / dbu
                    py = int(pl.group(2)) / dbu
                    node_map[pname] = ConnectivityNodeSpec(
                        name=pname,
                        kind=CONN_NODE_PORT,
                        x_q=quantize_coord_u16(px, x0, x1),
                        y_q=quantize_coord_u16(py, y0, y1),
                    )
            continue

        if sec == b"COMPONENTS":
            saw_components = True
            cm = _COMP_ENTRY_RE.search(stmt)
            if not cm:
                continue
            inst_name = _unescape_def_bytes(cm.group(1))
            if inst_name in macro_geom:
                continue
            master_name = _unescape_def_bytes(cm.group(2))
            lx = int(cm.group(3)) / dbu
            ly = int(cm.group(4)) / dbu
            ori = cm.group(5).decode("ascii", "replace").upper()
            mw, mh = master_sizes.get(master_name, (0.0, 0.0))
            ow, oh = oriented_size(mw, mh, ori)
            cx = lx + ow * 0.5
            cy = ly + oh * 0.5
            nkind = master_node_kinds.get(master_name)
            if nkind is None:
                nkind = CELL_KIND_TO_CODE.get(infer_cell_kind_from_master(master_name), CONN_NODE_STD)
                master_node_kinds[master_name] = nkind
            node_map[inst_name] = ConnectivityNodeSpec(
                name=inst_name,
                kind=nkind,
                x_q=quantize_coord_u16(cx, x0, x1),
                y_q=quantize_coord_u16(cy, y0, y1),
            )
            inst_master[inst_name] = master_name
            continue

        if sec == b"NETS":
            # Parse `- <net_name> ( <inst> <pin> ) ... + USE ...`
            dash = stmt.find(b"-")
            if dash < 0:
                continue
            # Check USE tag quickly
            use_m = _NET_USE_RE.search(stmt, dash + 1)
            nflag = 0
            if use_m:
                use_val = use_m.group(1).upper()
                if use_val in _SKIP_NET_USES:
                    continue
                if use_val in _SKIP_CLOCK_USES:
                    if not include_clock_nets:
                        continue
                    nflag |= CONN_NET_FLAG_CLOCK

            # Slice header before routing / properties so regex never scans wire geometry
            prop_m = _NET_PROP_CUT_RE.search(stmt, dash + 1)
            head = stmt[dash + 1 : prop_m.start()] if prop_m else stmt[dash + 1 :]
            head = head.lstrip()
            if not head:
                continue
            # First whitespace token is net_name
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
            pairs: list[tuple[str, str]] = []
            for cm_pin in _NET_CONN_RE.finditer(conn_region):
                itok = _unescape_def_bytes(cm_pin.group(1))
                ptok = _unescape_def_bytes(cm_pin.group(2))
                pairs.append((itok, ptok))
            if len(pairs) < 2 or len(pairs) > max_net_pins:
                continue

            if not saw_components and len(node_map) <= len(macro_geom) + len(port_internal_dir):
                nets_before_components = True
                raw_net_records.append((net_name, nflag, pairs))
            else:
                rec = _build_net_record(net_name, nflag, pairs)
                if rec is not None:
                    nets.append(rec)

    if nets_before_components and raw_net_records:
        for net_name, nflag, pairs in raw_net_records:
            rec = _build_net_record(net_name, nflag, pairs)
            if rec is not None:
                nets.append(rec)

    t_scan_sec = time.perf_counter() - t_scan0
    if not nets:
        if timing_out is not None:
            timing_out["scan_sec"] = round(t_scan_sec, 4)
            timing_out["encode_sec"] = 0.0
            timing_out["total_sec"] = round(time.perf_counter() - t0, 4)
        return None

    t_enc0 = time.perf_counter()
    # Deterministic pack_id derived from (fp_ver, stage, net_count, first/last net)
    seed = f"{fp_ver}|{design_stage or ''}|{len(nets)}|{nets[0].net_name}|{nets[-1].net_name}".encode("utf-8")
    pack_id = f"conn_{sha256(seed).hexdigest()[:16]}"

    built = build_connectivity_pack(
        pack_id=pack_id,
        fp_ver=fp_ver,
        design_stage=design_stage,
        die_bbox_um=scene.die_bbox,
        dbu_per_micron=dbu,
        nets=nets,
        node_map=node_map,
        codec=codec,
        include_clock_nets=include_clock_nets,
        high_fanout_threshold=high_fanout_threshold,
    )
    t_enc_sec = time.perf_counter() - t_enc0
    if timing_out is not None:
        timing_out["scan_sec"] = round(t_scan_sec, 4)
        timing_out["encode_sec"] = round(t_enc_sec, 4)
        timing_out["total_sec"] = round(time.perf_counter() - t0, 4)
    return built
