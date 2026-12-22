"""GCA Schematic Cone Slicer, Constant/Clock Propagation, Buffer Chain Collapsing,
Common Root-Cause Finder, and AI Annotated Subgraph Serializer.
"""
from __future__ import annotations

from collections import Counter, deque
from dataclasses import dataclass, field
import math
from typing import Any, Literal

from common.floorplan._rust_accel import get_rust_accel
from .cell_meta import CODE_TO_PIN_DIR, evaluate_gate_constants
from .flyline_query import _build_scene_coord_fallback
from .netlist_pack import NetlistGraph, PinEndpoint, ResolvedTarget
from .sdc_parser import MatchedSdcBadge, SdcIndex


def _node_key_inst(inst_id: int) -> str:
    return f"I:{inst_id}"


def _node_key_port(port_id: int) -> str:
    return f"P:{port_id}"


def _is_clock_rule(gca_rule: str | None) -> bool:
    if not gca_rule:
        return False
    u = gca_rule.upper()
    return any(tok in u for tok in ("CLK", "GENC", "NO_CLOCK", "UNCONSTRAINED", "CLOCK", "SKEW", "PULSE"))


def _is_case_rule(gca_rule: str | None) -> bool:
    if not gca_rule:
        return False
    u = gca_rule.upper()
    return any(tok in u for tok in ("CASE", "DISABLE", "CONST", "BLOCKED"))


def _is_exception_rule(gca_rule: str | None) -> bool:
    if not gca_rule:
        return False
    u = gca_rule.upper()
    return any(tok in u for tok in ("EXCP", "FALSE", "MULTI", "CDC", "ASYNC", "MCP", "MAX_DELAY"))


def _parse_node_key(key: str) -> tuple[bool, int] | None:
    if key.startswith("I:") and key[2:].isdigit():
        return False, int(key[2:])
    if key.startswith("P:") and key[2:].isdigit():
        return True, int(key[2:])
    return None


@dataclass
class _SubgraphState:
    inst_ids: set[int] = field(default_factory=set)
    port_ids: set[int] = field(default_factory=set)
    focus_keys: set[str] = field(default_factory=set)
    focus_pin: str | None = None
    truncated: bool = False


def _trace_backward_nodes(
    graph: NetlistGraph,
    start_nets: list[int],
    *,
    max_depth: int,
    max_nodes: int,
    state: _SubgraphState,
    stop_at_seq: bool = True,
    pull_control_hops: int = 2,
) -> None:
    """BFS backward from `start_nets`, pulling in side control pins (MUX S, ICG E/TE) so blocking causes appear."""
    q: deque[tuple[int, int, bool]] = deque()  # (net_id, depth, is_control_side)
    seen_nets: set[tuple[int, bool]] = set()
    for nid in start_nets:
        q.append((nid, 0, False))
        seen_nets.add((nid, False))

    while q:
        net_id, depth, is_ctrl = q.popleft()
        if depth > max_depth:
            continue
        drv_cnt = graph.net_driver_count(net_id)
        if drv_cnt == 0:
            continue
        if drv_cnt > 2048:
            state.truncated = True
            continue
        drivers = graph.net_drivers(net_id)
        for drv in drivers:
            if len(state.inst_ids) + len(state.port_ids) >= max_nodes:
                state.truncated = True
                return
            if drv.is_port:
                state.port_ids.add(drv.node_id)
                continue
            iid = drv.node_id
            already = iid in state.inst_ids
            state.inst_ids.add(iid)
            if already:
                continue
            kind = graph.inst_logic_kind(iid)
            # Stop at sequential boundaries unless this is a clock divider / macro we want 1 step into
            if stop_at_seq and kind in ("FF", "LATCH", "MACRO") and (depth > 0 or pull_control_hops == 0):
                if pull_control_hops > 0:
                    # Still include its clock pin driver so generated-clock / divider chains show their master clock!
                    for ep in graph.inst_pins(iid):
                        if ep.direction == "INPUT" and ep.role == "CLOCK" and depth + 1 <= max_depth:
                            key = (ep.net_id, False)
                            if key not in seen_nets:
                                seen_nets.add(key)
                                q.append((ep.net_id, depth + 1, False))
                continue

            next_depth = depth if kind in ("BUF", "INV") else depth + 1
            if is_ctrl and next_depth > pull_control_hops:
                continue

            for ep in graph.inst_pins(iid):
                if ep.direction not in ("INPUT", "INOUT"):
                    continue
                side_ctrl = is_ctrl or ep.role in ("SELECT", "ENABLE", "RESET", "SET")
                limit = pull_control_hops if side_ctrl else max_depth
                if next_depth <= limit:
                    key = (ep.net_id, side_ctrl)
                    if key not in seen_nets:
                        seen_nets.add(key)
                        q.append((ep.net_id, next_depth, side_ctrl))


def _trace_forward_nodes(
    graph: NetlistGraph,
    start_nets: list[int],
    *,
    max_depth: int,
    max_nodes: int,
    state: _SubgraphState,
    stop_at_seq: bool = True,
    max_branch_root: int = 12,
    max_branch_deep: int = 6,
) -> None:
    q: deque[tuple[int, int]] = deque()
    seen_nets: set[int] = set()
    for nid in start_nets:
        q.append((nid, 0))
        seen_nets.add(nid)

    multi_seed = len(start_nets) > 1
    while q:
        net_id, depth = q.popleft()
        if depth > max_depth:
            continue
        max_branch = max_branch_root if depth == 0 else max_branch_deep
        load_cnt = graph.net_load_count(net_id)
        if load_cnt == 0:
            continue
        # Guard O(1) before FFI materialization: avoid unpacking 50k-load global clock/reset/tie nets
        if load_cnt > 4096 and (depth > 0 or multi_seed or load_cnt > 32768):
            state.truncated = True
            continue
        loads = graph.net_loads(net_id)
        # Guard against high-fanout nets blowing up the schematic
        if len(loads) > max_branch:
            state.truncated = True
        for ld in loads[:max_branch]:
            if len(state.inst_ids) + len(state.port_ids) >= max_nodes:
                state.truncated = True
                return
            if ld.is_port:
                state.port_ids.add(ld.node_id)
                continue
            iid = ld.node_id
            already = iid in state.inst_ids
            state.inst_ids.add(iid)
            if already:
                continue
            kind = graph.inst_logic_kind(iid)
            if stop_at_seq and kind in ("FF", "LATCH", "MACRO"):
                continue
            next_depth = depth if kind in ("BUF", "INV") else depth + 1
            if next_depth <= max_depth:
                for ep in graph.inst_pins(iid):
                    if ep.direction in ("OUTPUT", "INOUT") and ep.net_id not in seen_nets:
                        seen_nets.add(ep.net_id)
                        q.append((ep.net_id, next_depth))


