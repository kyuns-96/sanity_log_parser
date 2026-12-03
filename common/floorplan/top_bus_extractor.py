"""TOP-level inter-subblock & IO port/bus connectivity extractor from DEF `NETS` + LEF `PIN` geometry.

Runs strictly locally on VWP (or in-memory during CLI extraction) when `scope_kind == "top"`.
Produces compact, anonymized `TopBusLink` summaries (bus name, protocol, endpoints, bit width,
local pin centroids/spans, representative port names) — never raw DEF/LEF text.
"""
from __future__ import annotations

from collections import defaultdict, deque
from pathlib import Path
import re
from typing import Any, Iterable, Literal

from .models import MacroBox, PinMarker, TopBusLink, TopBusProtocol

TOP_IO_INST = "__TOP_IO__"

_END_NETS_RE = re.compile(rb"^[ \t]*END[ \t]+NETS\b", re.IGNORECASE | re.MULTILINE)
_NETS_HDR_RE = re.compile(rb"^[ \t]*NETS\b", re.IGNORECASE | re.MULTILINE)
_NET_SKIP_USE_RE = re.compile(rb"\+\s*USE\s+(?:POWER|GROUND|ANALOG)\b", re.IGNORECASE)
_NET_PROP_RE = re.compile(
    rb"\+\s*(?:ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|VPIN|SUBNET|XTALK|NONDEFAULTRULE|"
    rb"SOURCE|FIXEDBUMP|FREQUENCY|ORIGINAL|USE|PATTERN|ESTCAP|WEIGHT|PROPERTY)\b",
    re.IGNORECASE,
)

# Bit-index suffix remover: foo[31], foo[31:0], foo<31>, foo_31 (when preceded by letter/underscore)
_BIT_SUFFIX_RE = re.compile(r"(?:\[\d+(?::\d+)?\]|<\d+(?::\d+)?>|_\d+_?)$")
_DIR_PREFIX_RE = re.compile(r"^(?:i|o|io|in|out|m|s|mst|slv|tx|rx|from|to)_+", re.IGNORECASE)

# Standard on-chip bus channel suffixes (order matters: longer tokens first)
_AHB_CHAN_RE = re.compile(
    r"(?:^|_)(?:hreadyout|hmastlock|hready_in|hready_out|haddr|hwdata|hrdata|htrans|hwrite|hsize|hburst|hprot|hready|hresp|hsel|hlock|hbusreq|hgrant|hmaster|hsplit)(?:_i|_o|_n|_b)?$",
    re.IGNORECASE,
)
_AXI_CHAN_RE = re.compile(
    r"(?:^|_)(?:awregion|arregion|awvalid|awready|awaddr|awburst|awcache|awlock|awprot|awsize|awuser|awqos|awlen|awid|"
    r"arvalid|arready|araddr|arburst|arcache|arlock|arprot|arsize|aruser|arqos|arlen|arid|"
    r"wvalid|wready|wdata|wstrb|wlast|wuser|wid|"
    r"bvalid|bready|bresp|buser|bid|"
    r"rvalid|rready|rdata|rresp|rlast|ruser|rid)(?:_i|_o|_n|_b)?$",
    re.IGNORECASE,
)
_APB_CHAN_RE = re.compile(
    r"(?:^|_)(?:penable|pslverr|paddr|pwrite|pwdata|prdata|pready|pprot|pstrb|psel\d*|pselx)(?:_i|_o|_n|_b)?$",
    re.IGNORECASE,
)

_AHB_MASTER_DRIVE_RE = re.compile(r"(?:^|_)(?:haddr|hwdata|htrans|hwrite|hsize|hburst|hprot|hsel|hmastlock)(?:_|$)", re.IGNORECASE)
_AXI_MASTER_DRIVE_RE = re.compile(r"(?:^|_)(?:awaddr|awvalid|araddr|arvalid|wdata|wvalid)(?:_|$)", re.IGNORECASE)
_APB_MASTER_DRIVE_RE = re.compile(r"(?:^|_)(?:paddr|psel\d*|penable|pwrite|pwdata)(?:_|$)", re.IGNORECASE)

