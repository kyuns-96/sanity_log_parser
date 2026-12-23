"""Fusion-Compiler-style Data Flyline Query Engine over unified `DAFPNETL` `NetlistGraph`.

Supports both:
- **DEF-sourced `DAFPNETL` v2** (uses embedded cell/macro/port coordinates + macro pin edge offsets).
- **Verilog-sourced `DAFPNETL` v2** (automatically binds coordinates from Floorplan `scene.macros` /
  `scene.pins` and optional external `extra_coords_um` map so Flylines work even without DEF re-upload).
"""
from __future__ import annotations

from collections import deque
import time
from typing import Any, Literal, Sequence

from common.floorplan._rust_accel import get_rust_accel

from .netlist_pack import NetlistGraph

# Logic kinds treated as sequential/macro stop boundaries in `through_combi` mode
_ENDPOINT_LOGIC_KINDS = frozenset({"FF", "LATCH", "MACRO"})


def _to_flyline_kind(logic_kind: str) -> Literal["macro", "ff", "lat", "std"]:
    if logic_kind == "MACRO":
        return "macro"
    if logic_kind == "FF":
        return "ff"
    if logic_kind == "LATCH":
        return "lat"
    return "std"


def _module_group_key(name: str, kind: str, depth: int = 2) -> str:
    if kind == "port":
        return "IO_PORTS"
    if kind == "macro":
        return name
    parts = [p for p in name.split("/") if p]
    if len(parts) <= 1:
        return parts[0] if parts else name
    return "/".join(parts[: min(depth, len(parts) - 1)])


def _build_scene_coord_fallback(
    scene: dict[str, Any] | None,
) -> tuple[dict[str, tuple[float, float]], dict[str, tuple[float, float]]]:
    """Extract fallback `(inst_coords, port_coords)` from FloorplanScene JSON dict."""
    inst_xy: dict[str, tuple[float, float]] = {}
    port_xy: dict[str, tuple[float, float]] = {}
    if not isinstance(scene, dict):
        return inst_xy, port_xy
    for m in scene.get("macros") or ():
        if not isinstance(m, dict) or not m.get("inst_name"):
            continue
        w = float(m.get("width") or 0.0)
        h = float(m.get("height") or 0.0)
        ori = str(m.get("orient") or "N").upper()
        ow, oh = (h, w) if ori in ("E", "W", "FE", "FW") else (w, h)
        cx = float(m.get("llx") or 0.0) + ow * 0.5
        cy = float(m.get("lly") or 0.0) + oh * 0.5
        inst_xy[str(m["inst_name"])] = (cx, cy)
    for p in scene.get("pins") or ():
        if not isinstance(p, dict) or not p.get("name"):
            continue
        port_xy[str(p["name"])] = (float(p.get("x") or 0.0), float(p.get("y") or 0.0))
    return inst_xy, port_xy


# Memory data pin names (bus index and port digits removed); a trailing `*` matches by prefix.
DEFAULT_DATA_IN_PINS = ("D", "DI", "DIN", "DA", "DB", "DINA", "DINB", "DIA", "DIB", "DATA", "DATAIN", "DATA_IN", "WD", "WDATA")
DEFAULT_DATA_OUT_PINS = ("Q", "QA", "QB", "DO", "DOUT", "DOUTA", "DOUTB", "DOA", "DOB", "DATAOUT", "DATA_OUT", "RD", "RDATA")
DEFAULT_ADDR_PINS = ("A", "AA", "AB", "RA", "WA", "AR", "AW", "ADR", "ADDR", "ADDRA", "ADDRB", "ADRA", "ADRB", "RADDR", "WADDR", "RADR", "WADR", "ADDRESS")