def find_common_root_cause(
    graph: NetlistGraph,
    sdc: SdcIndex | None,
    raw_targets: list[str],
    *,
    max_samples: int = 48,
    max_depth: int = 24,
) -> dict[str, Any] | None:
    """Given multiple violation targets from a GCA group, find the closest shared upstream bottleneck node."""
    rs_graph = getattr(graph, "_rs", None)
    rs_sdc = getattr(sdc, "_rs", None) if sdc is not None else None
    if rs_graph is not None and (sdc is None or rs_sdc is not None):
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "find_common_root_cause_rs"):
            return rs_mod.find_common_root_cause_rs(
                rs_graph,
                graph.top_module,
                rs_sdc,
                list(raw_targets),
                int(max_samples),
                int(max_depth),
            )
    resolved: list[ResolvedTarget] = []
    for raw in raw_targets:
        if len(resolved) >= max_samples:
            break
        rt = graph.resolve_object(raw)
        if rt is not None:
            resolved.append(rt)
    if len(resolved) < 2:
        return None

    ancestor_counts: Counter[str] = Counter()
    ancestor_min_dist: dict[str, int] = {}
    sample_count = len(resolved)

    for rt in resolved:
        start_nets: list[int] = []
        if rt.kind == "pin":
            for ep in graph.inst_pins(rt.node_id):
                if ep.pin_name == rt.pin_name:
                    start_nets.append(ep.net_id)
                    break
        elif rt.kind == "instance":
            pins = graph.inst_pins(rt.node_id)
            clk_pins = [p for p in pins if p.direction == "INPUT" and p.role == "CLOCK"]
            chosen = clk_pins or [p for p in pins if p.direction == "INPUT"]
            start_nets.extend(p.net_id for p in chosen[:3])
        elif rt.kind == "net":
            start_nets.append(rt.node_id)
        elif rt.kind == "port":
            start_nets.append(int(graph.port_nets[rt.node_id]))

        visited_nodes: dict[str, int] = {}
        seen_nets: set[int] = set(start_nets)
        q: deque[tuple[int, int]] = deque((nid, 1) for nid in start_nets)
        while q:
            nid, dist = q.popleft()
            if dist > max_depth:
                continue
            for drv in graph.net_drivers(nid):
                nkey = _node_key_port(drv.node_id) if drv.is_port else _node_key_inst(drv.node_id)
                if nkey in visited_nodes:
                    continue
                visited_nodes[nkey] = dist
                if drv.is_port:
                    continue
                kind = graph.inst_logic_kind(drv.node_id)
                if kind in ("FF", "LATCH", "MACRO"):
                    continue
                step = 0 if kind in ("BUF", "INV") else 1
                for ep in graph.inst_pins(drv.node_id):
                    if ep.direction == "INPUT" and ep.role not in ("SELECT", "ENABLE", "RESET", "SET"):
                        if ep.net_id not in seen_nets:
                            seen_nets.add(ep.net_id)
                            q.append((ep.net_id, dist + step))

        for nkey, dist in visited_nodes.items():
            ancestor_counts[nkey] += 1
            if nkey not in ancestor_min_dist or dist < ancestor_min_dist[nkey]:
                ancestor_min_dist[nkey] = dist

    # Pick best bottleneck: prefer non-BUF/INV nodes covering >= 60% of targets and closest to targets
    best_key: str | None = None
    best_score: tuple[int, int, int] = (-1, -1, -999999)
    for nkey, cnt in ancestor_counts.items():
        if cnt < max(2, int(sample_count * 0.6)):
            continue
        parsed = _parse_node_key(nkey)
        if not parsed:
            continue
        is_port, nid = parsed
        kind = "PORT_IN" if is_port else graph.inst_logic_kind(nid)
        if kind in ("BUF", "INV"):
            continue
        priority = 3 if kind in ("MUX", "ICG", "FF", "LATCH") else (2 if kind in ("AND", "NAND", "OR", "NOR") else 1)
        score = (cnt, priority, -ancestor_min_dist.get(nkey, 999))
        if score > best_score:
            best_score = score
            best_key = nkey

    if best_key is None:
        return None

    parsed = _parse_node_key(best_key)
    assert parsed is not None
    is_port, nid = parsed
    name = graph.port_names[nid] if is_port else graph.inst_names[nid]
    kind = "PORT_IN" if is_port else graph.inst_logic_kind(nid)
    cnt = ancestor_counts[best_key]
    sdc_hits = [b.label for b in (sdc.badges_for_object(name, is_port=is_port) if sdc else [])]
    return {
        "node_id": best_key,
        "name": name,
        "logic_kind": kind,
        "covered_count": cnt,
        "sample_count": sample_count,
        "coverage_pct": round(cnt * 100.0 / sample_count, 1),
        "sdc_badges": sdc_hits,
    }


