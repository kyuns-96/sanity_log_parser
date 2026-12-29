"""GCA Schematic Cone Slicer, Common Root-Cause Finder, Endpoint Queries, and AI Subgraph Serializer.

All heavy graph traversal, constant/clock propagation, and buffer-chain collapsing run natively in
`_floorplan_rs` over `RsNetlistGraph` + `RsSdcIndex`.
"""
from __future__ import annotations

from typing import Any, Literal

from common.floorplan._rust_accel import require_rust_accel
from .flyline_query import _build_scene_coord_fallback
from .netlist_pack import NetlistGraph
from .sdc_parser import SdcIndex


def _node_key_inst(inst_id: int) -> str:
    return f"I:{inst_id}"


def find_common_root_cause(
    graph: NetlistGraph,
    sdc: SdcIndex | None,
    raw_targets: list[str],
    *,
    max_samples: int = 48,
    max_depth: int = 24,
) -> dict[str, Any] | None:
    """Given multiple violation targets from a GCA group, find the closest shared upstream bottleneck node."""
    rs_mod = require_rust_accel()
    rs_sdc = sdc._rs if sdc is not None else None
    return rs_mod.find_common_root_cause_rs(
        graph._rs,
        graph.top_module,
        rs_sdc,
        list(raw_targets),
        int(max_samples),
        int(max_depth),
    )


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
    rs_mod = require_rust_accel()
    rs_sdc = sdc._rs if sdc is not None else None
    scene_inst_xy: dict[str, tuple[float, float]] | None = None
    scene_port_xy: dict[str, tuple[float, float]] | None = None
    if include_coords and scene is not None:
        scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
    res = rs_mod.extract_cone_rs(
        graph._rs,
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
    rs_mod = require_rust_accel()
    scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene) if scene is not None else (None, None)
    return rs_mod.list_net_endpoints_rs(
        graph._rs,
        net_name,
        scene_inst_xy,
        scene_port_xy,
        query,
        sort_by,
        int(limit),
    )


def list_instance_pins(
    graph: NetlistGraph,
    inst_name: str,
    *,
    query: str = "",
    direction: Literal["all", "INPUT", "OUTPUT", "INOUT"] = "all",
    offset: int = 0,
    limit: int = 60,
) -> dict[str, Any]:
    """Fast paginated pin search for high-pin-count Macros/SRAMs via `RsNetlistGraph`."""
    require_rust_accel()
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

    lim = max(1, min(200, int(limit)))
    off = max(0, int(offset))
    total_pins, filtered_count, rs_rows = graph._rs.list_instance_pins_rs(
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