_CLK_RE = re.compile(r"(?:^|_)(?:hclk|aclk|pclk|clk|clock|pll)(?:_|\d|$)", re.IGNORECASE)
_IRQ_RE = re.compile(r"(?:^|_)(?:irq|intr|intreq|interrupt|fiq|nmi)(?:_|\d|$)", re.IGNORECASE)
_DATA_RE = re.compile(r"(?:^|_)(?:data|dq|dqs|tx|rx|pix|stream|fifo|dma|ddr|pcie|serdes|noc|chi|ace|mem|sram|pkt)(?:_|\d|$)", re.IGNORECASE)
_CTRL_RE = re.compile(r"(?:^|_)(?:ctrl|cfg|csr|rst|reset|req|ack|valid|ready|status|dbg|jtag|dft|bist|scan|en|pwr|pmu|iso|ret)(?:_|\d|$)", re.IGNORECASE)

MAX_TOP_BUS_LINKS = 500
MAX_REPEATER_CELLS = 400_000
MAX_REPEATER_HOPS = 10


def _strip_bit_index(name: str) -> str:
    clean = name.replace("\\", "").strip()
    if "/" in clean:
        clean = clean.rsplit("/", 1)[-1]
    prev = clean
    for _ in range(2):
        nxt = _BIT_SUFFIX_RE.sub("", prev)
        if not nxt or nxt == prev:
            break
        prev = nxt
    return prev


def classify_bus_protocol(bus_stem: str, sample_pins: Iterable[str] = ()) -> TopBusProtocol:
    """Infer SoC bus protocol (`AHB`, `AXI`, `APB`, `CLK`, `IRQ`, `DATA`, `CTRL`, `OTHER`)."""
    candidates = [bus_stem, *sample_pins]
    for raw in candidates:
        s = _strip_bit_index(raw)
        low = s.lower()
        if "ahb" in low or _AHB_CHAN_RE.search(s):
            return "AHB"
        if "axi" in low or _AXI_CHAN_RE.search(s):
            return "AXI"
        if "apb" in low or _APB_CHAN_RE.search(s):
            return "APB"
    for raw in candidates:
        s = _strip_bit_index(raw)
        if _CLK_RE.search(s):
            return "CLK"
    for raw in candidates:
        s = _strip_bit_index(raw)
        if _IRQ_RE.search(s):
            return "IRQ"
    for raw in candidates:
        s = _strip_bit_index(raw)
        if _DATA_RE.search(s):
            return "DATA"
    for raw in candidates:
        s = _strip_bit_index(raw)
        if _CTRL_RE.search(s):
            return "CTRL"
    return "OTHER"


def normalize_bus_group(net_name: str, pin_a: str = "", pin_b: str = "") -> tuple[str, TopBusProtocol]:
    """Derive canonical bus group name & protocol from net/pin names so multi-signal buses merge cleanly."""
    for candidate in (net_name, pin_a, pin_b):
        if not candidate:
            continue
        stem = _strip_bit_index(candidate)
        if _AHB_CHAN_RE.search(stem):
            prefix = _AHB_CHAN_RE.sub("", stem).strip("_")
            return (prefix or "ahb_bus"), "AHB"
        if _AXI_CHAN_RE.search(stem):
            prefix = _AXI_CHAN_RE.sub("", stem).strip("_")
            return (prefix or "axi_bus"), "AXI"
        if _APB_CHAN_RE.search(stem):
            prefix = _APB_CHAN_RE.sub("", stem).strip("_")
            return (prefix or "apb_bus"), "APB"

    stem = _strip_bit_index(net_name or pin_a or pin_b or "bus")
    proto = classify_bus_protocol(stem, (pin_a, pin_b))
    # Strip trailing _i/_o/_n so paired signals share a group
    stem_clean = re.sub(r"(?:_in|_out|_i|_o)$", "", stem, flags=re.IGNORECASE).strip("_") or stem
    return stem_clean, proto


def _infer_local_side(u: float, v: float, width: float, height: float) -> Literal["L", "R", "B", "T"]:
    dl = abs(u)
    dr = abs(width - u)
    db = abs(v)
    dt = abs(height - v)
    m = min(dl, dr, db, dt)
    if m == dl:
        return "L"
    if m == dr:
        return "R"
    if m == db:
        return "B"
    return "T"


def _is_master_cmd_signal(name: str) -> bool:
    stem = _strip_bit_index(name)
    return bool(
        _AHB_MASTER_DRIVE_RE.search(stem)
        or _AXI_MASTER_DRIVE_RE.search(stem)
        or _APB_MASTER_DRIVE_RE.search(stem)
    )