def extract_cone(
    graph: NetlistGraph,
    sdc: SdcIndex | None,
    *,
    target: str | None = None,
    targets: list[str] | None = None,
    gca_rule: str | None = None,
    direction: Literal["auto", "fanin", "fanout", "both"] = "auto",
    fanin_depth: int | None = None,
    fanout_depth: int | None = None,
    max_nodes: int = 80,
    collapse_buffers: bool = True,
    expand_node_id: str | None = None,
    expand_direction: Literal["fanin", "fanout", "both"] = "fanin",
    existing_node_ids: list[str] | None = None,
    pin_filter: str | None = None,
    stop_at_seq: bool = True,
    pull_control_hops: int = 2,
    expand_depth: int | None = None,
    max_branch: int | None = None,
    include_coords: bool = False,
    scene: dict[str, Any] | None = None,
    add_node_ids: list[str] | None = None,
    exclude_node_ids: list[str] | None = None,
    max_pins_per_node: int | None = None,
) -> dict[str, Any]:
    """Slice an interactive GCA/Floorplan schematic cone with SDC overlay, constant propagation, and buffer collapsing."""
    rs_graph = getattr(graph, "_rs", None)
    rs_sdc = getattr(sdc, "_rs", None) if sdc is not None else None
    if rs_graph is not None and (sdc is None or rs_sdc is not None):
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "extract_cone_rs"):
            scene_inst_xy: dict[str, tuple[float, float]] | None = None
            scene_port_xy: dict[str, tuple[float, float]] | None = None
            if include_coords and scene is not None:
                scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
            res = rs_mod.extract_cone_rs(
                rs_graph,
                graph.top_module,
                rs_sdc,
                target,
                list(targets) if targets is not None else None,
                gca_rule,
                direction,
                fanin_depth,
                fanout_depth,
                int(max_nodes),
                bool(collapse_buffers),
                expand_node_id,
                expand_direction,
                list(existing_node_ids) if existing_node_ids is not None else None,
                pin_filter,
                bool(stop_at_seq),
                int(pull_control_hops),
                expand_depth,
                max_branch,
                bool(include_coords),
                scene_inst_xy,
                scene_port_xy,
                list(add_node_ids) if add_node_ids is not None else None,
                list(exclude_node_ids) if exclude_node_ids is not None else None,
                max_pins_per_node,
            )
            if res.get("found"):
                exc_idxs = res.pop("_matched_exception_indices", ())
                cg_idxs = res.pop("_matched_clock_group_indices", ())
                res["exceptions"] = (
                    [sdc.data.exceptions[i].model_dump() for i in exc_idxs]
                    if sdc is not None
                    else []
                )
                res["clock_groups"] = (
                    [sdc.data.clock_groups[i].model_dump() for i in cg_idxs]
                    if sdc is not None
                    else []
                )
            return res

    max_nodes = max(12, min(220, int(max_nodes)))
    mb_root = max(1, min(64, int(max_branch))) if max_branch is not None else 12
    mb_deep = max(1, min(mb_root, mb_root // 2 if max_branch is not None else 6))
    pin_cap = max(4, min(128, int(max_pins_per_node))) if max_pins_per_node is not None else None

    # 1. Resolve primary target and optional group root cause
    resolved_primary: ResolvedTarget | None = None
    if target:
        resolved_primary = graph.resolve_object(target)
    all_targets = [t for t in (targets or []) if t and t.strip()]
    if resolved_primary is None and all_targets:
        for cand in all_targets:
            rt = graph.resolve_object(cand)
            if rt is not None:
                resolved_primary = rt
                break

    common_root = (
        find_common_root_cause(graph, sdc, all_targets)
        if len(all_targets) >= 2
        else None
    )

    if resolved_primary is None and not expand_node_id and not existing_node_ids and not add_node_ids:
        return {
            "found": False,
            "query": target or (all_targets[0] if all_targets else ""),
            "message": "지정한 핀/인스턴스/넷을 넷리스트에서 찾지 못했습니다.",
            "nodes": [],
            "edges": [],
            "blocking_findings": [],
            "exceptions": [],
            "clock_groups": [],
            "common_root_cause": common_root,
        }

    # 2. Choose rule-aware default depths
    eff_dir = direction
    if eff_dir == "auto":
        if _is_clock_rule(gca_rule):
            eff_dir = "fanin"
        elif _is_case_rule(gca_rule):
            eff_dir = "both"
        elif _is_exception_rule(gca_rule):
            eff_dir = "both"
        else:
            eff_dir = "both"

    f_in = fanin_depth if fanin_depth is not None else (12 if _is_clock_rule(gca_rule) else 6)
    f_out = fanout_depth if fanout_depth is not None else (1 if _is_clock_rule(gca_rule) else (5 if _is_case_rule(gca_rule) else 3))

    state = _SubgraphState()
    # Preserve existing nodes on interactive expand
    for raw_key in existing_node_ids or []:
        parsed = _parse_node_key(raw_key)
        if parsed:
            is_p, nid = parsed
            if is_p and 0 <= nid < len(graph.port_names):
                state.port_ids.add(nid)
            elif not is_p and 0 <= nid < len(graph.inst_names):
                state.inst_ids.add(nid)

    def seed_nets_for_target(rt: ResolvedTarget, for_dir: str) -> tuple[list[int], list[int]]:
        in_nets: list[int] = []
        out_nets: list[int] = []
        want_in = for_dir in ("fanin", "both") and f_in > 0
        want_out = for_dir in ("fanout", "both") and f_out > 0
        if rt.kind == "port":
            state.port_ids.add(rt.node_id)
            state.focus_keys.add(_node_key_port(rt.node_id))
            if not want_in and not want_out:
                return in_nets, out_nets
            nid = int(graph.port_nets[rt.node_id])
            pdir = CODE_TO_PIN_DIR.get(int(graph.port_dirs[rt.node_id]), "UNKNOWN")
            if pdir in ("OUTPUT", "INOUT"):
                in_nets.append(nid)
            if pdir in ("INPUT", "INOUT"):
                out_nets.append(nid)
        elif rt.kind == "net":
            in_nets.append(rt.node_id)
            out_nets.append(rt.node_id)
        elif rt.kind == "pin":
            state.inst_ids.add(rt.node_id)
            state.focus_keys.add(_node_key_inst(rt.node_id))
            state.focus_pin = rt.pin_name
            if not want_in and not want_out:
                return in_nets, out_nets
            all_p = graph.inst_pins(rt.node_id)
            is_huge = pin_cap is not None and len(all_p) > pin_cap
            for ep in all_p:
                if ep.pin_name == rt.pin_name:
                    if ep.direction == "OUTPUT":
                        out_nets.append(ep.net_id)
                        if not is_huge:
                            # Also trace backward from this instance's inputs so we see why the output behaves so
                            for iep in all_p:
                                if iep.direction in ("INPUT", "INOUT"):
                                    in_nets.append(iep.net_id)
                    else:
                        in_nets.append(ep.net_id)
                        if not is_huge:
                            for oep in all_p:
                                if oep.direction in ("OUTPUT", "INOUT"):
                                    out_nets.append(oep.net_id)
                    break
        elif rt.kind == "instance":
            state.inst_ids.add(rt.node_id)
            state.focus_keys.add(_node_key_inst(rt.node_id))
            if pin_filter:
                state.focus_pin = pin_filter
            if not want_in and not want_out:
                return in_nets, out_nets
            pins = graph.inst_pins(rt.node_id)
            if pin_filter:
                matched = [p for p in pins if p.pin_name == pin_filter]
                for p in matched:
                    if p.direction == "OUTPUT":
                        out_nets.append(p.net_id)
                    else:
                        in_nets.append(p.net_id)
            elif _is_clock_rule(gca_rule) and graph.inst_logic_kind(rt.node_id) in ("FF", "LATCH", "MACRO"):
                clk_pins = [p for p in pins if p.direction == "INPUT" and p.role == "CLOCK"]
                for p in (clk_pins or [p for p in pins if p.direction == "INPUT"]):
                    in_nets.append(p.net_id)
                    if not state.focus_pin:
                        state.focus_pin = p.pin_name
                for p in pins:
                    if p.direction == "OUTPUT":
                        out_nets.append(p.net_id)
            else:
                cap_seed = mb_root if (pin_cap is not None and len(pins) > pin_cap) else None
                for p in pins:
                    if p.direction in ("INPUT", "INOUT"):
                        if cap_seed is not None and len(in_nets) >= cap_seed:
                            state.truncated = True
                        else:
                            in_nets.append(p.net_id)
                    if p.direction in ("OUTPUT", "INOUT"):
                        if cap_seed is not None and len(out_nets) >= cap_seed:
                            state.truncated = True
                        else:
                            out_nets.append(p.net_id)
                    if cap_seed is not None and len(in_nets) >= cap_seed and len(out_nets) >= cap_seed:
                        break
        return in_nets, out_nets

    if resolved_primary is not None:
        in_nets, out_nets = seed_nets_for_target(resolved_primary, eff_dir)
        # When starting directly on a net even at 0-hop, include its immediate driver & bounded loads so the net is visible
        eff_f_in = 1 if (resolved_primary.kind == "net" and f_in == 0 and eff_dir in ("fanin", "both")) else f_in
        eff_f_out = 1 if (resolved_primary.kind == "net" and f_out == 0 and eff_dir in ("fanout", "both")) else f_out
        if eff_dir in ("fanin", "both") and in_nets and eff_f_in > 0:
            _trace_backward_nodes(
                graph,
                in_nets,
                max_depth=eff_f_in - 1 if pull_control_hops == 0 else eff_f_in,
                max_nodes=max_nodes,
                state=state,
                stop_at_seq=stop_at_seq,
                pull_control_hops=pull_control_hops,
            )
        if eff_dir in ("fanout", "both") and out_nets and eff_f_out > 0:
            _trace_forward_nodes(
                graph,
                out_nets,
                max_depth=eff_f_out - 1 if pull_control_hops == 0 else eff_f_out,
                max_nodes=max_nodes,
                state=state,
                stop_at_seq=stop_at_seq,
                max_branch_root=mb_root,
                max_branch_deep=mb_deep,
            )

    # Handle interactive node expansion request
    if expand_node_id:
        parsed = _parse_node_key(expand_node_id)
        if parsed:
            is_p, nid = parsed
            exp_in: list[int] = []
            exp_out: list[int] = []
            if is_p and 0 <= nid < len(graph.port_names):
                state.port_ids.add(nid)
                if not state.focus_keys:
                    state.focus_keys.add(expand_node_id)
                pnet = int(graph.port_nets[nid])
                exp_in.append(pnet)
                exp_out.append(pnet)
            elif not is_p and 0 <= nid < len(graph.inst_names):
                state.inst_ids.add(nid)
                if not state.focus_keys:
                    state.focus_keys.add(expand_node_id)
                if pin_filter:
                    state.focus_pin = pin_filter
                exp_all = graph.inst_pins(nid)
                cap_exp = mb_root if (not pin_filter and pin_cap is not None and len(exp_all) > pin_cap) else None
                for ep in exp_all:
                    if pin_filter and ep.pin_name != pin_filter:
                        continue
                    if ep.direction in ("INPUT", "INOUT"):
                        if cap_exp is not None and len(exp_in) >= cap_exp:
                            state.truncated = True
                        else:
                            exp_in.append(ep.net_id)
                    if ep.direction in ("OUTPUT", "INOUT"):
                        if cap_exp is not None and len(exp_out) >= cap_exp:
                            state.truncated = True
                        else:
                            exp_out.append(ep.net_id)
                    if cap_exp is not None and len(exp_in) >= cap_exp and len(exp_out) >= cap_exp:
                        break
            exp_max_d = max(0, int(expand_depth) - 1) if expand_depth is not None else 3
            if expand_direction in ("fanin", "both") and exp_in:
                _trace_backward_nodes(
                    graph,
                    exp_in,
                    max_depth=exp_max_d,
                    max_nodes=max_nodes,
                    state=state,
                    stop_at_seq=False,
                    pull_control_hops=pull_control_hops,
                )
            if expand_direction in ("fanout", "both") and exp_out:
                _trace_forward_nodes(
                    graph,
                    exp_out,
                    max_depth=exp_max_d,
                    max_nodes=max_nodes,
                    state=state,
                    stop_at_seq=False,
                    max_branch_root=mb_root,
                    max_branch_deep=mb_deep,
                )

    # Explicitly add specific nodes (e.g., chosen from High-Fanout net endpoint picker)
    explicitly_added: set[str] = set()
    for raw_key in add_node_ids or []:
        parsed = _parse_node_key(raw_key)
        if not parsed:
            continue
        is_p, nid = parsed
        if is_p and 0 <= nid < len(graph.port_names):
            state.port_ids.add(nid)
            explicitly_added.add(raw_key)
        elif not is_p and 0 <= nid < len(graph.inst_names):
            state.inst_ids.add(nid)
            explicitly_added.add(raw_key)

    # Explicitly exclude pruned nodes (unless re-added explicitly)
    for raw_key in exclude_node_ids or []:
        if raw_key in explicitly_added:
            continue
        parsed = _parse_node_key(raw_key)
        if not parsed:
            continue
        is_p, nid = parsed
        if is_p:
            state.port_ids.discard(nid)
        else:
            state.inst_ids.discard(nid)

    # 2b. Pre-index included node pins ONCE and compute shared nets + included driver/load counts in O(included_pins)
    # Eliminates O(pins * fanout) FFI scans on high-pin macros (10,000+ pins) and SRAMs (hundreds of pins).
    total_included_nodes = len(state.inst_ids) + len(state.port_ids)
    inst_total_pin_count: dict[int, int] = {}
    inst_has_any_in: dict[int, bool] = {}
    inst_has_any_out: dict[int, bool] = {}
    visible_pins_by_inst: dict[int, list[PinEndpoint]] = {}
    included_net_drv_cnt: Counter[int] = Counter()
    included_net_ld_cnt: Counter[int] = Counter()
    included_net_drvs: dict[int, list[PinEndpoint]] = {}
    included_net_lds: dict[int, list[PinEndpoint]] = {}
    shared_nets: set[int] = set()
    net_first_owner: dict[int, str] = {}

    rs_backend = getattr(graph, "_rs", None)
    sorted_port_ids = sorted(state.port_ids)
    sorted_inst_ids = sorted(state.inst_ids)

    def _register_net_touch(nid: int, owner: str) -> None:
        prev_owner = net_first_owner.get(nid)
        if prev_owner is None:
            net_first_owner[nid] = owner
        elif prev_owner != owner:
            shared_nets.add(nid)

    for pid in sorted_port_ids:
        nid = int(graph.port_nets[pid])
        pdir = CODE_TO_PIN_DIR.get(int(graph.port_dirs[pid]), "UNKNOWN")
        pkey = _node_key_port(pid)
        _register_net_touch(nid, pkey)
        pep = PinEndpoint(
            is_port=True,
            node_id=pid,
            pin_name=graph.port_names[pid],
            direction="OUTPUT" if pdir == "INPUT" else ("INPUT" if pdir == "OUTPUT" else "INOUT"),
            role="DATA_OUT" if pdir == "INPUT" else ("DATA_IN" if pdir == "OUTPUT" else "INOUT"),
            net_id=nid,
        )
        if pdir in ("INPUT", "INOUT"):
            included_net_drv_cnt[nid] += 1
            included_net_drvs.setdefault(nid, []).append(pep)
        if pdir in ("OUTPUT", "INOUT"):
            included_net_ld_cnt[nid] += 1
            included_net_lds.setdefault(nid, []).append(pep)

    # First collect compact/raw pins per instance. For single-node 0-hop huge macros, avoid building 10,000 PinEndpoints.
    raw_inst_pins_map: dict[int, list[Any]] = {}
    for iid in sorted_inst_ids:
        if rs_backend is not None:
            raw_rows = rs_backend.inst_pins_raw(iid)
            n_p = len(raw_rows)
            inst_total_pin_count[iid] = n_p
            if total_included_nodes >= 2 or pin_cap is None or n_p <= pin_cap:
                raw_inst_pins_map[iid] = raw_rows
                nkey = _node_key_inst(iid)
                any_in = False
                any_out = False
                for _pn, pd, _pr, nid in raw_rows:
                    if pd == "INPUT":
                        any_in = True
                        included_net_ld_cnt[nid] += 1
                    elif pd == "OUTPUT":
                        any_out = True
                        included_net_drv_cnt[nid] += 1
                    else:
                        any_in = True
                        any_out = True
                        included_net_ld_cnt[nid] += 1
                        included_net_drv_cnt[nid] += 1
                    _register_net_touch(nid, nkey)
                inst_has_any_in[iid] = any_in
                inst_has_any_out[iid] = any_out
            else:
                # Single huge macro at 0-hop: inspect only focus/filter pin + quick in/out existence check
                raw_inst_pins_map[iid] = raw_rows
                any_in = False
                any_out = False
                for _pn, pd, _pr, _nid in raw_rows:
                    if pd == "INPUT":
                        any_in = True
                    elif pd == "OUTPUT":
                        any_out = True
                    else:
                        any_in = True
                        any_out = True
                    if any_in and any_out:
                        break
                inst_has_any_in[iid] = any_in
                inst_has_any_out[iid] = any_out
        else:
            eps = graph.inst_pins(iid)
            n_p = len(eps)
            inst_total_pin_count[iid] = n_p
            raw_inst_pins_map[iid] = eps
            nkey = _node_key_inst(iid)
            any_in = False
            any_out = False
            if total_included_nodes >= 2 or pin_cap is None or n_p <= pin_cap:
                for ep in eps:
                    if ep.direction == "INPUT":
                        any_in = True
                        included_net_ld_cnt[ep.net_id] += 1
                    elif ep.direction == "OUTPUT":
                        any_out = True
                        included_net_drv_cnt[ep.net_id] += 1
                    else:
                        any_in = True
                        any_out = True
                        included_net_ld_cnt[ep.net_id] += 1
                        included_net_drv_cnt[ep.net_id] += 1
                    _register_net_touch(ep.net_id, nkey)
            else:
                for ep in eps:
                    if ep.direction == "INPUT":
                        any_in = True
                    elif ep.direction == "OUTPUT":
                        any_out = True
                    else:
                        any_in = True
                        any_out = True
                    if any_in and any_out:
                        break
            inst_has_any_in[iid] = any_in
            inst_has_any_out[iid] = any_out

    # Only nets with BOTH an included driver and an included load across >=2 distinct nodes can form schematic edges
    shared_nets = {
        nid for nid in shared_nets
        if included_net_drv_cnt.get(nid, 0) > 0 and included_net_ld_cnt.get(nid, 0) > 0
    }

    # Window visible pins per instance and collect endpoint lists ONLY for active edge nets
    max_connected_cap = max(pin_cap or 96, 96)
    for iid in sorted_inst_ids:
        nkey = _node_key_inst(iid)
        n_p = inst_total_pin_count[iid]
        is_huge = pin_cap is not None and n_p > pin_cap
        want_pin_names: set[str] = set()
        if nkey in state.focus_keys and state.focus_pin:
            want_pin_names.add(state.focus_pin)
        if pin_filter:
            want_pin_names.add(pin_filter)

        vis: list[PinEndpoint] = []
        raw_src = raw_inst_pins_map[iid]
        if rs_backend is not None:
            for pn, pd, pr, nid in raw_src:
                is_shared = nid in shared_nets
                if is_shared or not is_huge or (want_pin_names and pn in want_pin_names):
                    ep = PinEndpoint(is_port=False, node_id=iid, pin_name=pn, direction=pd, role=pr, net_id=nid)
                    if is_shared:
                        if pd in ("OUTPUT", "INOUT"):
                            included_net_drvs.setdefault(nid, []).append(ep)
                        if pd in ("INPUT", "INOUT"):
                            included_net_lds.setdefault(nid, []).append(ep)
                    if not is_huge or len(vis) < max_connected_cap or pn in want_pin_names:
                        vis.append(ep)
        else:
            for ep in raw_src:
                is_shared = ep.net_id in shared_nets
                if is_shared or not is_huge or (want_pin_names and ep.pin_name in want_pin_names):
                    if is_shared:
                        if ep.direction in ("OUTPUT", "INOUT"):
                            included_net_drvs.setdefault(ep.net_id, []).append(ep)
                        if ep.direction in ("INPUT", "INOUT"):
                            included_net_lds.setdefault(ep.net_id, []).append(ep)
                    if not is_huge or len(vis) < max_connected_cap or ep.pin_name in want_pin_names:
                        vis.append(ep)
        visible_pins_by_inst[iid] = vis

    # 3. Constant Propagation & Blocking Analysis strictly on visible pins & shared nets
    net_const: dict[int, int] = {}
    net_const_source: dict[int, str] = {}

    relevant_nets: set[int] = set(shared_nets)
    for pid in sorted_port_ids:
        relevant_nets.add(int(graph.port_nets[pid]))
    for iid in sorted_inst_ids:
        for ep in visible_pins_by_inst[iid]:
            relevant_nets.add(ep.net_id)

    for nid in relevant_nets:
        cval = graph.net_const(nid)
        if cval is not None:
            net_const[nid] = cval
            net_const_source[nid] = "netlist_tie"

    # Seed from SDC `set_case_analysis` on ports and visible instance pins
    pin_case_override: dict[tuple[int, str], tuple[int, str]] = {}
    if sdc is not None:
        for pid in sorted_port_ids:
            pname = graph.port_names[pid]
            val, ca = sdc.case_value_for(pname)
            if val is not None and ca is not None:
                nid = int(graph.port_nets[pid])
                net_const[nid] = val
                net_const_source[nid] = f"SDC set_case_analysis {ca.value} ({ca.source_file}:{ca.line_no})"
        for iid in sorted_inst_ids:
            vis_eps = visible_pins_by_inst[iid]
            if not vis_eps:
                continue
            iname = graph.inst_names[iid]
            for ep in vis_eps:
                full_pin = f"{iname}/{ep.pin_name}"
                val, ca = sdc.case_value_for(full_pin)
                if val is not None and ca is not None:
                    src = f"SDC set_case_analysis {ca.value} ({ca.source_file}:{ca.line_no})"
                    pin_case_override[(iid, ep.pin_name)] = (val, src)
                    if ep.direction == "OUTPUT":
                        net_const[ep.net_id] = val
                        net_const_source[ep.net_id] = src

    # Iterative combinational constant propagation (skip huge opaque macros with hidden pins)
    blocked_inst_pins: dict[tuple[int, str], tuple[str, str]] = {}  # (iid, pin) -> (reason, const_source)
    for _ in range(12):
        changed = False
        for iid in sorted_inst_ids:
            vis_eps = visible_pins_by_inst[iid]
            if not vis_eps or (pin_cap is not None and inst_total_pin_count[iid] > pin_cap):
                continue
            kind = graph.inst_logic_kind(iid)
            in_vals: dict[str, tuple[int | None, str]] = {}
            in_sources: list[str] = []
            out_nets_local: list[int] = []
            for ep in vis_eps:
                if ep.direction == "OUTPUT":
                    out_nets_local.append(ep.net_id)
                else:
                    if (iid, ep.pin_name) in pin_case_override:
                        v, csrc = pin_case_override[(iid, ep.pin_name)]
                        in_sources.append(csrc)
                    else:
                        v = net_const.get(ep.net_id)
                        if v is not None and net_const_source.get(ep.net_id):
                            in_sources.append(net_const_source[ep.net_id])
                    in_vals[ep.pin_name] = (v, ep.role)
            ev = evaluate_gate_constants(kind, in_vals)
            src_note = "; ".join(dict.fromkeys(in_sources))
            for bpin, breason in ev.blocked_inputs.items():
                blocked_inst_pins[(iid, bpin)] = (breason, src_note)
            if ev.output_const is not None:
                for onid in out_nets_local:
                    if net_const.get(onid) != ev.output_const:
                        net_const[onid] = ev.output_const
                        net_const_source[onid] = src_note or f"propagated via {graph.inst_names[iid]} ({kind})"
                        changed = True
        if not changed:
            break

    # Apply SDC `set_disable_timing`
    disabled_inst_arcs: dict[int, list[tuple[str, str, str]]] = {}
    if sdc is not None:
        for iid in sorted_inst_ids:
            iname = graph.inst_names[iid]
            dts = sdc.disable_timings_on(iname)
            if dts:
                disabled_inst_arcs[iid] = [
                    (dt.from_pin, dt.to_pin, f"SDC set_disable_timing ({dt.source_file}:{dt.line_no})")
                    for dt in dts
                ]

    # 4. Forward Clock Propagation along non-blocked paths
    net_clocks: dict[int, set[str]] = {nid: set() for nid in relevant_nets}
    if sdc is not None:
        for pid in sorted_port_ids:
            pname = graph.port_names[pid]
            nid = int(graph.port_nets[pid])
            for c in sdc.clocks_defined_on(pname):
                net_clocks[nid].add(c.name)
            for gc in sdc.generated_clocks_defined_on(pname):
                net_clocks[nid].add(gc.name)
        for iid in sorted_inst_ids:
            vis_eps = visible_pins_by_inst[iid]
            if not vis_eps:
                continue
            iname = graph.inst_names[iid]
            for ep in vis_eps:
                full_pin = f"{iname}/{ep.pin_name}"
                for c in sdc.clocks_defined_on(full_pin):
                    net_clocks[ep.net_id].add(c.name)
                for gc in sdc.generated_clocks_defined_on(full_pin):
                    net_clocks[ep.net_id].add(gc.name)

    for _ in range(16):
        changed = False
        for iid in sorted_inst_ids:
            kind = graph.inst_logic_kind(iid)
            if kind in ("FF", "LATCH", "MACRO", "TIE_HI", "TIE_LO"):
                continue
            vis_eps = visible_pins_by_inst[iid]
            if not vis_eps:
                continue
            dt_arcs = disabled_inst_arcs.get(iid, [])
            incoming_clks: set[str] = set()
            for ep in vis_eps:
                if ep.direction == "OUTPUT":
                    continue
                if (iid, ep.pin_name) in blocked_inst_pins:
                    continue
                if any((not fp or fp == ep.pin_name) for fp, _, _ in dt_arcs):
                    continue
                incoming_clks.update(net_clocks.get(ep.net_id, set()))
            if not incoming_clks:
                continue
            for ep in vis_eps:
                if ep.direction == "OUTPUT":
                    if any((not tp or tp == ep.pin_name) for _, tp, _ in dt_arcs):
                        continue
                    cur = net_clocks.setdefault(ep.net_id, set())
                    before = len(cur)
                    cur.update(incoming_clks)
                    if len(cur) > before:
                        changed = True
        if not changed:
            break

    # 5. Assemble raw nodes & edges
    scene_inst_xy: dict[str, tuple[float, float]] = {}
    scene_port_xy: dict[str, tuple[float, float]] = {}
    has_graph_coords = False
    has_port_coords = False
    if include_coords:
        scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
        has_graph_coords = bool(graph.has_coords and len(graph.inst_x_um) == len(graph.inst_names))
        has_port_coords = bool(graph.has_coords and len(graph.port_x_um) == len(graph.port_names))

    def _inst_xy(iid: int) -> tuple[float | None, float | None]:
        if not include_coords:
            return None, None
        if has_graph_coords:
            return round(float(graph.inst_x_um[iid]), 3), round(float(graph.inst_y_um[iid]), 3)
        xy = scene_inst_xy.get(graph.inst_names[iid])
        if xy is not None:
            return round(float(xy[0]), 3), round(float(xy[1]), 3)
        return None, None

    def _port_xy(pid: int) -> tuple[float | None, float | None]:
        if not include_coords:
            return None, None
        if has_port_coords:
            return round(float(graph.port_x_um[pid]), 3), round(float(graph.port_y_um[pid]), 3)
        xy = scene_port_xy.get(graph.port_names[pid])
        if xy is not None:
            return round(float(xy[0]), 3), round(float(xy[1]), 3)
        return None, None

    nodes_by_id: dict[str, dict[str, Any]] = {}
    for pid in sorted_port_ids:
        pname = graph.port_names[pid]
        pdir = CODE_TO_PIN_DIR.get(int(graph.port_dirs[pid]), "UNKNOWN")
        nid = int(graph.port_nets[pid])
        nkey = _node_key_port(pid)
        badges = [b.__dict__ for b in (sdc.badges_for_object(pname, is_port=True) if sdc else [])]
        lkind = "PORT_IN" if pdir == "INPUT" else ("PORT_OUT" if pdir == "OUTPUT" else "PORT_INOUT")
        drv_cnt = graph.net_driver_count(nid)
        fo_cnt = graph.net_load_count(nid)
        unloaded_in = max(0, drv_cnt - included_net_drv_cnt.get(nid, 0)) if pdir in ("OUTPUT", "INOUT") else 0
        unloaded_out = max(0, fo_cnt - included_net_ld_cnt.get(nid, 0)) if pdir in ("INPUT", "INOUT") else 0
        port_node: dict[str, Any] = {
            "id": nkey,
            "name": pname,
            "short_name": pname,
            "master": lkind,
            "logic_kind": lkind,
            "hierarchy": "<port>",
            "is_focus": nkey in state.focus_keys,
            "is_root_cause": common_root is not None and common_root["node_id"] == nkey,
            "const_val": net_const.get(nid),
            "clocks": sorted(net_clocks.get(nid, set())),
            "sdc_badges": badges,
            "total_pin_count": 1,
            "hidden_pin_count": 0,
            "pins": [
                {
                    "name": pname,
                    "direction": "OUTPUT" if pdir == "INPUT" else ("INPUT" if pdir == "OUTPUT" else "INOUT"),
                    "role": "DATA_OUT" if pdir == "INPUT" else "DATA_IN",
                    "net": graph.net_names[nid],
                    "const_val": net_const.get(nid),
                    "blocked_reason": None,
                    "sdc_badges": badges,
                    "driver_count": drv_cnt,
                    "fanout_count": fo_cnt,
                    "unloaded_fanin": unloaded_in,
                    "unloaded_fanout": unloaded_out,
                }
            ],
            "can_expand_fanin": unloaded_in > 0,
            "can_expand_fanout": unloaded_out > 0,
        }
        if include_coords:
            px, py = _port_xy(pid)
            port_node["x_um"] = px
            port_node["y_um"] = py
        nodes_by_id[nkey] = port_node

    for iid in sorted_inst_ids:
        iname = graph.inst_names[iid]
        nkey = _node_key_inst(iid)
        kind = graph.inst_logic_kind(iid)
        master = graph.inst_master(iid)
        hier = graph.inst_hier(iid) or "<top>"
        node_badges: list[dict[str, Any]] = []
        if sdc is not None:
            node_badges.extend(b.__dict__ for b in sdc.badges_for_object(iname, is_port=False))
        pin_views: list[dict[str, Any]] = []
        node_clks: set[str] = set()
        vis_eps = visible_pins_by_inst[iid]
        total_p = inst_total_pin_count[iid]
        hidden_p = max(0, total_p - len(vis_eps))
        has_unloaded_fanin = hidden_p > 0 and inst_has_any_in.get(iid, False)
        has_unloaded_fanout = hidden_p > 0 and inst_has_any_out.get(iid, False)

        for ep in vis_eps:
            full_pin = f"{iname}/{ep.pin_name}"
            pbadges = [b.__dict__ for b in (sdc.badges_for_object(full_pin, is_port=False) if sdc else [])]
            pconst = pin_case_override[(iid, ep.pin_name)][0] if (iid, ep.pin_name) in pin_case_override else net_const.get(ep.net_id)
            bp = blocked_inst_pins.get((iid, ep.pin_name))
            breason = bp[0] if bp else None
            if not breason and iid in disabled_inst_arcs:
                for fp, tp, dreason in disabled_inst_arcs[iid]:
                    if (ep.direction == "INPUT" and (not fp or fp == ep.pin_name)) or (
                        ep.direction == "OUTPUT" and (not tp or tp == ep.pin_name)
                    ):
                        breason = dreason
                        break
            drv_cnt = graph.net_driver_count(ep.net_id)
            fo_cnt = graph.net_load_count(ep.net_id)
            pin_unloaded_in = max(0, drv_cnt - included_net_drv_cnt.get(ep.net_id, 0)) if ep.direction in ("INPUT", "INOUT") else 0
            pin_unloaded_out = max(0, fo_cnt - included_net_ld_cnt.get(ep.net_id, 0)) if ep.direction in ("OUTPUT", "INOUT") else 0
            if pin_unloaded_in > 0:
                has_unloaded_fanin = True
            if pin_unloaded_out > 0:
                has_unloaded_fanout = True

            node_clks.update(net_clocks.get(ep.net_id, set()))
            pin_views.append(
                {
                    "name": ep.pin_name,
                    "direction": ep.direction,
                    "role": ep.role,
                    "net": graph.net_names[ep.net_id],
                    "const_val": pconst,
                    "blocked_reason": breason,
                    "sdc_badges": pbadges,
                    "driver_count": drv_cnt,
                    "fanout_count": fo_cnt,
                    "unloaded_fanin": pin_unloaded_in,
                    "unloaded_fanout": pin_unloaded_out,
                }
            )
            for pb in pbadges:
                if pb not in node_badges:
                    node_badges.append(pb)

        inst_node: dict[str, Any] = {
            "id": nkey,
            "name": iname,
            "short_name": iname.rsplit("/", 1)[-1],
            "master": master,
            "logic_kind": kind,
            "hierarchy": hier,
            "is_focus": nkey in state.focus_keys,
            "focus_pin": state.focus_pin if nkey in state.focus_keys else None,
            "is_root_cause": common_root is not None and common_root["node_id"] == nkey,
            "clocks": sorted(node_clks),
            "sdc_badges": node_badges,
            "total_pin_count": total_p,
            "hidden_pin_count": hidden_p,
            "pins": pin_views,
            "can_expand_fanin": has_unloaded_fanin,
            "can_expand_fanout": has_unloaded_fanout,
        }
        if include_coords:
            ix, iy = _inst_xy(iid)
            inst_node["x_um"] = ix
            inst_node["y_um"] = iy
        nodes_by_id[nkey] = inst_node

    # Build directed edges strictly over shared nets (connecting >= 2 distinct included nodes)
    edges: list[dict[str, Any]] = []
    seen_edge_keys: set[tuple[str, str, str, str, int]] = set()
    blocking_findings: list[dict[str, Any]] = []

    for nid in sorted(shared_nets):
        drvs = included_net_drvs.get(nid)
        lds = included_net_lds.get(nid)
        if not drvs or not lds:
            continue
        nname = graph.net_names[nid]
        cval = net_const.get(nid)
        clks = sorted(net_clocks.get(nid, set()))
        for drv in drvs:
            src_key = _node_key_port(drv.node_id) if drv.is_port else _node_key_inst(drv.node_id)
            for ld in lds:
                dst_key = _node_key_port(ld.node_id) if ld.is_port else _node_key_inst(ld.node_id)
                if src_key == dst_key:
                    continue
                ekey = (src_key, drv.pin_name, dst_key, ld.pin_name, nid)
                if ekey in seen_edge_keys:
                    continue
                seen_edge_keys.add(ekey)

                bp = None if ld.is_port else blocked_inst_pins.get((ld.node_id, ld.pin_name))
                breason = bp[0] if bp else None
                bsrc = bp[1] if bp else net_const_source.get(nid, "")
                if not breason and not ld.is_port and ld.node_id in disabled_inst_arcs:
                    for fp, _, dreason in disabled_inst_arcs[ld.node_id]:
                        if not fp or fp == ld.pin_name:
                            breason = dreason
                            bsrc = dreason
                            break
                if breason:
                    sig_state = "blocked"
                    blocking_findings.append(
                        {
                            "node_id": dst_key,
                            "node_name": nodes_by_id[dst_key]["name"],
                            "pin": ld.pin_name,
                            "net": nname,
                            "reason": breason,
                            "const_source": bsrc,
                        }
                    )
                elif cval == 0:
                    sig_state = "constant_0"
                elif cval == 1:
                    sig_state = "constant_1"
                elif clks:
                    sig_state = "clock"
                else:
                    sig_state = "active"

                edges.append(
                    {
                        "id": f"E:{src_key}:{drv.pin_name}->{dst_key}:{ld.pin_name}",
                        "source": src_key,
                        "source_pin": drv.pin_name,
                        "target": dst_key,
                        "target_pin": ld.pin_name,
                        "net": nname,
                        "signal_state": sig_state,
                        "const_val": cval,
                        "clocks": clks,
                        "block_reason": breason,
                    }
                )

    # 6. Buffer/Inverter Chain Collapsing (keeps schematic readable even with 30-stage CTS chains!)
    collapsed_count_total = 0
    if collapse_buffers:
        nodes_by_id, edges, collapsed_count_total = _collapse_buffer_chains(nodes_by_id, edges)

    # 7. Collect relevant SDC exceptions & clock groups touching nodes/clocks in the cone
    cone_names: list[str] = []
    cone_clocks: set[str] = set()
    for nd in nodes_by_id.values():
        cone_names.append(nd["name"])
        for p in nd.get("pins", []):
            cone_names.append(f"{nd['name']}/{p['name']}")
        cone_clocks.update(nd.get("clocks", []))
    matched_exceptions = (
        [ex.model_dump() for ex in sdc.exceptions_touching(cone_names, sorted(cone_clocks))[:20]]
        if sdc is not None
        else []
    )
    matched_clk_groups = (
        [cg.model_dump() for cg in sdc.clock_groups_for(cone_clocks)[:10]]
        if sdc is not None
        else []
    )

    return {
        "found": True,
        "query": target or (resolved_primary.canonical_name if resolved_primary else ""),
        "resolved_target": {
            "kind": resolved_primary.kind,
            "name": resolved_primary.canonical_name,
            "pin": resolved_primary.pin_name,
        }
        if resolved_primary
        else None,
        "gca_rule": gca_rule or "",
        "direction": eff_dir,
        "collapse_buffers": collapse_buffers,
        "collapsed_buffer_count": collapsed_count_total,
        "truncated": state.truncated,
        "nodes": list(nodes_by_id.values()),
        "edges": edges,
        "blocking_findings": blocking_findings,
        "exceptions": matched_exceptions,
        "clock_groups": matched_clk_groups,
        "common_root_cause": common_root,
        "stats": {
            "node_count": len(nodes_by_id),
            "edge_count": len(edges),
            "clock_names": sorted(cone_clocks),
            "blocked_edge_count": sum(1 for e in edges if e["signal_state"] == "blocked"),
            "rust_accel": rs_backend is not None,
        },
    }


def _collapse_buffer_chains(
    nodes_by_id: dict[str, dict[str, Any]],
    edges: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]], int]:
    """Collapse linear chains of >= 2 pure BUF/INV nodes with no SDC badges into a single `BUF_CHAIN` node."""
    in_edges: dict[str, list[dict[str, Any]]] = {nid: [] for nid in nodes_by_id}
    out_edges: dict[str, list[dict[str, Any]]] = {nid: [] for nid in nodes_by_id}
    for e in edges:
        in_edges[e["target"]].append(e)
        out_edges[e["source"]].append(e)

    def is_collapsible(nid: str) -> bool:
        nd = nodes_by_id[nid]
        if nd["logic_kind"] not in ("BUF", "INV"):
            return False
        if nd.get("is_focus") or nd.get("is_root_cause"):
            return False
        if nd.get("sdc_badges"):
            return False
        if len(in_edges[nid]) != 1 or len(out_edges[nid]) != 1:
            return False
        if in_edges[nid][0]["signal_state"] == "blocked" or out_edges[nid][0]["signal_state"] == "blocked":
            return False
        return True

    collapsible = {nid for nid in nodes_by_id if is_collapsible(nid)}
    if len(collapsible) < 2:
        return nodes_by_id, edges, 0

    visited: set[str] = set()
    new_nodes = dict(nodes_by_id)
    removed_ids: set[str] = set()
    edge_replacements: list[tuple[set[str], dict[str, Any], dict[str, Any], dict[str, Any]]] = []
    total_collapsed = 0

    for nid in list(collapsible):
        if nid in visited:
            continue
        # Walk to head of chain
        head = nid
        guard = 0
        while guard < 256:
            prev_id = in_edges[head][0]["source"]
            if prev_id in collapsible and prev_id != nid:
                head = prev_id
                guard += 1
            else:
                break
        # Walk forward collecting chain members
        chain: list[str] = []
        cur = head
        while cur in collapsible and cur not in visited:
            visited.add(cur)
            chain.append(cur)
            nxt = out_edges[cur][0]["target"]
            if nxt in collapsible and nxt not in visited:
                cur = nxt
            else:
                break
        if len(chain) < 2:
            continue

        inv_count = sum(1 for cid in chain if nodes_by_id[cid]["logic_kind"] == "INV")
        first_in = in_edges[chain[0]][0]
        last_out = out_edges[chain[-1]][0]
        chain_id = f"C:{chain[0]}..{chain[-1]}"
        members = [
            {
                "id": cid,
                "name": nodes_by_id[cid]["name"],
                "master": nodes_by_id[cid]["master"],
                "logic_kind": nodes_by_id[cid]["logic_kind"],
                **(
                    {"x_um": nodes_by_id[cid]["x_um"], "y_um": nodes_by_id[cid]["y_um"]}
                    if "x_um" in nodes_by_id[cid]
                    else {}
                ),
            }
            for cid in chain
        ]
        parity = "odd" if (inv_count % 2 == 1) else "even"
        label = f"BUF/INV ×{len(chain)}" + (f" (INV {inv_count})" if inv_count else "")
        member_coords = [
            (m["x_um"], m["y_um"])
            for m in members
            if isinstance(m.get("x_um"), (int, float)) and isinstance(m.get("y_um"), (int, float))
        ]
        chain_node: dict[str, Any] = {
            "id": chain_id,
            "name": f"{nodes_by_id[chain[0]]['short_name']} … {nodes_by_id[chain[-1]]['short_name']}",
            "short_name": label,
            "master": f"COLLAPSED_CHAIN({len(chain)})",
            "logic_kind": "BUF_CHAIN",
            "hierarchy": nodes_by_id[chain[0]]["hierarchy"],
            "is_focus": False,
            "is_root_cause": False,
            "clocks": sorted({c for cid in chain for c in nodes_by_id[cid].get("clocks", [])}),
            "sdc_badges": [],
            "collapsed_count": len(chain),
            "inversion_parity": parity,
            "collapsed_members": members,
            "pins": [
                {
                    "name": "I",
                    "direction": "INPUT",
                    "role": "DATA_IN",
                    "net": first_in["net"],
                    "const_val": first_in["const_val"],
                    "blocked_reason": None,
                    "sdc_badges": [],
                    "driver_count": 1,
                    "fanout_count": 1,
                    "unloaded_fanin": 0,
                    "unloaded_fanout": 0,
                },
                {
                    "name": "Z",
                    "direction": "OUTPUT",
                    "role": "DATA_OUT",
                    "net": last_out["net"],
                    "const_val": last_out["const_val"],
                    "blocked_reason": None,
                    "sdc_badges": [],
                    "driver_count": 1,
                    "fanout_count": 1,
                    "unloaded_fanin": 0,
                    "unloaded_fanout": 0,
                },
            ],
            "can_expand_fanin": False,
            "can_expand_fanout": False,
        }
        if any("x_um" in nodes_by_id[cid] for cid in chain):
            if member_coords:
                chain_node["x_um"] = round(sum(c[0] for c in member_coords) / len(member_coords), 3)
                chain_node["y_um"] = round(sum(c[1] for c in member_coords) / len(member_coords), 3)
            else:
                chain_node["x_um"] = None
                chain_node["y_um"] = None
        for cid in chain:
            removed_ids.add(cid)
            new_nodes.pop(cid, None)
        new_nodes[chain_id] = chain_node
        edge_replacements.append((set(chain), first_in, last_out, chain_node))
        total_collapsed += len(chain)

    if not removed_ids:
        return nodes_by_id, edges, 0

    new_edges = [e for e in edges if e["source"] not in removed_ids and e["target"] not in removed_ids]
    for _, first_in, last_out, chain_node in edge_replacements:
        cid = chain_node["id"]
        new_edges.append(
            {
                **first_in,
                "id": f"E:{first_in['source']}:{first_in['source_pin']}->{cid}:I",
                "target": cid,
                "target_pin": "I",
            }
        )
        new_edges.append(
            {
                **last_out,
                "id": f"E:{cid}:Z->{last_out['target']}:{last_out['target_pin']}",
                "source": cid,
                "source_pin": "Z",
            }
        )
    return new_nodes, new_edges, total_collapsed


