"""Fusion-Compiler-style Data Flyline, Macro Placement Anchor, and Macro Dataflow Query Engine.

Backed natively by `RsNetlistGraph` (`_floorplan_rs`).
"""
from __future__ import annotations

from typing import Any, Literal, Sequence

from common.floorplan._rust_accel import require_rust_accel

from .netlist_pack import NetlistGraph

DEFAULT_DATA_IN_PINS = ("D", "DI", "DIN", "DA", "DB", "DINA", "DINB", "DIA", "DIB", "DATA", "DATAIN", "DATA_IN", "WD", "WDATA")
DEFAULT_DATA_OUT_PINS = ("Q", "QA", "QB", "DO", "DOUT", "DOUTA", "DOUTB", "DOA", "DOB", "DATAOUT", "DATA_OUT", "RD", "RDATA")
DEFAULT_ADDR_PINS = ("A", "AA", "AB", "RA", "WA", "AR", "AW", "ADR", "ADDR", "ADDRA", "ADDRB", "ADRA", "ADRB", "RADDR", "WADDR", "RADR", "WADR", "ADDRESS")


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
) -> dict[str, Any]:
    """Per-macro weighted placement anchors, looking through one macro-following flop stage."""
    rs_mod = require_rust_accel()
    fanin = direction == "fanin"
    patterns: list[str] | None = None
    if pins == "data":
        patterns = list(data_pins or (DEFAULT_DATA_IN_PINS if fanin else DEFAULT_DATA_OUT_PINS))
    inst_xy, port_xy = _build_scene_coord_fallback(scene) if scene is not None else (None, None)
    out = rs_mod.macro_placement_anchors_rs(
        graph._rs, list(targets), fanin, patterns, float(near_um), int(max_fanout), inst_xy, port_xy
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
) -> dict[str, Any]:
    """Macro/port dataflow links and address-bus groups; never reads a std-cell location."""
    rs_mod = require_rust_accel()
    inst_xy, port_xy = _build_scene_coord_fallback(scene)
    return rs_mod.macro_dataflow_rs(
        graph._rs,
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
    """Compute Data Flylines directly over a cached `NetlistGraph` (`DAFPNETL` v2) via Rust."""
    require_rust_accel()
    scene_inst_xy: dict[str, tuple[float, float]] | None = None
    scene_port_xy: dict[str, tuple[float, float]] | None = None
    if scene is not None:
        scene_inst_xy, scene_port_xy = _build_scene_coord_fallback(scene)
    return graph._rs.query_flylines_rs(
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