def _iter_def_nets_statements(
    def_path: Path,
    net_ranges: list[tuple[int, int]] | None,
    iter_chunks_fn: Any,
) -> Iterable[bytes]:
    """Yield raw DEF `NETS` statements (bytes ending right before `;`, routing section stripped)."""
    if net_ranges:
        with def_path.open("rb") as fh:
            for start_off, end_off in net_ranges:
                fh.seek(start_off)
                remaining = max(0, end_off - start_off)
                buf = b""
                first_chunk = True
                while remaining > 0:
                    rd = min(8 * 1024 * 1024, remaining)
                    chunk = fh.read(rd)
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    buf += chunk
                    if first_chunk:
                        # Skip optional `NETS <count> ;` header if net_ranges started at keyword end
                        semi0 = buf.find(b";")
                        dash0 = buf.find(b"- ")
                        if semi0 >= 0 and (dash0 < 0 or semi0 < dash0):
                            buf = buf[semi0 + 1 :]
                        first_chunk = False
                    last_semi = buf.rfind(b";")
                    if last_semi >= 0:
                        for stmt in buf[:last_semi].split(b";"):
                            yield stmt
                        buf = buf[last_semi + 1 :]
                if buf.strip():
                    yield buf
        return

    # Streaming fallback for `.def.gz` or when `net_ranges` was not pre-indexed
    in_nets = False
    rem = b""
    for chunk in iter_chunks_fn(def_path):
        work = rem + chunk
        pos = 0
        wlen = len(work)
        while pos < wlen:
            if not in_nets:
                m = _NETS_HDR_RE.search(work, pos)
                if not m:
                    keep = min(64, wlen - pos)
                    rem = work[wlen - keep :]
                    pos = wlen
                    break
                semi = work.find(b";", m.end())
                if semi < 0:
                    rem = work[m.start() :]
                    pos = wlen
                    break
                in_nets = True
                pos = semi + 1
                continue
            end_m = _END_NETS_RE.search(work, pos)
            if end_m is None:
                last_semi = work.rfind(b";", pos)
                if last_semi >= pos:
                    for stmt in work[pos:last_semi].split(b";"):
                        yield stmt
                    rem = work[last_semi + 1 :]
                else:
                    rem = work[pos:]
                pos = wlen
                break
            body = work[pos : end_m.start()]
            for stmt in body.split(b";"):
                yield stmt
            in_nets = False
            pos = end_m.end()
            rem = b""
        else:
            rem = b""


def _parse_net_pins_fast(stmt: bytes) -> tuple[bytes, list[tuple[bytes, bytes]]] | None:
    """Extract `(net_name, [(inst, pin), ...])` from a single DEF NET statement (ignoring + ROUTED)."""
    s = stmt.lstrip()
    if not s or not s.startswith(b"-"):
        return None
    if len(s) < 2 or s[1] not in (32, 9, 10, 13):
        return None
    # Skip POWER / GROUND / ANALOG nets immediately
    if b"USE" in s or b"use" in s:
        if _NET_SKIP_USE_RE.search(s):
            return None
    # Strip + ROUTED / + FIXED / + USE / + PROPERTY tail
    pm = _NET_PROP_RE.search(s)
    head = s[: pm.start()] if pm else s
    # Find net name after '-'
    i = 1
    hlen = len(head)
    while i < hlen and head[i] in (32, 9, 10, 13):
        i += 1
    ns = i
    while i < hlen and head[i] not in (32, 9, 10, 13, 40):
        i += 1
    if i <= ns:
        return None
    net_name = head[ns:i]

    conns: list[tuple[bytes, bytes]] = []
    pos = i
    while pos < hlen:
        lp = head.find(b"(", pos)
        if lp < 0:
            break
        rp = head.find(b")", lp + 1)
        if rp < 0:
            break
        toks = head[lp + 1 : rp].split()
        if len(toks) >= 2:
            conns.append((toks[0], toks[1]))
        pos = rp + 1
    if len(conns) < 2:
        return None
    return net_name, conns