def build_ai_cone_context(
    cone: dict[str, Any],
    *,
    report_meta: dict[str, Any] | None = None,
    group_meta: dict[str, Any] | None = None,
    sample_records: list[dict[str, Any]] | None = None,
    past_cases: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a compact, strictly structured Annotated Cone JSON payload (~1-3 KB) for OA AI analysis."""
    compact_nodes = []
    for nd in cone.get("nodes", [])[:60]:
        entry: dict[str, Any] = {
            "id": nd["id"],
            "name": nd["name"],
            "kind": nd["logic_kind"],
            "master": nd["master"],
        }
        if nd.get("is_focus"):
            entry["focus"] = True
            if nd.get("focus_pin"):
                entry["focus_pin"] = nd["focus_pin"]
        if nd.get("is_root_cause"):
            entry["common_root_cause"] = True
        if nd.get("clocks"):
            entry["clocks"] = nd["clocks"]
        if nd.get("sdc_badges"):
            entry["sdc"] = [
                {"kind": b["kind"], "label": b["label"], "line": b.get("line_ref", "")}
                for b in nd["sdc_badges"]
            ]
        if nd.get("collapsed_count"):
            entry["collapsed_stages"] = nd["collapsed_count"]
            entry["parity"] = nd.get("inversion_parity")
        pin_notes = []
        for p in nd.get("pins", []):
            if p.get("blocked_reason") or p.get("const_val") is not None or p.get("sdc_badges"):
                pin_notes.append(
                    {
                        "pin": p["name"],
                        "role": p["role"],
                        "const": p.get("const_val"),
                        "blocked": p.get("blocked_reason"),
                        "sdc": [b["label"] for b in p.get("sdc_badges", [])],
                    }
                )
        if pin_notes:
            entry["annotated_pins"] = pin_notes
        compact_nodes.append(entry)

    compact_edges = [
        {
            "src": f"{e['source']}/{e['source_pin']}",
            "dst": f"{e['target']}/{e['target_pin']}",
            "net": e["net"],
            "state": e["signal_state"],
            **({"clocks": e["clocks"]} if e.get("clocks") else {}),
            **({"block_reason": e["block_reason"]} if e.get("block_reason") else {}),
        }
        for e in cone.get("edges", [])[:100]
    ]

    return {
        "gca_rule": cone.get("gca_rule", ""),
        "target": cone.get("resolved_target"),
        "common_root_cause": cone.get("common_root_cause"),
        "stats": cone.get("stats"),
        "blocking_findings": cone.get("blocking_findings", [])[:20],
        "nodes": compact_nodes,
        "edges": compact_edges,
        "exceptions": cone.get("exceptions", [])[:10],
        "clock_groups": cone.get("clock_groups", [])[:6],
        "report": report_meta or {},
        "group": group_meta or {},
        "sample_records": (sample_records or [])[:5],
        "past_confirmed_cases": (past_cases or [])[:5],
    }


def list_net_endpoints(
    graph: NetlistGraph,
    net_name: str,
    *,
    scene: dict[str, Any] | None = None,
    query: str = "",
    sort_by: Literal["distance", "name"] = "distance",
    limit: int = 80,
) -> dict[str, Any]:
    """List all drivers and loads of a net with physical coordinates and distance from primary driver."""
    rs_graph = getattr(graph, "_rs", None)
    if rs_graph is not None:
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "list_net_endpoints_rs"):
            scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene) if scene is not None else (None, None)
            return rs_mod.list_net_endpoints_rs(
                rs_graph,
                net_name,
                scene_inst_xy,
                scene_port_xy,
                query,
                sort_by,
                int(limit),
            )
    clean = net_name.strip()
    nid = graph.find_net_id(clean)
    if nid is None and clean.startswith("/"):
        nid = graph.find_net_id(clean.lstrip("/"))
    if nid is None:
        return {
            "found": False,
            "net": clean,
            "driver_count": 0,
            "load_count": 0,
            "drivers": [],
            "loads": [],
        }

    scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
    has_graph_coords = bool(graph.has_coords and len(graph.inst_x_um) == len(graph.inst_names))
    has_port_coords = bool(graph.has_coords and len(graph.port_x_um) == len(graph.port_names))

    def _ep_xy(is_port: bool, node_id: int) -> tuple[float | None, float | None]:
        if is_port:
            if has_port_coords:
                return round(float(graph.port_x_um[node_id]), 3), round(float(graph.port_y_um[node_id]), 3)
            xy = scene_port_xy.get(graph.port_names[node_id])
            return (round(float(xy[0]), 3), round(float(xy[1]), 3)) if xy else (None, None)
        if has_graph_coords:
            return round(float(graph.inst_x_um[node_id]), 3), round(float(graph.inst_y_um[node_id]), 3)
        xy = scene_inst_xy.get(graph.inst_names[node_id])
        return (round(float(xy[0]), 3), round(float(xy[1]), 3)) if xy else (None, None)

    def _serialize_ep(ep: PinEndpoint, ref_xy: tuple[float, float] | None) -> dict[str, Any]:
        x, y = _ep_xy(ep.is_port, ep.node_id)
        if ep.is_port:
            name = graph.port_names[ep.node_id]
            pdir = CODE_TO_PIN_DIR.get(int(graph.port_dirs[ep.node_id]), "UNKNOWN")
            lkind = "PORT_IN" if pdir == "INPUT" else ("PORT_OUT" if pdir == "OUTPUT" else "PORT_INOUT")
            master = lkind
            nkey = _node_key_port(ep.node_id)
        else:
            name = graph.inst_names[ep.node_id]
            lkind = graph.inst_logic_kind(ep.node_id)
            master = graph.inst_master(ep.node_id)
            nkey = _node_key_inst(ep.node_id)
        dist = None
        if ref_xy is not None and x is not None and y is not None:
            dist = round(math.hypot(x - ref_xy[0], y - ref_xy[1]), 2)
        return {
            "node_id": nkey,
            "name": name,
            "short_name": name.rsplit("/", 1)[-1],
            "pin": ep.pin_name,
            "logic_kind": lkind,
            "master": master,
            "x_um": x,
            "y_um": y,
            "dist_um": dist,
        }

    raw_drivers = graph.net_drivers(nid)
    raw_loads = graph.net_loads(nid)
    drivers_out = [_serialize_ep(ep, None) for ep in raw_drivers]
    ref_xy: tuple[float, float] | None = None
    for d in drivers_out:
        if d["x_um"] is not None and d["y_um"] is not None:
            ref_xy = (float(d["x_um"]), float(d["y_um"]))
            break

    q_low = query.strip().lower()
    loads_all: list[dict[str, Any]] = []
    for ep in raw_loads:
        if q_low:
            ep_name = graph.port_names[ep.node_id] if ep.is_port else graph.inst_names[ep.node_id]
            if q_low not in ep_name.lower() and q_low not in ep.pin_name.lower():
                lkind_chk = "port" if ep.is_port else graph.inst_logic_kind(ep.node_id).lower()
                if q_low not in lkind_chk:
                    continue
        loads_all.append(_serialize_ep(ep, ref_xy))

    if sort_by == "distance":
        loads_all.sort(key=lambda it: (it["dist_um"] is None, -(it["dist_um"] or 0.0), it["name"]))
    else:
        loads_all.sort(key=lambda it: it["name"])

    lim = max(1, min(300, int(limit)))
    return {
        "found": True,
        "net": graph.net_names[nid],
        "driver_count": len(raw_drivers),
        "load_count": len(raw_loads),
        "filtered_load_count": len(loads_all),
        "drivers": drivers_out[:32],
        "loads": loads_all[:lim],
    }


def list_instance_pins(
    graph: NetlistGraph,
    inst_name: str,
    *,
    query: str = "",
    direction: Literal["all", "INPUT", "OUTPUT", "INOUT"] = "all",
    offset: int = 0,
    limit: int = 60,
) -> dict[str, Any]:
    """Fast paginated pin search for high-pin-count Macros/SRAMs (10,000+ pins) in O(N_pins) with O(limit) fanout lookups."""
    clean = inst_name.strip()
    iid = graph.find_inst_id(clean)
    if iid is None and clean.startswith("/"):
        iid = graph.find_inst_id(clean.lstrip("/"))
    if iid is None:
        return {
            "found": False,
            "inst_name": clean,
            "node_id": None,
            "logic_kind": "UNKNOWN",
            "master": "",
            "total_pin_count": 0,
            "filtered_count": 0,
            "offset": 0,
            "limit": limit,
            "pins": [],
        }

    q_low = query.strip().lower()
    want_dir = direction if direction != "all" else None
    lim = max(1, min(200, int(limit)))
    off = max(0, int(offset))

    rs_backend = getattr(graph, "_rs", None)
    if rs_backend is not None and hasattr(rs_backend, "list_instance_pins_rs"):
        total_pins, filtered_count, rs_rows = rs_backend.list_instance_pins_rs(
            iid, query, direction, off, lim
        )
        pins_out = [
            {
                "name": pn,
                "direction": pd,
                "role": pr,
                "net": nname,
                "driver_count": int(drv_cnt),
                "fanout_count": int(fo_cnt),
            }
            for pn, pd, pr, nname, drv_cnt, fo_cnt in rs_rows
        ]
        return {
            "found": True,
            "inst_name": graph.inst_names[iid],
            "node_id": _node_key_inst(iid),
            "logic_kind": graph.inst_logic_kind(iid),
            "master": graph.inst_master(iid),
            "total_pin_count": int(total_pins),
            "filtered_count": int(filtered_count),
            "offset": off,
            "limit": lim,
            "pins": pins_out,
        }

    matched: list[tuple[str, str, str, int, str]] = []
    if rs_backend is not None:
        raw_rows = rs_backend.inst_pins_raw(iid)
        total_pins = len(raw_rows)
        for pn, pd, pr, nid in raw_rows:
            if want_dir and pd != want_dir:
                continue
            if q_low:
                if q_low in pn.lower():
                    matched.append((pn, pd, pr, nid, graph.net_names[nid]))
                else:
                    nname = graph.net_names[nid]
                    if q_low in nname.lower():
                        matched.append((pn, pd, pr, nid, nname))
            else:
                matched.append((pn, pd, pr, nid, ""))
    else:
        eps = graph.inst_pins(iid)
        total_pins = len(eps)
        for ep in eps:
            if want_dir and ep.direction != want_dir:
                continue
            if q_low:
                if q_low in ep.pin_name.lower():
                    matched.append((ep.pin_name, ep.direction, ep.role, ep.net_id, graph.net_names[ep.net_id]))
                else:
                    nname = graph.net_names[ep.net_id]
                    if q_low in nname.lower():
                        matched.append((ep.pin_name, ep.direction, ep.role, ep.net_id, nname))
            else:
                matched.append((ep.pin_name, ep.direction, ep.role, ep.net_id, ""))

    matched.sort(key=lambda r: r[0])
    filtered_count = len(matched)
    page = matched[off : off + lim]
    pins_out = [
        {
            "name": pn,
            "direction": pd,
            "role": pr,
            "net": nname or graph.net_names[nid],
            "driver_count": graph.net_driver_count(nid),
            "fanout_count": graph.net_load_count(nid),
        }
        for pn, pd, pr, nid, nname in page
    ]
    return {
        "found": True,
        "inst_name": graph.inst_names[iid],
        "node_id": _node_key_inst(iid),
        "logic_kind": graph.inst_logic_kind(iid),
        "master": graph.inst_master(iid),
        "total_pin_count": total_pins,
        "filtered_count": filtered_count,
        "offset": off,
        "limit": lim,
        "pins": pins_out,
    }