def query_macro_placement_anchors(
    graph: NetlistGraph,
    *,
    targets: Sequence[str],
    direction: Literal["fanin", "fanout"] = "fanin",
    pins: Literal["data", "all"] = "data",
    data_pins: Sequence[str] | None = None,
    near_um: float = 30.0,
    max_fanout: int = 512,
    scene: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Per-macro weighted placement anchors, looking through one macro-following flop stage.

    Rust-only kernel: returns `None` when the native extension is unavailable.
    """
    rs_mod = get_rust_accel()
    rs_graph = getattr(graph, "_rs", None)
    if rs_graph is None or not hasattr(rs_mod, "macro_placement_anchors_rs"):
        return None
    fanin = direction == "fanin"
    patterns: list[str] | None = None
    if pins == "data":
        patterns = list(data_pins or (DEFAULT_DATA_IN_PINS if fanin else DEFAULT_DATA_OUT_PINS))
    inst_xy, port_xy = _build_scene_coord_fallback(scene) if scene is not None else (None, None)
    out = rs_mod.macro_placement_anchors_rs(
        rs_graph, list(targets), fanin, patterns, float(near_um), int(max_fanout), inst_xy, port_xy
    )
    return {"direction": direction, "data_pin_patterns": patterns, **out}


def query_macro_dataflow(
    graph: NetlistGraph,
    *,
    targets: Sequence[str],
    data_in_pins: Sequence[str] | None = None,
    data_out_pins: Sequence[str] | None = None,
    addr_pins: Sequence[str] | None = None,
    max_hops: int = 4,
    max_fanout: int = 512,
    scene: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Macro/port dataflow links and address-bus groups; never reads a std-cell location.

    Rust-only kernel: returns `None` when the native extension is unavailable.
    """
    rs_mod = get_rust_accel()
    rs_graph = getattr(graph, "_rs", None)
    if rs_graph is None or not hasattr(rs_mod, "macro_dataflow_rs"):
        return None
    inst_xy, port_xy = _build_scene_coord_fallback(scene)
    return rs_mod.macro_dataflow_rs(
        rs_graph,
        list(targets),
        list(data_in_pins or DEFAULT_DATA_IN_PINS),
        list(data_out_pins or DEFAULT_DATA_OUT_PINS),
        list(addr_pins or DEFAULT_ADDR_PINS),
        int(max_hops),
        int(max_fanout),
        list(inst_xy),
        port_xy,
    )


def query_netlist_flylines(
    graph: NetlistGraph,
    *,
    targets: Sequence[str],
    mode: Literal["through_combi", "direct_1hop", "multi_hop"] = "through_combi",
    direction: Literal["both", "fanin", "fanout"] = "both",
    max_depth: int = 16,
    max_fanout: int = 512,
    max_lines: int = 600,
    include_clock: bool = False,
    include_port: bool = True,
    endpoint_kinds: Sequence[str] | None = None,
    min_distance_um: float = 0.0,
    bundle_by_module: bool = False,
    scene: dict[str, Any] | None = None,
    extra_coords_um: dict[str, tuple[float, float]] | None = None,
    max_visited_per_target: int = 25_000,
) -> dict[str, Any]:
    """Compute Data Flylines directly over a cached `NetlistGraph` (`DAFPNETL` v2)."""
    rs_graph = getattr(graph, "_rs", None)
    if rs_graph is not None and hasattr(rs_graph, "query_flylines_rs"):
        scene_inst_xy: dict[str, tuple[float, float]] | None = None
        scene_port_xy: dict[str, tuple[float, float]] | None = None
        if scene is not None:
            scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
        return rs_graph.query_flylines_rs(
            list(targets),
            mode,
            direction,
            int(max_depth),
            int(max_fanout),
            int(max_lines),
            bool(include_clock),
            bool(include_port),
            list(endpoint_kinds) if endpoint_kinds is not None else None,
            float(min_distance_um),
            bool(bundle_by_module),
            scene_inst_xy,
            scene_port_xy,
            dict(extra_coords_um) if extra_coords_um else None,
            int(max_visited_per_target),
        )

    t0 = time.perf_counter()

    scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
    extra_xy = extra_coords_um or {}
    has_graph_coords = bool(graph.has_coords and len(graph.inst_x_um) == len(graph.inst_names))
    has_port_coords = bool(graph.has_coords and len(graph.port_x_um) == len(graph.port_names))

    def _inst_coord(iid: int) -> tuple[float, float] | None:
        if has_graph_coords:
            return (float(graph.inst_x_um[iid]), float(graph.inst_y_um[iid]))
        nm = graph.inst_names[iid]
        xy = scene_inst_xy.get(nm) or extra_xy.get(nm)
        return xy

    def _port_coord(pid: int) -> tuple[float, float] | None:
        if has_port_coords:
            return (float(graph.port_x_um[pid]), float(graph.port_y_um[pid]))
        nm = graph.port_names[pid]
        return scene_port_xy.get(nm) or extra_xy.get(nm)

    def _node_name(is_port: bool, nid: int) -> str:
        return graph.port_names[nid] if is_port else graph.inst_names[nid]

    def _node_fly_kind(is_port: bool, nid: int) -> str:
        if is_port:
            return "port"
        lk = graph.inst_logic_kind(nid)
        if lk == "UNKNOWN" and graph.inst_names[nid] in scene_inst_xy:
            return "macro"
        return _to_flyline_kind(lk)

    def _is_boundary_node(is_port: bool, nid: int) -> bool:
        if is_port:
            return True
        lk = graph.inst_logic_kind(nid)
        if lk in _ENDPOINT_LOGIC_KINDS:
            return True
        return graph.inst_names[nid] in scene_inst_xy

    allowed_kinds: set[str] | None = set(endpoint_kinds) if endpoint_kinds else None

    def _endpoint_allowed(is_port: bool, nid: int) -> bool:
        if is_port and not include_port:
            return False
        fk = _node_fly_kind(is_port, nid)
        if allowed_kinds is not None and fk not in allowed_kinds:
            return False
        # Must have a resolvable physical coordinate to render a flyline
        return (_port_coord(nid) if is_port else _inst_coord(nid)) is not None

    # Resolve target names -> (is_port, node_id)
    resolved_targets: list[dict[str, Any]] = []
    target_nodes: list[tuple[bool, int]] = []
    missing_targets: list[str] = []
    seen_targets: set[tuple[bool, int]] = set()

    for raw_t in targets:
        s = raw_t.strip()
        if not s:
            continue
        found: tuple[bool, int] | None = None
        for cand in (s, s.lstrip("/")):
            iid = graph.find_inst_id(cand)
            if iid is not None:
                found = (False, iid)
                break
            pid = graph.find_port_id(cand)
            if pid is not None:
                found = (True, pid)
                break
        if found is None:
            missing_targets.append(raw_t)
            continue
        if found in seen_targets:
            continue
        xy = _port_coord(found[1]) if found[0] else _inst_coord(found[1])
        if xy is None:
            missing_targets.append(raw_t)
            continue
        seen_targets.add(found)
        target_nodes.append(found)
        resolved_targets.append({
            "name": _node_name(found[0], found[1]),
            "kind": _node_fly_kind(found[0], found[1]),
            "x_um": round(xy[0], 3),
            "y_um": round(xy[1], 3),
        })

    want_fanin = direction in ("both", "fanin")
    want_fanout = direction in ("both", "fanout")
    eff_depth = 1 if mode == "direct_1hop" else max(1, min(int(max_depth), 32))
    eff_max_fanout = max(1, int(max_fanout))

    line_records: dict[tuple[str, bool, int, bool, int, str, str], dict[str, Any]] = {}
    skipped_high_fanout_nets: set[int] = set()
    skipped_clock_nets: set[int] = set()

    def _is_clock_net(net_id: int) -> bool:
        return graph.net_has_clock_load(net_id)

    def _net_allowed(net_id: int) -> bool:
        nname = graph.net_names[net_id]
        if nname.startswith("__CONST_"):
            return False
        if not include_clock and _is_clock_net(net_id):
            skipped_clock_nets.add(net_id)
            return False
        if graph.net_load_count(net_id) > eff_max_fanout:
            skipped_high_fanout_nets.add(net_id)
            return False
        return True

    def _record_line(
        *,
        dir_label: str,
        src_is_port: bool,
        src_id: int,
        src_pin: str,
        dst_is_port: bool,
        dst_id: int,
        dst_pin: str,
        hops: int,
        net_id: int,
    ) -> None:
        sxy = _port_coord(src_id) if src_is_port else _inst_coord(src_id)
        dxy = _port_coord(dst_id) if dst_is_port else _inst_coord(dst_id)
        if sxy is None or dxy is None:
            return
        sdx, sdy = (0.0, 0.0) if src_is_port else graph.inst_pin_offset_um(src_id, src_pin)
        ddx, ddy = (0.0, 0.0) if dst_is_port else graph.inst_pin_offset_um(dst_id, dst_pin)
        sx = sxy[0] + sdx
        sy = sxy[1] + sdy
        dx = dxy[0] + ddx
        dy = dxy[1] + ddy
        dist = abs(dx - sx) + abs(dy - sy)
        if dist < min_distance_um:
            return
        key = (dir_label, src_is_port, src_id, dst_is_port, dst_id, src_pin, dst_pin)
        prev = line_records.get(key)
        if prev is not None:
            prev["weight"] += 1
            if hops < prev["hops"]:
                prev["hops"] = hops
                prev["net_name"] = graph.net_names[net_id]
            return
        line_records[key] = {
            "direction": dir_label,
            "src_name": _node_name(src_is_port, src_id),
            "src_kind": _node_fly_kind(src_is_port, src_id),
            "src_x_um": round(sxy[0], 3),
            "src_y_um": round(sxy[1], 3),
            "src_pin": "" if src_is_port else src_pin,
            "src_pin_dx_um": round(sdx, 3),
            "src_pin_dy_um": round(sdy, 3),
            "dst_name": _node_name(dst_is_port, dst_id),
            "dst_kind": _node_fly_kind(dst_is_port, dst_id),
            "dst_x_um": round(dxy[0], 3),
            "dst_y_um": round(dxy[1], 3),
            "dst_pin": "" if dst_is_port else dst_pin,
            "dst_pin_dx_um": round(ddx, 3),
            "dst_pin_dy_um": round(ddy, 3),
            "hops": hops,
            "net_name": graph.net_names[net_id],
            "distance_um": round(dist, 2),
            "weight": 1,
        }

    def _outgoing_nets(is_port: bool, nid: int) -> list[tuple[int, str]]:
        out: list[tuple[int, str]] = []
        if is_port:
            # INPUT/INOUT port drives its net
            pdir = graph.port_dirs[nid]
            if pdir in (1, 3):  # INPUT or INOUT
                out.append((int(graph.port_nets[nid]), ""))
            return out
        for ep in graph.inst_pins(nid):
            if ep.direction in ("OUTPUT", "INOUT"):
                out.append((ep.net_id, ep.pin_name))
        return out

    def _incoming_nets(is_port: bool, nid: int) -> list[tuple[int, str]]:
        out: list[tuple[int, str]] = []
        if is_port:
            # OUTPUT/INOUT port receives its net
            pdir = graph.port_dirs[nid]
            if pdir in (2, 3):  # OUTPUT or INOUT
                out.append((int(graph.port_nets[nid]), ""))
            return out
        for ep in graph.inst_pins(nid):
            if ep.direction in ("INPUT", "INOUT"):
                if not include_clock and ep.role == "CLOCK":
                    skipped_clock_nets.add(ep.net_id)
                    continue
                out.append((ep.net_id, ep.pin_name))
        return out

    for t_is_port, tid in target_nodes:
        t_key = (t_is_port, tid)

        # ---- FANOUT ----
        if want_fanout:
            visited_out: set[tuple[bool, int]] = {t_key}
            q_out: deque[tuple[bool, int, int, str, int]] = deque()
            for net_id, t_pin in _outgoing_nets(t_is_port, tid):
                if not _net_allowed(net_id):
                    continue
                for n_is_p, n_id, n_pin, _, n_role in graph._net_loads[net_id]:
                    if (n_is_p, n_id) == t_key:
                        continue
                    if not include_clock and n_role == "CLOCK":
                        continue
                    is_stop = (mode == "direct_1hop") or _is_boundary_node(n_is_p, n_id)
                    if is_stop or mode == "multi_hop":
                        if _endpoint_allowed(n_is_p, n_id):
                            _record_line(
                                dir_label="fanout",
                                src_is_port=t_is_port, src_id=tid, src_pin=t_pin,
                                dst_is_port=n_is_p, dst_id=n_id, dst_pin=n_pin,
                                hops=1, net_id=net_id,
                            )
                    if not is_stop and eff_depth > 1 and (n_is_p, n_id) not in visited_out and len(visited_out) < max_visited_per_target:
                        visited_out.add((n_is_p, n_id))
                        q_out.append((n_is_p, n_id, 1, t_pin, net_id))

            while q_out:
                c_is_p, cur, depth, orig_pin, first_net = q_out.popleft()
                if depth >= eff_depth:
                    continue
                for net_id, _ in _outgoing_nets(c_is_p, cur):
                    if not _net_allowed(net_id):
                        continue
                    for n_is_p, n_id, n_pin, _, n_role in graph._net_loads[net_id]:
                        if (n_is_p, n_id) == t_key or (n_is_p, n_id) == (c_is_p, cur):
                            continue
                        if not include_clock and n_role == "CLOCK":
                            continue
                        is_ep = _is_boundary_node(n_is_p, n_id)
                        if is_ep or mode == "multi_hop":
                            if _endpoint_allowed(n_is_p, n_id):
                                _record_line(
                                    dir_label="fanout",
                                    src_is_port=t_is_port, src_id=tid, src_pin=orig_pin,
                                    dst_is_port=n_is_p, dst_id=n_id, dst_pin=n_pin,
                                    hops=depth + 1, net_id=first_net,
                                )
                        if not is_ep and depth + 1 < eff_depth and (n_is_p, n_id) not in visited_out and len(visited_out) < max_visited_per_target:
                            visited_out.add((n_is_p, n_id))
                            q_out.append((n_is_p, n_id, depth + 1, orig_pin, first_net))

        # ---- FANIN ----
        if want_fanin:
            visited_in: set[tuple[bool, int]] = {t_key}
            q_in: deque[tuple[bool, int, int, str, int]] = deque()
            for net_id, t_pin in _incoming_nets(t_is_port, tid):
                if not _net_allowed(net_id):
                    continue
                for p_is_p, p_id, p_pin, _, _ in graph._net_drivers[net_id]:
                    if (p_is_p, p_id) == t_key:
                        continue
                    is_stop = (mode == "direct_1hop") or _is_boundary_node(p_is_p, p_id)
                    if is_stop or mode == "multi_hop":
                        if _endpoint_allowed(p_is_p, p_id):
                            _record_line(
                                dir_label="fanin",
                                src_is_port=p_is_p, src_id=p_id, src_pin=p_pin,
                                dst_is_port=t_is_port, dst_id=tid, dst_pin=t_pin,
                                hops=1, net_id=net_id,
                            )
                    if not is_stop and eff_depth > 1 and (p_is_p, p_id) not in visited_in and len(visited_in) < max_visited_per_target:
                        visited_in.add((p_is_p, p_id))
                        q_in.append((p_is_p, p_id, 1, t_pin, net_id))

            while q_in:
                c_is_p, cur, depth, orig_pin, first_net = q_in.popleft()
                if depth >= eff_depth:
                    continue
                for net_id, _ in _incoming_nets(c_is_p, cur):
                    if not _net_allowed(net_id):
                        continue
                    for p_is_p, p_id, p_pin, _, _ in graph._net_drivers[net_id]:
                        if (p_is_p, p_id) == t_key or (p_is_p, p_id) == (c_is_p, cur):
                            continue
                        is_ep = _is_boundary_node(p_is_p, p_id)
                        if is_ep or mode == "multi_hop":
                            if _endpoint_allowed(p_is_p, p_id):
                                _record_line(
                                    dir_label="fanin",
                                    src_is_port=p_is_p, src_id=p_id, src_pin=p_pin,
                                    dst_is_port=t_is_port, dst_id=tid, dst_pin=orig_pin,
                                    hops=depth + 1, net_id=first_net,
                                )
                        if not is_ep and depth + 1 < eff_depth and (p_is_p, p_id) not in visited_in and len(visited_in) < max_visited_per_target:
                            visited_in.add((p_is_p, p_id))
                            q_in.append((p_is_p, p_id, depth + 1, orig_pin, first_net))

    all_lines = list(line_records.values())
    total_fanin = sum(1 for ln in all_lines if ln["direction"] == "fanin")
    total_fanout = sum(1 for ln in all_lines if ln["direction"] == "fanout")
    unique_fanin_ep = len({ln["src_name"] for ln in all_lines if ln["direction"] == "fanin"})
    unique_fanout_ep = len({ln["dst_name"] for ln in all_lines if ln["direction"] == "fanout"})
    max_dist = max((ln["distance_um"] for ln in all_lines), default=0.0)
    avg_dist = round(sum(ln["distance_um"] for ln in all_lines) / len(all_lines), 2) if all_lines else 0.0

    def _line_sort_key(ln: dict[str, Any]) -> tuple[Any, ...]:
        return (
            -ln["distance_um"],
            ln["hops"],
            ln["src_name"],
            ln["dst_name"],
            ln["direction"],
            ln["src_pin"],
            ln["dst_pin"],
        )

    all_lines.sort(key=_line_sort_key)
    eff_max_lines = max(1, min(int(max_lines), 20000))
    truncated = len(all_lines) > eff_max_lines

    if truncated:
        buckets: dict[tuple[bool, str], dict[str, Any]] = {}
        for ln in all_lines:
            is_in = ln["direction"] == "fanin"
            owner_name = ln["dst_name"] if is_in else ln["src_name"]
            owner_is_port = (ln["dst_kind"] == "port") if is_in else (ln["src_kind"] == "port")
            bkey = (owner_is_port, owner_name)
            b = buckets.get(bkey)
            if b is None:
                b = {
                    "target_name": owner_name,
                    "is_port": owner_is_port,
                    "in_lines": [],
                    "out_lines": [],
                    "in_max_dist": -1.0,
                    "out_max_dist": -1.0,
                }
                buckets[bkey] = b
            if is_in:
                if ln["distance_um"] > b["in_max_dist"]:
                    b["in_max_dist"] = ln["distance_um"]
                b["in_lines"].append(ln)
            else:
                if ln["distance_um"] > b["out_max_dist"]:
                    b["out_max_dist"] = ln["distance_um"]
                b["out_lines"].append(ln)

        bucket_list = list(buckets.values())
        assigned = [0] * len(bucket_list)
        active = list(range(len(bucket_list)))
        remaining_budget = eff_max_lines
        while active and remaining_budget > 0:
            rem_count = len(active)
            fair_share = remaining_budget // rem_count
            next_active: list[int] = []
            any_satisfied = False
            for idx in active:
                tlen = len(bucket_list[idx]["in_lines"]) + len(bucket_list[idx]["out_lines"])
                if tlen <= fair_share:
                    assigned[idx] = tlen
                    remaining_budget -= tlen
                    any_satisfied = True
                else:
                    next_active.append(idx)
            if any_satisfied:
                active = next_active
            else:
                base = remaining_budget // rem_count
                extra = remaining_budget % rem_count
                active.sort(
                    key=lambda idx: (
                        -max(bucket_list[idx]["in_max_dist"], bucket_list[idx]["out_max_dist"]),
                        bucket_list[idx]["target_name"],
                        bucket_list[idx]["is_port"],
                    )
                )
                for pos, idx in enumerate(active):
                    assigned[idx] = base + (1 if pos < extra else 0)
                break

        shown_lines: list[dict[str, Any]] = []
        for idx, b in enumerate(bucket_list):
            q = assigned[idx]
            if q <= 0:
                continue
            in_l = b["in_lines"]
            out_l = b["out_lines"]
            if q >= len(in_l) + len(out_l):
                shown_lines.extend(in_l)
                shown_lines.extend(out_l)
            elif not in_l:
                shown_lines.extend(out_l[:q])
            elif not out_l:
                shown_lines.extend(in_l[:q])
            else:
                half = q // 2
                if len(in_l) <= half:
                    q_in = len(in_l)
                    q_out = q - q_in
                elif len(out_l) <= half:
                    q_out = len(out_l)
                    q_in = q - q_out
                else:
                    rem = q - 2 * half
                    q_in = half + (1 if rem == 1 and b["in_max_dist"] > b["out_max_dist"] else 0)
                    q_out = q - q_in
                shown_lines.extend(in_l[:q_in])
                shown_lines.extend(out_l[:q_out])
        shown_lines.sort(key=_line_sort_key)
    else:
        shown_lines = all_lines

    bundles: list[dict[str, Any]] = []
    if bundle_by_module and all_lines:
        grp: dict[tuple[str, str, str], dict[str, Any]] = {}
        for ln in all_lines:
            is_in = ln["direction"] == "fanin"
            target_nm = ln["dst_name"] if is_in else ln["src_name"]
            ep_nm = ln["src_name"] if is_in else ln["dst_name"]
            ep_kind = ln["src_kind"] if is_in else ln["dst_kind"]
            mod_key = _module_group_key(ep_nm, ep_kind)
            bkey = (ln["direction"], target_nm, mod_key)
            rec = grp.get(bkey)
            tx = (ln["dst_x_um"] + ln["dst_pin_dx_um"]) if is_in else (ln["src_x_um"] + ln["src_pin_dx_um"])
            ty = (ln["dst_y_um"] + ln["dst_pin_dy_um"]) if is_in else (ln["src_y_um"] + ln["src_pin_dy_um"])
            ex = (ln["src_x_um"] + ln["src_pin_dx_um"]) if is_in else (ln["dst_x_um"] + ln["dst_pin_dx_um"])
            ey = (ln["src_y_um"] + ln["src_pin_dy_um"]) if is_in else (ln["dst_y_um"] + ln["dst_pin_dy_um"])
            if rec is None:
                grp[bkey] = {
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
        bundles.sort(key=lambda b: (-b["count"], -b["avg_distance_um"], b["group_name"], b["target_name"], b["direction"]))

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