def extract_top_bus_links_from_def(
    def_path: Path,
    *,
    macros: list[MacroBox],
    pins: list[PinMarker],
    lef_macros: dict[str, dict[str, Any]],
    net_ranges: list[tuple[int, int]] | None,
    iter_chunks_fn: Any,
) -> tuple[list[TopBusLink], int]:
    """Extract inter-subblock & Top-IO port/bus bundles from TOP DEF `NETS` + LEF `PIN` centers.

    Returns `(links, total_inter_block_nets)`.
    """
    if not macros:
        return [], 0

    macro_by_b: dict[bytes, MacroBox] = {}
    macro_out_pins: dict[str, set[str]] = {}
    macro_pin_centers: dict[str, dict[str, tuple[float, float, str]]] = {}
    for m in macros:
        key_b = m.inst_name.encode("utf-8", "replace")
        macro_by_b[key_b] = m
        # Also support escaped slash forms common in DEF
        esc_b = key_b.replace(b"/", b"\\/")
        if esc_b != key_b:
            macro_by_b[esc_b] = m
        linfo = lef_macros.get(m.master) or {}
        macro_out_pins[m.inst_name] = set(linfo.get("output_pins") or ())
        pcenters = linfo.get("pin_centers")
        if isinstance(pcenters, dict):
            macro_pin_centers[m.inst_name] = pcenters

    top_pin_map: dict[str, PinMarker] = {p.name: p for p in pins}

    def _clean_tok(raw: bytes) -> str:
        if b"\\" in raw:
            raw = raw.replace(b"\\", b"")
        return raw.decode("utf-8", "replace")

    def _endpoint_dir(inst_name: str, pin_name: str) -> str:
        if inst_name == TOP_IO_INST:
            pm = top_pin_map.get(pin_name)
            if pm:
                # Top-level INPUT pin DRIVES into the chip; Top-level OUTPUT pin RECEIVES from the chip
                if pm.direction == "INPUT":
                    return "OUT"
                if pm.direction == "OUTPUT":
                    return "IN"
            return "IO"
        pcenter = (macro_pin_centers.get(inst_name) or {}).get(pin_name)
        if pcenter:
            d = pcenter[2]
            if d == "OUTPUT":
                return "OUT"
            if d == "INPUT":
                return "IN"
        if pin_name in (macro_out_pins.get(inst_name) or ()):
            return "OUT"
        return "IN"

    # Collect direct connections & simple 2-pin repeater nets to collapse top-level buffer chains
    # raw_edges: list of (net_str, inst_a, pin_a, inst_b, pin_b, dir_a, dir_b)
    raw_edges: list[tuple[str, str, str, str, str, str, str]] = []
    # For repeater collapse: std_cell -> list of (neighbor_cell_or_endpoint, net_str, is_endpoint, ep_inst, ep_pin)
    cell_adj: dict[bytes, list[tuple[bytes, str, bool, str, str]]] = defaultdict(list)
    endpoint_to_cells: list[tuple[str, str, str, bytes]] = []  # (ep_inst, ep_pin, net_str, cell_b)
    repeater_edge_count = 0

    for stmt in _iter_def_nets_statements(def_path, net_ranges, iter_chunks_fn):
        parsed = _parse_net_pins_fast(stmt)
        if parsed is None:
            continue
        net_b, conns = parsed
        eps: list[tuple[str, str]] = []
        cells: list[bytes] = []
        for inst_b, pin_b in conns:
            if inst_b == b"PIN":
                eps.append((TOP_IO_INST, _clean_tok(pin_b)))
                continue
            m = macro_by_b.get(inst_b)
            if m is None and b"\\" in inst_b:
                m = macro_by_b.get(inst_b.replace(b"\\", b""))
            if m is not None:
                eps.append((m.inst_name, _clean_tok(pin_b)))
            else:
                cells.append(inst_b)

        if len(eps) >= 2:
            # Skip chip-wide broadcast/reset nets touching > 24 distinct macro endpoints unless driven cleanly
            uniq_insts = {e[0] for e in eps}
            if len(uniq_insts) < 2 or len(uniq_insts) > 24:
                continue
            net_str = _clean_tok(net_b)
            # Identify driver endpoint(s) vs receiver endpoint(s)
            drivers: list[tuple[str, str, str]] = []
            receivers: list[tuple[str, str, str]] = []
            for e_inst, e_pin in eps:
                d = _endpoint_dir(e_inst, e_pin)
                if d == "OUT":
                    drivers.append((e_inst, e_pin, d))
                else:
                    receivers.append((e_inst, e_pin, d))
            if drivers and receivers:
                for d_inst, d_pin, d_dir in drivers[:4]:
                    for r_inst, r_pin, r_dir in receivers:
                        if d_inst != r_inst:
                            raw_edges.append((net_str, d_inst, d_pin, r_inst, r_pin, d_dir, r_dir))
            else:
                # Fallback when directions are unknown / INOUT: pair first with distinct others
                a_inst, a_pin = eps[0]
                a_dir = _endpoint_dir(a_inst, a_pin)
                for b_inst, b_pin in eps[1:]:
                    if a_inst != b_inst:
                        raw_edges.append((net_str, a_inst, a_pin, b_inst, b_pin, a_dir, _endpoint_dir(b_inst, b_pin)))
        elif len(eps) == 1 and len(cells) == 1 and repeater_edge_count < MAX_REPEATER_CELLS:
            # Macro/IO pin -> single top-level repeater buffer
            net_str = _clean_tok(net_b)
            ep_inst, ep_pin = eps[0]
            c_b = cells[0]
            endpoint_to_cells.append((ep_inst, ep_pin, net_str, c_b))
            cell_adj[c_b].append((b"", net_str, True, ep_inst, ep_pin))
            repeater_edge_count += 1
        elif len(eps) == 0 and len(cells) == 2 and repeater_edge_count < MAX_REPEATER_CELLS:
            # 2-pin repeater-to-repeater chain hop
            c0, c1 = cells[0], cells[1]
            if c0 != c1:
                net_str = _clean_tok(net_b)
                cell_adj[c0].append((c1, net_str, False, "", ""))
                cell_adj[c1].append((c0, net_str, False, "", ""))
                repeater_edge_count += 1

    # Collapse simple top-level repeater chains (only cells with degree <= 4 so combinational glue doesn't explode)
    if endpoint_to_cells:
        seen_repeater_pairs: set[tuple[str, str, str, str]] = set()
        for src_inst, src_pin, start_net, start_cell in endpoint_to_cells:
            src_dir = _endpoint_dir(src_inst, src_pin)
            if src_dir == "IN":
                continue
            if len(cell_adj.get(start_cell, ())) > 4:
                continue
            q: deque[tuple[bytes, int]] = deque([(start_cell, 1)])
            visited: set[bytes] = {start_cell}
            while q:
                cur_c, depth = q.popleft()
                adjs = cell_adj.get(cur_c)
                if not adjs or len(adjs) > 4:
                    continue
                for nxt_c, _nstr, is_ep, dst_inst, dst_pin in adjs:
                    if is_ep:
                        if dst_inst == src_inst:
                            continue
                        pair_key = (src_inst, src_pin, dst_inst, dst_pin)
                        if pair_key in seen_repeater_pairs:
                            continue
                        seen_repeater_pairs.add(pair_key)
                        dst_dir = _endpoint_dir(dst_inst, dst_pin)
                        raw_edges.append((start_net, src_inst, src_pin, dst_inst, dst_pin, src_dir, dst_dir))
                    elif depth < MAX_REPEATER_HOPS and nxt_c not in visited:
                        visited.add(nxt_c)
                        q.append((nxt_c, depth + 1))

    if not raw_edges:
        return [], 0

    # Group raw edges by unordered block pair + canonical bus name so bidirectional AHB/AXI channels merge into 1 bus
    class _BusAccum:
        __slots__ = (
            "bus_name",
            "protocol",
            "inst_a",
            "inst_b",
            "a_to_b_master_score",
            "b_to_a_master_score",
            "a_to_b_count",
            "b_to_a_count",
            "nets",
            "pins_a",
            "pins_b",
        )

        def __init__(self, bus_name: str, protocol: TopBusProtocol, inst_a: str, inst_b: str) -> None:
            self.bus_name = bus_name
            self.protocol = protocol
            self.inst_a = inst_a
            self.inst_b = inst_b
            self.a_to_b_master_score = 0
            self.b_to_a_master_score = 0
            self.a_to_b_count = 0
            self.b_to_a_count = 0
            self.nets: set[str] = set()
            self.pins_a: list[str] = []
            self.pins_b: list[str] = []

    groups: dict[tuple[str, str, str], _BusAccum] = {}
    seen_pins_a: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    seen_pins_b: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    all_inter_nets: set[str] = set()

    for net_str, s_inst, s_pin, d_inst, d_pin, _s_dir, _d_dir in raw_edges:
        all_inter_nets.add(net_str)
        bus_name, proto = normalize_bus_group(net_str, s_pin, d_pin)
        if s_inst <= d_inst:
            ia, ib = s_inst, d_inst
            pa, pb = s_pin, d_pin
            forward = True
        else:
            ia, ib = d_inst, s_inst
            pa, pb = d_pin, s_pin
            forward = False
        gkey = (ia, ib, bus_name.lower())
        acc = groups.get(gkey)
        if acc is None:
            acc = _BusAccum(bus_name, proto, ia, ib)
            groups[gkey] = acc
        elif acc.protocol == "OTHER" and proto != "OTHER":
            acc.protocol = proto
        acc.nets.add(net_str)
        is_mcmd = _is_master_cmd_signal(net_str) or _is_master_cmd_signal(s_pin)
        if forward:
            acc.a_to_b_count += 1
            if is_mcmd:
                acc.a_to_b_master_score += 10
        else:
            acc.b_to_a_count += 1
            if is_mcmd:
                acc.b_to_a_master_score += 10
        if pa not in seen_pins_a[gkey]:
            seen_pins_a[gkey].add(pa)
            acc.pins_a.append(pa)
        if pb not in seen_pins_b[gkey]:
            seen_pins_b[gkey].add(pb)
            acc.pins_b.append(pb)

    macro_by_name = {m.inst_name: m for m in macros}

    def _compute_anchor(
        inst_name: str,
        pin_names: list[str],
    ) -> tuple[tuple[float, float] | None, tuple[float, float, float, float] | None, Literal["L", "R", "B", "T"] | None]:
        xs: list[float] = []
        ys: list[float] = []
        side_votes: dict[Literal["L", "R", "B", "T"], int] = defaultdict(int)
        if inst_name == TOP_IO_INST:
            for pn in pin_names:
                pm = top_pin_map.get(pn)
                if pm is not None:
                    xs.append(pm.x)
                    ys.append(pm.y)
                    side_votes[pm.side] += 1
            if not xs:
                return None, None, None
            cx = round(sum(xs) / len(xs), 2)
            cy = round(sum(ys) / len(ys), 2)
            span = (round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2))
            side = max(side_votes.items(), key=lambda kv: kv[1])[0] if side_votes else None
            return (cx, cy), span, side

        m = macro_by_name.get(inst_name)
        pcenters = macro_pin_centers.get(inst_name) or {}
        if m is None:
            return None, None, None
        for pn in pin_names:
            hit = pcenters.get(pn)
            if hit is not None:
                u, v, _ = hit
                xs.append(u)
                ys.append(v)
        if not xs:
            return None, None, None
        cx = round(sum(xs) / len(xs), 2)
        cy = round(sum(ys) / len(ys), 2)
        span = (round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2))
        side = _infer_local_side(cx, cy, m.width, m.height)
        return (cx, cy), span, side

    # Sort by protocol importance + bit width descending, cap to MAX_TOP_BUS_LINKS
    proto_rank = {"AHB": 0, "AXI": 1, "APB": 2, "DATA": 3, "CLK": 4, "IRQ": 5, "CTRL": 6, "OTHER": 7}
    ordered = sorted(
        groups.values(),
        key=lambda g: (proto_rank.get(g.protocol, 9), -len(g.nets), g.bus_name),
    )[:MAX_TOP_BUS_LINKS]

    out_links: list[TopBusLink] = []
    for idx, acc in enumerate(ordered, start=1):
        # Orient src -> dst along master command score (or higher driver count)
        a_is_src = (acc.a_to_b_master_score, acc.a_to_b_count) >= (acc.b_to_a_master_score, acc.b_to_a_count)
        src_inst = acc.inst_a if a_is_src else acc.inst_b
        dst_inst = acc.inst_b if a_is_src else acc.inst_a
        src_pins_all = acc.pins_a if a_is_src else acc.pins_b
        dst_pins_all = acc.pins_b if a_is_src else acc.pins_a
        src_xy, src_span, src_side = _compute_anchor(src_inst, src_pins_all)
        dst_xy, dst_span, dst_side = _compute_anchor(dst_inst, dst_pins_all)
        out_links.append(
            TopBusLink(
                id=f"def_bus_{idx}",
                bus_name=acc.bus_name[:200],
                protocol=acc.protocol,
                src_inst=src_inst,
                dst_inst=dst_inst,
                bit_width=max(1, len(acc.nets)),
                src_local_xy=src_xy,
                dst_local_xy=dst_xy,
                src_span=src_span,
                dst_span=dst_span,
                src_side=src_side,
                dst_side=dst_side,
                src_pins=src_pins_all[:16],
                dst_pins=dst_pins_all[:16],
                source="def_net",
            )
        )

    return out_links, len(all_inter_nets)
