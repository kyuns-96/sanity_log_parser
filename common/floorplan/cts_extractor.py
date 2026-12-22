"""Abstract corporate CTS extractor contract + built-in DEF (`+ USE CLOCK`) & ICC2/FC/Innovus dump extractors.

Runs strictly locally on VWP. Produces anonymized `DAFPCTS1` v1 packs containing:
- Floorplan Bounds (`DEF REGIONS`+`GROUPS` + EDA `movebound`/`exclusive`/`soft`/`fence`/`guide`)
- Clock Tree Cells (Root / BUF / INV / ICG / MUX / DIV) with depth, timing, fanout, bound ID
- Clock Sink Pins (FF / Latch / Hard Macro CLK) with depth, latency, skew, slew, bound violation flags
- FULL Clock Routing wire segments (`+ USE CLOCK` metal layers, Trunk/Branch/Leaf, NDR/Shield)

SECURITY BOUNDARY:
- Raw DEF/LEF/EDA dumps remain local on VWP and are NEVER uploaded.
- Leaf FF/std-cell instance names, library cell master names (Vth/drive), and signal net names
  are stripped during quantization into `DAFPCTS1`.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections import deque
from dataclasses import dataclass, field
import fnmatch
import gzip
import json
import multiprocessing as mp
import os
from pathlib import Path
import re
import statistics
import sys
from typing import Any, Literal, Sequence

from common.design_steps import call_with_supported_kwargs

from ._rust_accel import get_rust_accel
from .def_mbist_extractor import _split_semicolon_ranges
from .lef_parser import _iter_raw_chunks

from .cts_pack import (
    BuiltCtsPack,
    CTS_NODE_FLAG_OUT_OF_BOUND,
    CTS_NODE_FLAG_RECONVERGENT,
    CTS_NODE_FLAG_SLEW_VIOL,
    CTS_NO_BOUND,
    CTS_NO_SKEW_GROUP,
    CTS_NO_SKEW_I16,
    CTS_NO_TIMING_I32,
    CTS_ROLE_BUF,
    CTS_ROLE_DIV,
    CTS_ROLE_ICG,
    CTS_ROLE_INV,
    CTS_ROLE_LOGIC,
    CTS_ROLE_MUX,
    CTS_ROLE_NAME_TO_ID,
    CTS_ROLE_ROOT,
    CTS_ROUTE_FLAG_LEAF,
    CTS_ROUTE_FLAG_NDR,
    CTS_ROUTE_FLAG_SHIELD,
    CTS_ROUTE_FLAG_TRUNK,
    CTS_SINK_FLAG_LATCH,
    CTS_SINK_FLAG_MACRO_CLK,
    CTS_SINK_FLAG_OUT_OF_BOUND,
    CTS_SINK_FLAG_SKEW_OUTLIER,
    CTS_SINK_FLAG_SLEW_VIOL,
    CtsBoundSummary,
    CtsClockOrigin,
    CtsClockPolicyMode,
    CtsClockSet,
    CtsClockSummary,
    CtsHistogram,
    CtsMacroSink,
    CtsUnmatchedClockKind,
    CtsUnmatchedClockSummary,
    build_cts_pack_artifacts,
    quantize_coord_u16,
)
from .models import FloorplanScene, oriented_size, point_in_polygon, transform_local_point
from .pin_pack import PIN_DIR_OUTPUT, PIN_USE_CLOCK

CtsToolKind = Literal["icc2", "fc", "innovus", "def", "mixed"]
CtsRoutingMode = Literal["full", "trunk", "none"]
CtsClockPolicy = Literal["auto", "sdc_strict", "include_inferred"]

_CLK_ICG_RE = re.compile(r"(?:icg|clkgate|cglp|cg_|_cg\b|latch_?cg|cklnqd|cklh|ckg|clkg|lcb)", re.IGNORECASE)
_CLK_INV_RE = re.compile(r"(?:clkinv|ckinv|cki_|invc|clk_inv)", re.IGNORECASE)
_CLK_MUX_RE = re.compile(r"(?:clkmux|ckmux|muxc|clk_mux)", re.IGNORECASE)
_CLK_DIV_RE = re.compile(r"(?:clkdiv|ckdiv|divc|clk_div)", re.IGNORECASE)
_CLK_BUF_RE = re.compile(r"(?:clkbuf|ckbuf|ckb_|bufc|clk_buf|cts_buf|cts_inv|ckbd|cknd)", re.IGNORECASE)
_LATCH_MASTER_RE = re.compile(r"(?:latch|dlh|dll)", re.IGNORECASE)
_DIVIDER_FF_RE = re.compile(r"(?:dff|sdff|ff_|flop|dfq|sdfq|msff)", re.IGNORECASE)
_FF_MASTER_RE = re.compile(r"(?:dff|sdff|ff_|flop|latch|dlh|dll|dfq|sdfq|msff)", re.IGNORECASE)
_SCAN_CLK_RE = re.compile(
    r"(?:^|[_/-])(?:scan|test|dft|atpg|bist|mbist|jtag|tck|occ|edt|ate)(?:$|[_/-]|\d|clk|clock|mode)",
    re.IGNORECASE,
)
_PLL_MACRO_RE = re.compile(r"(?:pll|dll|cmu|clkgen|osc)", re.IGNORECASE)
_MACRO_CLK_PIN_RE = re.compile(
    r"^(?:[ABRW]?CLK\w*|CLK\w*|CK[0-9A-Z_]*|CP[0-9A-Z_]*|GCLK\w*|MECLK\w*|MCLK\w*)$",
    re.IGNORECASE,
)

_PIN_CONN_B_RE = re.compile(rb"\(\s*(\S+)\s+(\S+)(?:\s+\+\s*SYNTHESIZED)?\s*\)", re.IGNORECASE)
_NET_CLAUSE_B_RE = re.compile(
    rb"\+\s*(?:USE|ROUTED|FIXED|COVER|NOSHIELD|SHIELDNET|NONDEFAULTRULE|SOURCE|WEIGHT|PROPERTY|FIXEDBUMP|ORIGINAL|PATTERN|ESTCAP|XTALK|VPIN|SUBNET)\b",
    re.IGNORECASE,
)
_COMP_POS_B_RE = re.compile(
    rb"-\s+(\S+)\s+(\S+).*?\+\s*(?:FIXED|PLACED|COVER)\s*\(\s*([+-]?\d+)\s+([+-]?\d+)\s*\)(?:\s+(FN|FS|FE|FW|N|S|E|W)\b)?",
    re.IGNORECASE | re.DOTALL,
)
_ROUTED_B_RE = re.compile(rb"\+\s*ROUTED\b(.*?)(?=\+\s*(?:USE|NONDEFAULTRULE|SHIELDNET|SOURCE|WEIGHT|PROPERTY|FIXEDBUMP|ORIGINAL|PATTERN|ESTCAP|XTALK)\b|$)", re.IGNORECASE | re.DOTALL)
_PT_NUM_RE = re.compile(rb"\(\s*([+-]?\d+|\*)\s+([+-]?\d+|\*)(?:\s+\d+)?\s*\)")


@dataclass
class RawCtsBound:
    name: str
    bound_type: Literal["fence", "guide", "soft", "exclusive", "movebound", "region"] = "region"
    polygons: list[list[tuple[float, float]]] = field(default_factory=list)
    member_patterns: list[str] = field(default_factory=list)


@dataclass
class RawCtsNode:
    node_id: int
    parent_id: int  # -1 for root
    clock: str
    x: float
    y: float
    depth: int = 0
    role: str = "buf"  # root | buf | inv | icg | mux | div | logic
    skew_group: str = ""
    arrival_ps: float | None = None
    slew_ps: float | None = None
    fanout: int = 0
    bound: str = ""
    expected_bound: str = ""
    inst_hint: str = ""  # Local-only for bound-pattern matching; NEVER serialized into pack!
    reconvergent: bool = False
    slew_violation: bool = False
    in_net_id: int = -1  # Local-only DEF driving net index for route/branch pruning; NEVER serialized!


@dataclass
class RawCtsSink:
    parent_node_id: int
    clock: str
    x: float
    y: float
    depth: int = 0
    skew_group: str = ""
    arrival_ps: float | None = None
    skew_ps: float | None = None
    slew_ps: float | None = None
    is_macro: bool = False
    is_latch: bool = False
    macro_inst: str = ""  # Stored ONLY when is_macro=True
    pin_name: str = "CLK"
    bound: str = ""
    expected_bound: str = ""
    inst_hint: str = ""  # Sink instance name (bound-pattern matching & serialized into `sink_names` blocks)
    out_of_bound: bool = False
    slew_violation: bool = False
    in_net_id: int = -1  # Local-only DEF driving net index for route/branch pruning; NEVER serialized!


@dataclass
class RawCtsRoute:
    clock: str
    layer: str
    x0: float
    y0: float
    x1: float
    y1: float
    depth: int = 0
    width_um: float = 0.0
    is_trunk: bool = True
    is_leaf: bool = False
    is_ndr: bool = False
    is_shield: bool = False
    net_id: int = -1  # Local-only DEF net index for active-branch route pruning; NEVER serialized!
    driver_node_id: int = -1  # Local-only DEF driving node_id; NEVER serialized!


_PLACEHOLDER_PIN_TOKENS = frozenset({"", "-", "NA", "N/A", "NONE", "NULL"})


def _parse_source_pins(*raw_values: Any, source_inst: str = "") -> tuple[str, ...]:
    """Normalize single/multi clock source pin entries into a deduplicated tuple of `inst/pin` or port tokens.

    Empty values and placeholder tokens (`-`, `NA`, `NONE`, `NULL`) are dropped so virtual clocks
    with empty `sources` (e.g. `IO_*_VCLK`) yield an empty tuple `()`.
    """
    inst_clean = source_inst.strip().rstrip("/")
    if inst_clean.upper() in _PLACEHOLDER_PIN_TOKENS:
        inst_clean = ""
    out: list[str] = []
    seen: set[str] = set()

    def _push(raw_tok: str) -> None:
        tok = raw_tok.strip().strip("{}")
        if not tok or tok.upper() in _PLACEHOLDER_PIN_TOKENS:
            return
        if inst_clean and "/" not in tok.lstrip("/"):
            tok = f"{inst_clean}/{tok.lstrip('/')}"
        if tok not in seen:
            seen.add(tok)
            out.append(tok)

    for val in raw_values:
        if val is None:
            continue
        if isinstance(val, (list, tuple, set)):
            for elem in val:
                if elem is None:
                    continue
                for part in re.split(r"[\s,;]+", str(elem)):
                    _push(part)
        else:
            for part in re.split(r"[\s,;]+", str(val)):
                _push(part)

    if not out and inst_clean:
        out.append(inst_clean)
    return tuple(out)


@dataclass
class RawCtsClockMeta:
    parent_clock: str = ""
    parent_clocks: tuple[str, ...] = ()
    is_generated: bool = False
    gen_rule: str = ""
    period_ns: float | None = None
    source_pins: tuple[str, ...] = ()
    clock_origin: CtsClockOrigin = "sdc"
    is_inferred: bool = False


@dataclass
class RawCtsUnmatchedClockNet:
    """Physical/unmatched DEF `+ USE CLOCK` net diagnostic (VWP local).

    Preserves physical wiring metrics and parent clock context for DEF ports or internal
    macro/PLL/divider/topological clock nets that are NOT declared in SDC `clock_specs`,
    without promoting them into fake SDC master/generated clocks.
    """
    kind: CtsUnmatchedClockKind
    source_pin: str
    net_name: str = ""  # Local-only diagnostic; anonymized before DAFPCTS1 serialization
    source_is_public: bool = False  # True for top-level DEF port or Hard Macro inst/pin
    root_x: float = 0.0
    root_y: float = 0.0
    bbox_um: tuple[float, float, float, float] | None = None
    parent_clocks: tuple[str, ...] = ()
    net_count: int = 1
    cell_count: int = 0
    sink_count: int = 0
    macro_sink_count: int = 0
    route_seg_count: int = 0
    wirelength_um: float = 0.0
    metal_layers: tuple[str, ...] = ()
    promoted_clock: str = ""


@dataclass(slots=True)
class RawCtsClockSpec:
    """Optional SDC master/generated clock definition for exact DEF subtree splitting.

    Pass a sequence of `RawCtsClockSpec` (or dicts with the same keys) into
    `extract_cts_from_def(..., clock_specs=...)` so master clocks use SDC names and
    the DEF `+ USE CLOCK` graph is cleanly cut at each `create_generated_clock`
    source pin (`GEN_*`) to distribute downstream nodes, sinks, and routes with
    `parent_clock`, `gen_rule`, and `period_ns`.

    `source_inst` / `source_pin` / `source_pins` (`sources`) are matched locally
    against DEF `+ USE CLOCK` `inst/pin` connections (independent of cell class)
    so nested generated-clock chains hand off ownership at their exact source pins.
    Virtual clocks with empty sources (e.g. `IO_*_VCLK`) are skipped automatically.
    """
    name: str
    source_pin: str = ""
    source_inst: str = ""
    parent_clock: str = ""
    is_generated: bool = False
    gen_rule: str = ""
    period_ns: float | None = None
    source_pins: tuple[str, ...] = ()


def _coerce_clock_spec(item: RawCtsClockSpec | dict[str, Any]) -> RawCtsClockSpec | None:
    if isinstance(item, RawCtsClockSpec):
        name = item.name.strip()[:256]
        if not name:
            return None
        pins = _parse_source_pins(
            item.source_pins,
            item.source_pin,
            source_inst=item.source_inst,
        )
        if not pins:
            return None
        p_ns = item.period_ns if (item.period_ns is not None and item.period_ns > 0) else None
        p_clk = item.parent_clock.strip()[:256]
        if p_clk.upper() in _PLACEHOLDER_PIN_TOKENS:
            p_clk = ""
        return RawCtsClockSpec(
            name=name,
            source_pin=item.source_pin.strip() if item.source_pin.strip().upper() not in _PLACEHOLDER_PIN_TOKENS else pins[0],
            source_inst=item.source_inst.strip(),
            parent_clock=p_clk,
            is_generated=bool(item.is_generated or p_clk),
            gen_rule=item.gen_rule.strip()[:32],
            period_ns=p_ns,
            source_pins=pins,
        )
    if isinstance(item, dict):
        name = str(item.get("name") or "").strip()[:256]
        if not name:
            return None
        src_inst = str(item.get("source_inst") or "").strip()
        if "sources" in item:
            # Explicit `sources: []` indicates a virtual clock (e.g. IO_*_VCLK) — do not fall back to root_pin.
            pins = _parse_source_pins(item.get("sources"), source_inst=src_inst)
        elif "source_pins" in item:
            pins = _parse_source_pins(item.get("source_pins"), source_inst=src_inst)
        else:
            pins = _parse_source_pins(item.get("source_pin"), item.get("root_pin"), source_inst=src_inst)
        if not pins:
            return None
        raw_p = item.get("period_ns") if item.get("period_ns") is not None else item.get("period")
        p_ns = _float_or_none(raw_p)
        if p_ns is not None and p_ns <= 0:
            p_ns = None
        p_clk = str(item.get("parent_clock") or item.get("master_clock") or "").strip()[:256]
        if p_clk.upper() in _PLACEHOLDER_PIN_TOKENS:
            p_clk = ""
        raw_spin = str(item.get("source_pin") or "").strip()
        if raw_spin.upper() in _PLACEHOLDER_PIN_TOKENS:
            raw_spin = ""
        return RawCtsClockSpec(
            name=name,
            source_pin=raw_spin or pins[0],
            source_inst=src_inst,
            parent_clock=p_clk,
            is_generated=bool(_bool_val(item.get("is_generated")) or p_clk),
            gen_rule=str(item.get("gen_rule") or "").strip()[:32],
            period_ns=p_ns,
            source_pins=pins,
        )
    return None


def _clock_specs_from_raw(raw: RawCtsData) -> list[RawCtsClockSpec]:
    """Derive DEF subtree-splitting `RawCtsClockSpec` entries from a CTS dump / corporate `RawCtsData`.

    Skips virtual clocks with empty sources (e.g. `IO_*_VCLK`).
    """
    specs: list[RawCtsClockSpec] = []
    seen_names: list[str] = list(raw.clock_roots.keys())
    seen_set = set(seen_names)
    for cname in raw.clock_meta:
        if cname not in seen_set:
            seen_names.append(cname)
            seen_set.add(cname)

    for cname in seen_names:
        meta = raw.clock_meta.get(cname)
        root_entry = raw.clock_roots.get(cname)
        rpin = (root_entry[0] if root_entry else "").strip()
        if meta is not None and meta.source_pins:
            pins = meta.source_pins
        else:
            pins = _parse_source_pins(rpin)
        if not pins:
            continue
        p_clk = (meta.parent_clock if meta is not None else "").strip()
        if p_clk.upper() in _PLACEHOLDER_PIN_TOKENS:
            p_clk = ""
        specs.append(RawCtsClockSpec(
            name=cname,
            source_pin=pins[0],
            parent_clock=p_clk,
            is_generated=bool((meta.is_generated if meta is not None else False) or p_clk),
            gen_rule=meta.gen_rule if meta is not None else "",
            period_ns=meta.period_ns if meta is not None else None,
            source_pins=pins,
        ))
    return specs


@dataclass
class RawCtsData:
    source_tool: CtsToolKind = "def"
    corner: str = ""
    clock_roots: dict[str, tuple[str, float, float]] = field(default_factory=dict)  # clock -> (root_pin, x, y)
    clock_meta: dict[str, RawCtsClockMeta] = field(default_factory=dict)  # clock -> hierarchy/gen metadata
    bounds: list[RawCtsBound] = field(default_factory=list)
    nodes: list[RawCtsNode] = field(default_factory=list)
    sinks: list[RawCtsSink] = field(default_factory=list)
    routes: list[RawCtsRoute] = field(default_factory=list)
    clock_policy: CtsClockPolicyMode | None = None
    unmatched_clock_nets: list[RawCtsUnmatchedClockNet] = field(default_factory=list)
    unmatched_routes: list[RawCtsRoute] = field(default_factory=list)


class FloorplanCtsExtractor(ABC):
    """Abstract corporate CTS extractor for Synopsys ICC2/Fusion Compiler & Cadence Innovus (VWP local only).

    Internal VWP AI implements a subclass under `vwp/integration/company_floorplan/` and wires
    `vwp/integration/corporate_floorplan.py:create_cts_extractor()`.
    """

    def prepare(
        self,
        *,
        work_dir: Path,
        project: str,
        block: str,
        fp_ver: str,
        def_path: Path | None,
        lef_paths: list[Path],
        scene: FloorplanScene,
        design_stage: str | None = None,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
    ) -> None:
        """Optional one-time preparation before CTS extraction."""

    @abstractmethod
    def extract(
        self,
        *,
        work_dir: Path,
        project: str,
        block: str,
        fp_ver: str,
        def_path: Path | None,
        lef_paths: list[Path],
        scene: FloorplanScene,
        routing_mode: CtsRoutingMode = "full",
        design_stage: str | None = None,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
    ) -> RawCtsData | None:
        """Return extracted `RawCtsData` (bounds, clock nodes, sinks, routes), or `None` to fall back to built-in DEF/dump extraction."""


def _open_text_maybe_gz(path: Path) -> str:
    if path.name.lower().endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8-sig", errors="replace") as f:
            return f.read()
    return path.read_text(encoding="utf-8-sig", errors="replace")


def _open_bin_maybe_gz(path: Path):
    if path.name.lower().endswith(".gz"):
        return gzip.open(path, "rb")
    return path.open("rb")


def _float_or_none(val: Any) -> float | None:
    if val is None or val == "" or val == "-" or val == "NA":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _bool_val(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    return str(val).strip().lower() in ("1", "true", "yes", "y")


def parse_cts_bounds_file(path: Path) -> list[RawCtsBound]:
    """Parse extra EDA movebounds from JSON or TSV(.gz) (ICC2 `get_bounds` / Innovus `get_db regions`)."""
    text = _open_text_maybe_gz(path)
    out: list[RawCtsBound] = []
    if path.name.lower().endswith((".json", ".json.gz")):
        raw = json.loads(text)
        items = raw.get("bounds", raw) if isinstance(raw, dict) else raw
        for item in items or []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            btype = str(item.get("bound_type") or item.get("type") or "movebound").strip().lower()
            if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
                btype = "movebound"
            polys: list[list[tuple[float, float]]] = []
            for p in item.get("polygons") or []:
                pts = [(round(float(pt[0]), 4), round(float(pt[1]), 4)) for pt in p if len(pt) >= 2]
                if len(pts) >= 3:
                    polys.append(pts)
            for rect in item.get("rects") or ([] if "bbox" not in item else [item["bbox"]]):
                if len(rect) >= 4:
                    x0, y0, x1, y1 = [round(float(v), 4) for v in rect[:4]]
                    if x1 > x0 and y1 > y0:
                        polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
            if polys:
                pats = [str(p).strip() for p in (item.get("member_patterns") or item.get("patterns") or []) if str(p).strip()]
                out.append(RawCtsBound(name=name[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
        return out

    # TSV format: BOUND <name> <type> <x0,y0;x1,y1;... or x0,y0,x1,y1> [pat1,pat2]
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        cols = s.split("\t")
        if cols[0].upper() == "BOUND":
            cols = cols[1:]
        if len(cols) < 3:
            continue
        name = cols[0].strip()
        btype = cols[1].strip().lower()
        if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
            btype = "movebound"
        geom = cols[2].strip()
        polys = []
        for shape in geom.split("|"):
            shape = shape.strip()
            if ";" in shape:
                pts = []
                for pair in shape.split(";"):
                    xy = [v.strip() for v in pair.split(",") if v.strip()]
                    if len(xy) >= 2:
                        pts.append((round(float(xy[0]), 4), round(float(xy[1]), 4)))
                if len(pts) >= 3:
                    polys.append(pts)
            else:
                vals = [float(v.strip()) for v in shape.split(",") if v.strip()]
                if len(vals) >= 4:
                    x0, y0, x1, y1 = vals[:4]
                    if x1 > x0 and y1 > y0:
                        polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
        pats = [p.strip() for p in (cols[3].split(",") if len(cols) > 3 else []) if p.strip()]
        if name and polys:
            out.append(RawCtsBound(name=name[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
    return out


def _clean_opt_token(val: Any) -> str:
    s = str(val or "").strip()
    return "" if s.upper() in _PLACEHOLDER_PIN_TOKENS else s


def parse_cts_dump_file(path: Path) -> RawCtsData:
    """Parse unified lightweight CTS dump (JSON/JSON.gz or TSV/TSV.gz) from ICC2/Fusion Compiler or Innovus."""
    data = RawCtsData()
    lower = path.name.lower()

    if not lower.endswith((".json", ".json.gz")):
        rs_mod = get_rust_accel()
        if rs_mod is not None and hasattr(rs_mod, "parse_cts_tsv_dump_rs") and path.is_file():
            parsed = rs_mod.parse_cts_tsv_dump_rs(str(path))
            data.source_tool = parsed["source_tool"]  # type: ignore[assignment]
            data.corner = parsed["corner"]
            for cname, resolved_rpin, rx, ry, parent_clk, is_gen, gen_rule, p_ns, src_pins in parsed["clocks"]:
                data.clock_roots[cname] = (resolved_rpin, rx, ry)
                data.clock_meta[cname] = RawCtsClockMeta(
                    parent_clock=parent_clk,
                    is_generated=is_gen,
                    gen_rule=gen_rule,
                    period_ns=p_ns,
                    source_pins=tuple(src_pins),
                )
            for bname, btype, poly, pats in parsed["bounds"]:
                data.bounds.append(RawCtsBound(
                    name=bname,
                    bound_type=btype,  # type: ignore[arg-type]
                    polygons=[list(poly)],
                    member_patterns=list(pats),
                ))
            for nid, pid, clk, dep, role, x, y, arr, slew, fo, sg, bnd, hint, sviol in parsed["nodes"]:
                data.nodes.append(RawCtsNode(
                    node_id=nid,
                    parent_id=pid,
                    clock=clk,
                    x=x,
                    y=y,
                    depth=dep,
                    role=role,
                    skew_group=sg,
                    arrival_ps=arr,
                    slew_ps=slew,
                    fanout=fo,
                    bound=bnd,
                    inst_hint=hint,
                    slew_violation=sviol,
                ))
            for pid, clk, dep, x, y, arr, skew, slew, is_mac, is_lat, mac_inst, pin_nm, sg, bnd, hint, sviol in parsed["sinks"]:
                data.sinks.append(RawCtsSink(
                    parent_node_id=pid,
                    clock=clk,
                    x=x,
                    y=y,
                    depth=dep,
                    skew_group=sg,
                    arrival_ps=arr,
                    skew_ps=skew,
                    slew_ps=slew,
                    is_macro=is_mac,
                    is_latch=is_lat,
                    macro_inst=mac_inst,
                    pin_name=pin_nm,
                    bound=bnd,
                    inst_hint=hint,
                    slew_violation=sviol,
                ))
            for clk, lay, dep, x0, y0, x1, y1, w, is_tr, is_lf, is_ndr, is_sh in parsed["routes"]:
                data.routes.append(RawCtsRoute(
                    clock=clk,
                    layer=lay,
                    x0=x0,
                    y0=y0,
                    x1=x1,
                    y1=y1,
                    depth=dep,
                    width_um=w,
                    is_trunk=is_tr,
                    is_leaf=is_lf,
                    is_ndr=is_ndr,
                    is_shield=is_sh,
                ))
            return data

    text = _open_text_maybe_gz(path)

    if lower.endswith((".json", ".json.gz")):
        raw = json.loads(text)
        tool_raw = str(raw.get("tool") or raw.get("source_tool") or "icc2").strip().lower()
        data.source_tool = tool_raw if tool_raw in ("icc2", "fc", "innovus", "def", "mixed") else "mixed"  # type: ignore[assignment]
        data.corner = str(raw.get("corner") or raw.get("scenario") or "").strip()[:120]
        for ck in raw.get("clocks") or []:
            if isinstance(ck, dict) and ck.get("name"):
                cname = str(ck["name"]).strip()
                if not cname:
                    continue
                src_inst = str(ck.get("source_inst") or "").strip()
                if "sources" in ck:
                    src_pins = _parse_source_pins(ck.get("sources"), source_inst=src_inst)
                elif "source_pins" in ck:
                    src_pins = _parse_source_pins(ck.get("source_pins"), source_inst=src_inst)
                else:
                    src_pins = _parse_source_pins(ck.get("source_pin"), ck.get("root_pin"), source_inst=src_inst)
                raw_rpin = str(ck.get("root_pin") or "").strip()
                if raw_rpin.upper() in _PLACEHOLDER_PIN_TOKENS:
                    raw_rpin = ""
                if ("sources" in ck or "source_pins" in ck) and not src_pins:
                    # Explicit empty `sources` (e.g. IO_*_VCLK): clear placeholder root_pin so virtual clock is skipped
                    resolved_rpin = ""
                else:
                    resolved_rpin = raw_rpin or (src_pins[0] if src_pins else "")
                data.clock_roots[cname] = (
                    resolved_rpin,
                    float(ck.get("root_x") or 0.0),
                    float(ck.get("root_y") or 0.0),
                )
                parent_clk = str(ck.get("parent_clock") or ck.get("master_clock") or "").strip()
                if parent_clk.upper() in _PLACEHOLDER_PIN_TOKENS:
                    parent_clk = ""
                raw_parents = ck.get("parent_clocks") or ck.get("master_clocks")
                parent_clks_list: list[str] = []
                if parent_clk:
                    parent_clks_list.append(parent_clk[:256])
                if isinstance(raw_parents, (list, tuple)):
                    for rp in raw_parents:
                        s_rp = str(rp or "").strip()[:256]
                        if s_rp and s_rp.upper() not in _PLACEHOLDER_PIN_TOKENS and s_rp not in parent_clks_list:
                            parent_clks_list.append(s_rp)
                if not parent_clk and parent_clks_list:
                    parent_clk = parent_clks_list[0]
                is_gen = _bool_val(ck.get("is_generated")) or bool(parent_clks_list)
                gen_rule = str(ck.get("gen_rule") or "").strip()
                if not gen_rule and ck.get("divide_by"):
                    gen_rule = f"/{ck['divide_by']}"
                elif not gen_rule and ck.get("multiply_by"):
                    gen_rule = f"*{ck['multiply_by']}"
                p_ns = _float_or_none(ck.get("period_ns") if ck.get("period_ns") is not None else ck.get("period"))
                if p_ns is not None and p_ns <= 0:
                    p_ns = None
                data.clock_meta[cname] = RawCtsClockMeta(
                    parent_clock=parent_clk[:256],
                    parent_clocks=tuple(parent_clks_list),
                    is_generated=is_gen,
                    gen_rule=gen_rule[:32],
                    period_ns=p_ns,
                    source_pins=src_pins,
                )
        for b in raw.get("bounds") or []:
            if not isinstance(b, dict) or not b.get("name"):
                continue
            btype = str(b.get("bound_type") or b.get("type") or "movebound").strip().lower()
            if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
                btype = "movebound"
            polys: list[list[tuple[float, float]]] = []
            for p in b.get("polygons") or []:
                pts = [(round(float(pt[0]), 4), round(float(pt[1]), 4)) for pt in p if len(pt) >= 2]
                if len(pts) >= 3:
                    polys.append(pts)
            for rect in b.get("rects") or ([] if "bbox" not in b else [b["bbox"]]):
                if len(rect) >= 4:
                    x0, y0, x1, y1 = [round(float(v), 4) for v in rect[:4]]
                    if x1 > x0 and y1 > y0:
                        polys.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
            if polys:
                pats = [str(p).strip() for p in (b.get("member_patterns") or []) if str(p).strip()]
                data.bounds.append(RawCtsBound(name=str(b["name"])[:256], bound_type=btype, polygons=polys[:64], member_patterns=pats[:64]))  # type: ignore[arg-type]
        for nd in raw.get("nodes") or []:
            data.nodes.append(RawCtsNode(
                node_id=int(nd["id"]),
                parent_id=int(nd.get("parent_id", -1)),
                clock=str(nd["clock"]),
                x=float(nd.get("x") or 0.0),
                y=float(nd.get("y") or 0.0),
                depth=int(nd.get("depth", 0)),
                role=str(nd.get("role") or "buf").lower(),
                skew_group=_clean_opt_token(nd.get("skew_group")),
                arrival_ps=_float_or_none(nd.get("arrival_ps")),
                slew_ps=_float_or_none(nd.get("slew_ps")),
                fanout=int(nd.get("fanout", 0)),
                bound=_clean_opt_token(nd.get("bound")),
                expected_bound=_clean_opt_token(nd.get("expected_bound")),
                inst_hint=_clean_opt_token(nd.get("inst") or nd.get("inst_hint")),
                reconvergent=_bool_val(nd.get("reconvergent")),
                slew_violation=_bool_val(nd.get("slew_violation")),
            ))
        for sk in raw.get("sinks") or []:
            raw_pid = sk.get("parent_id") if sk.get("parent_id") is not None else sk.get("parent_node_id")
            raw_pin = _clean_opt_token(sk.get("pin_name") or sk.get("pin"))
            raw_hint = _clean_opt_token(
                sk.get("inst") or sk.get("inst_hint") or sk.get("pin_full_name") or sk.get("full_name")
            )
            data.sinks.append(RawCtsSink(
                parent_node_id=int(raw_pid) if raw_pid is not None else -1,
                clock=str(sk["clock"]),
                x=float(sk.get("x") or 0.0),
                y=float(sk.get("y") or 0.0),
                depth=int(sk.get("depth", 0)),
                skew_group=_clean_opt_token(sk.get("skew_group")),
                arrival_ps=_float_or_none(sk.get("arrival_ps")),
                skew_ps=_float_or_none(sk.get("skew_ps")),
                slew_ps=_float_or_none(sk.get("slew_ps")),
                is_macro=_bool_val(sk.get("is_macro")),
                is_latch=_bool_val(sk.get("is_latch")),
                macro_inst=_clean_opt_token(sk.get("macro_inst")),
                pin_name=raw_pin or "CLK",
                bound=_clean_opt_token(sk.get("bound")),
                expected_bound=_clean_opt_token(sk.get("expected_bound")),
                inst_hint=raw_hint,
                out_of_bound=_bool_val(sk.get("out_of_bound")),
                slew_violation=_bool_val(sk.get("slew_violation")),
            ))
        for rt in raw.get("routes") or []:
            data.routes.append(RawCtsRoute(
                clock=str(rt["clock"]),
                layer=str(rt["layer"]),
                x0=float(rt["x0"]),
                y0=float(rt["y0"]),
                x1=float(rt["x1"]),
                y1=float(rt["y1"]),
                depth=int(rt.get("depth", 0)),
                width_um=float(rt.get("width_um") or 0.0),
                is_trunk=_bool_val(rt.get("is_trunk", True)),
                is_leaf=_bool_val(rt.get("is_leaf", False)),
                is_ndr=_bool_val(rt.get("is_ndr", False)),
                is_shield=_bool_val(rt.get("is_shield", False)),
            ))
        return data

    # Unified TSV format (easily emitted by a ~30-line ICC2/FC or Innovus TCL script):
    #   # TOOL=icc2|fc|innovus
    #   # CORNER=ss_0p75v_125c  (or # SCENARIO=func_ss_0p75v_125c)
    #   CLOCK   <name> <root_pin> <root_x> <root_y> [parent_clock] [is_generated:0|1] [gen_rule] [period_ns] [extra_sources]
    #   BOUND   <name> <type> <x0,y0,x1,y1|poly> [pat1,pat2]
    #   NODE    <id> <parent_id> <clock> <depth> <role> <x> <y> <arrival_ps> <slew_ps> <fanout> [skew_group] [bound] [inst_hint] [slew_viol:0|1]
    #   SINK    <parent_id> <clock> <depth> <x> <y> <arrival_ps> <slew_ps> <is_macro:0|1> [macro_inst] [pin] [skew_group] [bound] [inst_hint] [skew_ps] [is_latch:0|1] [slew_viol:0|1]
    #   ROUTE   <clock> <layer> <depth> <x0> <y0> <x1> <y1> <width_um> <trunk:0|1> <leaf:0|1> [ndr:0|1] [shield:0|1]
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            m_tool = re.search(r"TOOL\s*=\s*(\S+)", s, re.IGNORECASE)
            if m_tool:
                tval = m_tool.group(1).lower()
                if tval in ("icc2", "fc", "innovus", "def", "mixed"):
                    data.source_tool = tval  # type: ignore[assignment]
            m_cor = re.search(r"CORNER\s*=\s*(\S+)", s, re.IGNORECASE)
            if m_cor:
                data.corner = m_cor.group(1)[:120]
            elif not data.corner:
                m_scn = re.search(r"SCENARIO\s*=\s*(\S+)", s, re.IGNORECASE)
                if m_scn:
                    data.corner = m_scn.group(1)[:120]
            continue
        cols = s.split("\t")
        tag = cols[0].upper()
        if tag == "CLOCK" and len(cols) >= 5:
            cname = cols[1].strip()
            if not cname:
                continue
            raw_rpin = cols[2].strip()
            if raw_rpin.upper() in _PLACEHOLDER_PIN_TOKENS:
                raw_rpin = ""
            extra_sources = cols[9].strip() if len(cols) > 9 else ""
            src_pins = _parse_source_pins(extra_sources, raw_rpin)
            resolved_rpin = src_pins[0] if src_pins else raw_rpin
            data.clock_roots[cname] = (resolved_rpin, float(cols[3]), float(cols[4]))
            parent_clk = cols[5].strip() if len(cols) > 5 and cols[5].strip().upper() not in _PLACEHOLDER_PIN_TOKENS else ""
            is_gen = (_bool_val(cols[6]) if len(cols) > 6 else False) or bool(parent_clk)
            gen_rule = cols[7].strip()[:32] if len(cols) > 7 and cols[7].strip().upper() not in _PLACEHOLDER_PIN_TOKENS else ""
            p_ns = _float_or_none(cols[8]) if len(cols) > 8 else None
            if p_ns is not None and p_ns <= 0:
                p_ns = None
            data.clock_meta[cname] = RawCtsClockMeta(
                parent_clock=parent_clk[:256],
                is_generated=is_gen,
                gen_rule=gen_rule,
                period_ns=p_ns,
                source_pins=src_pins,
            )
        elif tag == "BOUND" and len(cols) >= 4:
            btype = cols[2].lower()
            if btype not in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
                btype = "movebound"
            vals = [float(v) for v in cols[3].split(",") if v.strip()]
            if len(vals) >= 4:
                x0, y0, x1, y1 = vals[:4]
                pats = [p.strip() for p in cols[4].split(",") if p.strip()] if len(cols) > 4 else []
                data.bounds.append(RawCtsBound(
                    name=cols[1][:256],
                    bound_type=btype,  # type: ignore[arg-type]
                    polygons=[[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]],
                    member_patterns=pats[:64],
                ))
        elif tag == "NODE" and len(cols) >= 11:
            data.nodes.append(RawCtsNode(
                node_id=int(cols[1]),
                parent_id=int(cols[2]),
                clock=cols[3],
                depth=int(cols[4]),
                role=cols[5].lower(),
                x=float(cols[6]),
                y=float(cols[7]),
                arrival_ps=_float_or_none(cols[8]),
                slew_ps=_float_or_none(cols[9]),
                fanout=int(cols[10]),
                skew_group=_clean_opt_token(cols[11]) if len(cols) > 11 else "",
                bound=_clean_opt_token(cols[12]) if len(cols) > 12 else "",
                inst_hint=_clean_opt_token(cols[13]) if len(cols) > 13 else "",
                slew_violation=_bool_val(cols[14]) if len(cols) > 14 else False,
            ))
        elif tag == "SINK" and len(cols) >= 9:
            is_mac = _bool_val(cols[8])
            col_mac = _clean_opt_token(cols[9]) if len(cols) > 9 else ""
            col_pin = _clean_opt_token(cols[10]) if len(cols) > 10 else ""
            col_sg = _clean_opt_token(cols[11]) if len(cols) > 11 else ""
            col_bnd = _clean_opt_token(cols[12]) if len(cols) > 12 else ""
            col_hint = _clean_opt_token(cols[13]) if len(cols) > 13 else ""
            col_skew = _float_or_none(cols[14]) if len(cols) > 14 else None
            col_latch = _bool_val(cols[15]) if len(cols) > 15 else False
            col_sviol = _bool_val(cols[16]) if len(cols) > 16 else False
            data.sinks.append(RawCtsSink(
                parent_node_id=int(cols[1]),
                clock=cols[2],
                depth=int(cols[3]),
                x=float(cols[4]),
                y=float(cols[5]),
                arrival_ps=_float_or_none(cols[6]),
                skew_ps=col_skew,
                slew_ps=_float_or_none(cols[7]),
                is_macro=is_mac,
                is_latch=col_latch,
                macro_inst=col_mac if is_mac else "",
                pin_name=col_pin or "CLK",
                skew_group=col_sg,
                bound=col_bnd,
                inst_hint=col_hint or col_mac,
                slew_violation=col_sviol,
            ))
        elif tag == "ROUTE" and len(cols) >= 11:
            data.routes.append(RawCtsRoute(
                clock=cols[1],
                layer=cols[2],
                depth=int(cols[3]),
                x0=float(cols[4]),
                y0=float(cols[5]),
                x1=float(cols[6]),
                y1=float(cols[7]),
                width_um=float(cols[8] or 0.0),
                is_trunk=_bool_val(cols[9]),
                is_leaf=_bool_val(cols[10]),
                is_ndr=_bool_val(cols[11]) if len(cols) > 11 else False,
                is_shield=_bool_val(cols[12]) if len(cols) > 12 else False,
            ))
    return data


def _is_clk_cell_master(master: str) -> bool:
    return bool(
        _CLK_ICG_RE.search(master)
        or _CLK_BUF_RE.search(master)
        or _CLK_INV_RE.search(master)
        or _CLK_MUX_RE.search(master)
        or _CLK_DIV_RE.search(master)
    )


def _is_divider_ff_master(master: str) -> bool:
    """True for flip-flop masters that can act as sequential clock dividers (never ICG/clock-gating latches)."""
    return bool(_DIVIDER_FF_RE.search(master)) and not _is_clk_cell_master(master)


def _infer_role_from_master(master: str) -> str:
    if _CLK_ICG_RE.search(master) or _LATCH_MASTER_RE.search(master):
        return "icg"
    if _CLK_MUX_RE.search(master):
        return "mux"
    if _CLK_DIV_RE.search(master):
        return "div"
    if _CLK_INV_RE.search(master):
        return "inv"
    if _CLK_BUF_RE.search(master):
        return "buf"
    return "logic"


def _parse_def_routed_segments(stmt: bytes, dbu: float) -> list[tuple[str, float, float, float, float]]:
    """Extract (layer, x0_um, y0_um, x1_um, y1_um) wire segments from a single DEF NET statement."""
    rm = _ROUTED_B_RE.search(stmt)
    if not rm:
        return []
    body = rm.group(1)
    segs: list[tuple[str, float, float, float, float]] = []
    # Split into NEW sub-paths (first starts immediately after + ROUTED)
    subpaths = re.split(rb"\bNEW\b", body, flags=re.IGNORECASE)
    inv_dbu = 1.0 / max(dbu, 1.0)
    for sp in subpaths:
        toks = sp.lstrip()
        if not toks:
            continue
        lay_m = re.match(rb"(\S+)", toks)
        if not lay_m:
            continue
        layer = lay_m.group(1).decode("utf-8", "replace")
        pts_raw = _PT_NUM_RE.findall(toks[lay_m.end() :])
        if len(pts_raw) < 2:
            continue
        cur_x: float | None = None
        cur_y: float | None = None
        for rx, ry in pts_raw:
            nx = cur_x if rx == b"*" else int(rx) * inv_dbu
            ny = cur_y if ry == b"*" else int(ry) * inv_dbu
            if nx is None or ny is None:
                continue
            if cur_x is not None and cur_y is not None and (nx != cur_x or ny != cur_y):
                segs.append((layer, round(cur_x, 4), round(cur_y, 4), round(nx, 4), round(ny, 4)))
            cur_x, cur_y = nx, ny
    return segs


def _norm_inst_key(name: str) -> str:
    return name.replace("\\", "").strip().lstrip("/")


def _extract_def_conn_slice(st_s: bytes) -> bytes:
    """Slice a DEF NET statement to only its `( inst pin )` connection list before net-level `+` clauses."""
    m = _NET_CLAUSE_B_RE.search(st_s)
    return st_s[1 : m.start()] if m else st_s[1:]


_PREFERRED_CLK_OUT_PINS: frozenset[str] = frozenset({
    "GCLK", "GCK", "ECK", "CLKOUT", "CKOUT", "CLK_OUT", "CGOUT", "GOUT", "CLK_O",
    "Z", "ZN", "Z1", "ZN1", "Y", "Y1", "X", "X1", "Q", "QN", "OUT", "O", "O1", "CO",
})
_PREFERRED_CLK_IN_PINS: frozenset[str] = frozenset({
    "CP", "CK", "CLK", "CLKA", "CLKB", "CLKW", "CLKR", "GCLK", "CPN", "CKN", "CLKN", "G", "GN", "A", "I", "IN",
})


@dataclass(slots=True)
class _LefMasterPins:
    width: float
    height: float
    # pin_name_upper -> (overall_bbox_center_uv, distinct_shape_centers_uv)
    pins_by_up: dict[str, tuple[tuple[float, float], tuple[tuple[float, float], ...]]]
    out_pins_up: tuple[str, ...]
    clk_in_pins_up: tuple[str, ...]


def _ensure_lef_macros_with_pins(
    lef_paths: list[Path] | None,
    lef_macros: dict[str, dict[str, Any]] | None,
) -> dict[str, dict[str, Any]]:
    """Return LEF macro metadata containing pin shapes/centers without re-parsing when already present."""
    if lef_macros is not None:
        if any(
            isinstance(v, dict) and (v.get("pin_shapes") or v.get("pin_centers"))
            for v in lef_macros.values()
        ):
            return lef_macros
        if not lef_paths:
            return lef_macros
    if not lef_paths:
        return {}
    valid_paths = [p for p in lef_paths if p and p.is_file()]
    if not valid_paths:
        return lef_macros or {}
    try:
        from .def_lef_parser import parse_lef_macros

        return parse_lef_macros(valid_paths, extract_pin_shapes=True)
    except Exception:
        return lef_macros or {}


def _build_lef_pin_lookup(lef_macros: dict[str, dict[str, Any]]) -> dict[str, _LefMasterPins]:
    """Precompute local `(u, v)` pin bbox centers and per-shape port centers for every LEF master."""
    lookup: dict[str, _LefMasterPins] = {}
    for mname, info in lef_macros.items():
        if not isinstance(info, dict):
            continue
        w = float(info.get("width") or 0.0)
        h = float(info.get("height") or 0.0)
        pins_by_up: dict[str, tuple[tuple[float, float], tuple[tuple[float, float], ...]]] = {}
        out_ranked: list[tuple[int, str]] = []
        clk_in_ranked: list[tuple[int, str]] = []
        seen_out: set[str] = set()
        seen_clk_in: set[str] = set()

        for raw_pin in info.get("pin_shapes") or ():
            if len(raw_pin) < 4:
                continue
            p_str, dir_code, use_code, layer_groups = raw_pin[0], raw_pin[1], raw_pin[2], raw_pin[3]
            p_up = str(p_str).strip().upper()
            if not p_up:
                continue
            min_x = float("inf")
            min_y = float("inf")
            max_x = float("-inf")
            max_y = float("-inf")
            shape_centers: list[tuple[float, float]] = []
            seen_q: set[tuple[int, int]] = set()
            for _lname, rects, polys in layer_groups:
                for x0, y0, x1, y1 in rects:
                    if x0 < min_x:
                        min_x = x0
                    if y0 < min_y:
                        min_y = y0
                    if x1 > max_x:
                        max_x = x1
                    if y1 > max_y:
                        max_y = y1
                    if len(shape_centers) < 64:
                        cx = 0.5 * (x0 + x1)
                        cy = 0.5 * (y0 + y1)
                        qk = (int(round(cx * 100.0)), int(round(cy * 100.0)))
                        if qk not in seen_q:
                            seen_q.add(qk)
                            shape_centers.append((round(cx, 4), round(cy, 4)))
                for poly in polys:
                    if not poly:
                        continue
                    px0 = min(pt[0] for pt in poly)
                    py0 = min(pt[1] for pt in poly)
                    px1 = max(pt[0] for pt in poly)
                    py1 = max(pt[1] for pt in poly)
                    if px0 < min_x:
                        min_x = px0
                    if py0 < min_y:
                        min_y = py0
                    if px1 > max_x:
                        max_x = px1
                    if py1 > max_y:
                        max_y = py1
                    if len(shape_centers) < 64:
                        cx = 0.5 * (px0 + px1)
                        cy = 0.5 * (py0 + py1)
                        qk = (int(round(cx * 100.0)), int(round(cy * 100.0)))
                        if qk not in seen_q:
                            seen_q.add(qk)
                            shape_centers.append((round(cx, 4), round(cy, 4)))
            if min_x <= max_x and min_y <= max_y:
                overall = (round(0.5 * (min_x + max_x), 4), round(0.5 * (min_y + max_y), 4))
                pins_by_up[p_up] = (overall, tuple(shape_centers) if shape_centers else (overall,))
                if dir_code == PIN_DIR_OUTPUT and p_up not in seen_out:
                    seen_out.add(p_up)
                    out_ranked.append((0 if p_up in _PREFERRED_CLK_OUT_PINS else 1, p_up))
                elif dir_code != PIN_DIR_OUTPUT and p_up not in seen_clk_in:
                    if use_code == PIN_USE_CLOCK:
                        seen_clk_in.add(p_up)
                        clk_in_ranked.append((0, p_up))
                    elif p_up in _PREFERRED_CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(p_up):
                        seen_clk_in.add(p_up)
                        clk_in_ranked.append((1, p_up))

        raw_centers = info.get("pin_centers")
        if isinstance(raw_centers, dict):
            for p_str, cval in raw_centers.items():
                p_up = str(p_str).strip().upper()
                if not p_up or p_up in pins_by_up or len(cval) < 2:
                    continue
                uv = (round(float(cval[0]), 4), round(float(cval[1]), 4))
                pins_by_up[p_up] = (uv, (uv,))
                dir_s = str(cval[2]).upper() if len(cval) >= 3 else ""
                if dir_s == "OUTPUT" and p_up not in seen_out:
                    seen_out.add(p_up)
                    out_ranked.append((0 if p_up in _PREFERRED_CLK_OUT_PINS else 1, p_up))
                elif dir_s != "OUTPUT" and p_up not in seen_clk_in and (
                    p_up in _PREFERRED_CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(p_up)
                ):
                    seen_clk_in.add(p_up)
                    clk_in_ranked.append((1, p_up))

        out_ranked.sort(key=lambda item: (item[0], item[1]))
        clk_in_ranked.sort(key=lambda item: (item[0], item[1]))
        if w > 0.0 or h > 0.0 or pins_by_up:
            lookup[mname] = _LefMasterPins(
                width=w,
                height=h,
                pins_by_up=pins_by_up,
                out_pins_up=tuple(p for _, p in out_ranked),
                clk_in_pins_up=tuple(p for _, p in clk_in_ranked),
            )
    return lookup


class _NetSegEndpointIndex:
    """Lazy 2 um spatial hash over a clock net's routed wire segment endpoints for O(1) pin snapping."""

    __slots__ = ("_segs", "_buckets", "_built")
    _CELL = 2.0

    def __init__(self, segs: Sequence[tuple[str, float, float, float, float]]):
        self._segs = segs
        self._buckets: dict[tuple[int, int], list[tuple[float, float]]] = {}
        self._built = False

    @property
    def has_points(self) -> bool:
        return bool(self._segs)

    def _ensure_built(self) -> None:
        if self._built:
            return
        self._built = True
        inv = 1.0 / self._CELL
        buckets = self._buckets
        for _lay, x0, y0, x1, y1 in self._segs:
            k0 = (int(x0 * inv), int(y0 * inv))
            b0 = buckets.get(k0)
            if b0 is None:
                buckets[k0] = [(x0, y0)]
            else:
                b0.append((x0, y0))
            k1 = (int(x1 * inv), int(y1 * inv))
            b1 = buckets.get(k1)
            if b1 is None:
                buckets[k1] = [(x1, y1)]
            else:
                b1.append((x1, y1))

    def nearest_dist(self, x: float, y: float, max_dist_um: float) -> float:
        if not self._segs:
            return float("inf")
        self._ensure_built()
        inv = 1.0 / self._CELL
        r = max(1, int(max_dist_um * inv) + 1)
        cx = int(x * inv)
        cy = int(y * inv)
        best = float("inf")
        buckets = self._buckets
        for gx in range(cx - r, cx + r + 1):
            for gy in range(cy - r, cy + r + 1):
                pts = buckets.get((gx, gy))
                if not pts:
                    continue
                for px, py in pts:
                    d = abs(px - x) + abs(py - y)
                    if d < best:
                        best = d
        return best

    def endpoints_in_bbox(self, bx0: float, by0: float, bx1: float, by1: float, max_hits: int = 32) -> list[tuple[float, float]]:
        if not self._segs:
            return []
        self._ensure_built()
        inv = 1.0 / self._CELL
        gx0 = int(bx0 * inv) - 1
        gx1 = int(bx1 * inv) + 1
        gy0 = int(by0 * inv) - 1
        gy1 = int(by1 * inv) + 1
        # Guard against scanning huge empty areas for mega-macros
        if (gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096:
            hits: list[tuple[float, float]] = []
            for _lay, x0, y0, x1, y1 in self._segs:
                if bx0 <= x0 <= bx1 and by0 <= y0 <= by1:
                    hits.append((x0, y0))
                    if len(hits) >= max_hits:
                        return hits
                if bx0 <= x1 <= bx1 and by0 <= y1 <= by1:
                    hits.append((x1, y1))
                    if len(hits) >= max_hits:
                        return hits
            return hits
        hits = []
        buckets = self._buckets
        for gx in range(gx0, gx1 + 1):
            for gy in range(gy0, gy1 + 1):
                pts = buckets.get((gx, gy))
                if not pts:
                    continue
                for px, py in pts:
                    if bx0 <= px <= bx1 and by0 <= py <= by1:
                        hits.append((px, py))
                        if len(hits) >= max_hits:
                            return hits
        return hits


_FORK_CTS_COMP_CTX: dict[str, Any] = {}
_FORK_CTS_NETS_CTX: dict[str, Any] = {}


def _cts_can_fork() -> bool:
    return sys.platform.startswith("linux") and "fork" in mp.get_all_start_methods()


def _scan_comp_block_for_placements(
    work: bytes,
    need_std: set[bytes],
    inv_dbu: float,
    out: dict[str, tuple[float, float, str, str]],
) -> None:
    for stmt in work.split(b";"):
        st_s = stmt.lstrip()
        if len(st_s) < 6 or st_s[0] != 45:
            continue
        toks = st_s[1:].split(None, 2)
        if len(toks) < 2:
            continue
        raw_inst = toks[0]
        inst_clean = raw_inst.replace(b"\\", b"") if b"\\" in raw_inst else raw_inst
        if inst_clean not in need_std:
            continue
        pm = _COMP_POS_B_RE.search(st_s)
        if pm:
            x_um = round(int(pm.group(3)) * inv_dbu, 4)
            y_um = round(int(pm.group(4)) * inv_dbu, 4)
            orient_s = pm.group(5).decode("ascii", "replace").upper() if pm.group(5) else "N"
            raw_m = toks[1]
            master_s = (raw_m.replace(b"\\", b"") if b"\\" in raw_m else raw_m).decode("utf-8", "replace")
            out[inst_clean.decode("utf-8", "replace")] = (x_um, y_um, master_s, orient_s)


def _fork_scan_comp_range_worker(rng: tuple[int, int]) -> dict[str, tuple[float, float, str, str]]:
    start_off, end_off = rng
    ctx = _FORK_CTS_COMP_CTX
    def_path: Path = ctx["def_path"]
    need_std: set[bytes] = ctx["need_std"]
    inv_dbu: float = ctx["inv_dbu"]
    out: dict[str, tuple[float, float, str, str]] = {}
    buf = bytearray()
    with def_path.open("rb") as f:
        f.seek(start_off)
        rem = end_off - start_off
        while rem > 0:
            chunk = f.read(8 * 1024 * 1024 if rem > 8 * 1024 * 1024 else rem)
            if not chunk:
                break
            rem -= len(chunk)
            buf.extend(chunk)
            ls = buf.rfind(b";")
            if ls >= 0:
                work = bytes(buf[: ls + 1])
                del buf[: ls + 1]
                _scan_comp_block_for_placements(work, need_std, inv_dbu, out)
                if len(out) >= len(need_std):
                    return out
        if buf:
            _scan_comp_block_for_placements(bytes(buf), need_std, inv_dbu, out)
    return out


def _scan_def_component_placements(
    def_path: Path,
    need_std: set[bytes],
    dbu: float,
    *,
    comp_ranges: Sequence[tuple[int, int]] | None = None,
    workers: int | None = None,
) -> dict[str, tuple[float, float, str, str]]:
    """Stream DEF `COMPONENTS` to extract `(llx_um, lly_um, master, orient)` ONLY for `need_std`."""
    out: dict[str, tuple[float, float, str, str]] = {}
    if not need_std or not def_path.is_file():
        return out
    inv_dbu = 1.0 / max(dbu, 1.0)
    is_gz = def_path.name.lower().endswith(".gz")
    eff_workers = min(workers or (os.cpu_count() or 1), 16)

    rs_mod = get_rust_accel()
    if rs_mod is not None and (comp_ranges or is_gz):
        return rs_mod.scan_def_components_for_cts_rs(
            str(def_path),
            list(comp_ranges or ()),
            list(need_std),
            float(dbu),
            eff_workers,
        )

    if not is_gz and comp_ranges:
        total_bytes = sum(max(0, e - s) for s, e in comp_ranges)
        if eff_workers >= 2 and total_bytes >= 2 * 1024 * 1024 and _cts_can_fork():
            sub_ranges = _split_semicolon_ranges(
                def_path,
                list(comp_ranges),
                eff_workers,
                min_slice_bytes=max(1024 * 1024, total_bytes // (eff_workers * 2)),
            )
            if len(sub_ranges) >= 2:
                _FORK_CTS_COMP_CTX.clear()
                _FORK_CTS_COMP_CTX.update(def_path=def_path, need_std=need_std, inv_dbu=inv_dbu)
                try:
                    with mp.get_context("fork").Pool(processes=min(eff_workers, len(sub_ranges))) as pool:
                        parts = pool.map(_fork_scan_comp_range_worker, sub_ranges)
                finally:
                    _FORK_CTS_COMP_CTX.clear()
                for part in parts:
                    out.update(part)
                return out
        _FORK_CTS_COMP_CTX.clear()
        _FORK_CTS_COMP_CTX.update(def_path=def_path, need_std=need_std, inv_dbu=inv_dbu)
        try:
            for rng in comp_ranges:
                out.update(_fork_scan_comp_range_worker(rng))
                if len(out) >= len(need_std):
                    break
        finally:
            _FORK_CTS_COMP_CTX.clear()
        return out

    in_comp = False
    cbuf = bytearray()
    for chunk in _iter_raw_chunks(def_path, 8 * 1024 * 1024):
        if not in_comp:
            scan = bytes(cbuf[-64:]) + chunk
            ms = re.search(rb"(?im)^[ \t]*COMPONENTS\b[^;]*;", scan)
            if ms:
                in_comp = True
                cbuf = bytearray(scan[ms.end() :])
            else:
                cbuf = bytearray(scan[-64:])
                continue
        else:
            cbuf.extend(chunk)
        me = re.search(rb"(?im)^[ \t]*END[ \t]+COMPONENTS\b", cbuf)
        if me:
            work = bytes(cbuf[: me.start()])
            in_comp = False
        else:
            ls = cbuf.rfind(b";")
            if ls < 0:
                continue
            work = bytes(cbuf[: ls + 1])
            del cbuf[: ls + 1]
        _scan_comp_block_for_placements(work, need_std, inv_dbu, out)
        if not in_comp or len(out) >= len(need_std):
            break
    return out


def _fork_scan_clock_nets_range_worker(rng: tuple[int, int]) -> list[bytes]:
    start_off, end_off = rng
    def_path: Path = _FORK_CTS_NETS_CTX["def_path"]
    stmts_out: list[bytes] = []
    buf = bytearray()
    with def_path.open("rb") as f:
        f.seek(start_off)
        rem = end_off - start_off
        while rem > 0:
            chunk = f.read(8 * 1024 * 1024 if rem > 8 * 1024 * 1024 else rem)
            if not chunk:
                break
            rem -= len(chunk)
            buf.extend(chunk)
            ls = buf.rfind(b";")
            if ls >= 0:
                work = bytes(buf[: ls + 1])
                del buf[: ls + 1]
                if b"CLOCK" in work or b"clock" in work:
                    for stmt in work.split(b";"):
                        if (b"CLOCK" in stmt or b"clock" in stmt) and re.search(rb"\+\s*USE\s+CLOCK\b", stmt, re.IGNORECASE):
                            stmts_out.append(stmt)
        if buf and (b"CLOCK" in buf or b"clock" in buf):
            for stmt in bytes(buf).split(b";"):
                if (b"CLOCK" in stmt or b"clock" in stmt) and re.search(rb"\+\s*USE\s+CLOCK\b", stmt, re.IGNORECASE):
                    stmts_out.append(stmt)
    return stmts_out


def _resolve_pin_world_xy(
    inst: str,
    pin: str,
    *,
    inst_info: dict[str, tuple[float, float, str, str]],
    macro_size_map: dict[str, tuple[float, float]],
    lef_pin_lookup: dict[str, _LefMasterPins],
    net_ep_index: _NetSegEndpointIndex | None = None,
    want_dir: Literal["in", "out", "any"] = "any",
    fallback_xy: tuple[float, float] = (0.0, 0.0),
    require_pin_match: bool = False,
) -> tuple[float, float] | None:
    """Resolve an instance's physical `(inst, pin)` world coordinate in CAD microns.

    Priority:
      1) Exact LEF pin center transformed by DEF 8-way orient (multi-port disambiguated via routed wire endpoints).
      2) Routed clock-net wire endpoint landing inside the instance's oriented bbox (snapped to nearest LEF pin if close).
      3) Canonical LEF clock-input / output pin for the master when `pin` is omitted or aliased.
      4) Oriented cell/macro center (only when `require_pin_match=False`), else raw placement origin.
    """
    info = inst_info.get(inst)
    if info is None:
        info = inst_info.get(_norm_inst_key(inst))
    if info is None:
        return None if require_pin_match else fallback_xy

    llx, lly, master, orient = info
    m_pins = lef_pin_lookup.get(master)
    if m_pins is not None and m_pins.width > 0.0 and m_pins.height > 0.0:
        w, h = m_pins.width, m_pins.height
    else:
        msz = macro_size_map.get(inst) or macro_size_map.get(_norm_inst_key(inst))
        w, h = msz if msz is not None else (0.0, 0.0)

    pin_up = (pin or "").strip().upper()
    if m_pins is not None and pin_up and pin_up in m_pins.pins_by_up:
        overall_uv, shape_uvs = m_pins.pins_by_up[pin_up]
        if len(shape_uvs) > 1 and net_ep_index is not None and net_ep_index.has_points:
            best_xy: tuple[float, float] | None = None
            best_d = 1.0001
            for su, sv in shape_uvs:
                wx, wy = transform_local_point(su, sv, w, h, orient, llx, lly)
                d = net_ep_index.nearest_dist(wx, wy, 1.0)
                if d < best_d:
                    best_d = d
                    best_xy = (wx, wy)
            if best_xy is not None:
                return best_xy
        return transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)

    if w > 0.0 and h > 0.0 and net_ep_index is not None and net_ep_index.has_points:
        ow, oh = oriented_size(w, h, orient)
        hits = net_ep_index.endpoints_in_bbox(llx - 0.1, lly - 0.1, llx + ow + 0.1, lly + oh + 0.1)
        if hits:
            if m_pins is not None and m_pins.pins_by_up:
                best_pin_xy: tuple[float, float] | None = None
                best_pin_d = 0.5001
                for overall_uv, _ in m_pins.pins_by_up.values():
                    wx, wy = transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)
                    for hx, hy in hits:
                        d = abs(wx - hx) + abs(wy - hy)
                        if d < best_pin_d:
                            best_pin_d = d
                            best_pin_xy = (wx, wy)
                if best_pin_xy is not None:
                    return best_pin_xy
            cx = llx + ow * 0.5
            cy = lly + oh * 0.5
            hx, hy = min(hits, key=lambda pt: abs(pt[0] - cx) + abs(pt[1] - cy))
            return (round(hx, 4), round(hy, 4))

    if m_pins is not None:
        cand_pin = ""
        if want_dir == "out" and m_pins.out_pins_up:
            cand_pin = m_pins.out_pins_up[0]
        elif want_dir == "in" and m_pins.clk_in_pins_up:
            cand_pin = m_pins.clk_in_pins_up[0]
        elif want_dir == "any":
            if m_pins.clk_in_pins_up:
                cand_pin = m_pins.clk_in_pins_up[0]
            elif m_pins.out_pins_up:
                cand_pin = m_pins.out_pins_up[0]
        if cand_pin and cand_pin in m_pins.pins_by_up:
            overall_uv = m_pins.pins_by_up[cand_pin][0]
            return transform_local_point(overall_uv[0], overall_uv[1], w, h, orient, llx, lly)

    if require_pin_match:
        return None
    if w > 0.0 and h > 0.0:
        ow, oh = oriented_size(w, h, orient)
        return (round(llx + ow * 0.5, 4), round(lly + oh * 0.5, 4))
    return (llx, lly)


def extract_cts_from_def(
    def_path: Path,
    scene: FloorplanScene,
    *,
    routing_mode: CtsRoutingMode = "full",
    lef_paths: list[Path] | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    clock_specs: Sequence[RawCtsClockSpec | dict[str, Any]] | None = None,
    clock_policy: CtsClockPolicy = "auto",
    def_section_index: Any | None = None,
    pre_extracted_clock_net_stmts: Sequence[bytes] | None = None,
    workers: int | None = None,
) -> RawCtsData | None:
    """Fast local DEF extractor for `+ USE CLOCK` nets (routing geometry + BFS topological clock tree depth).

    When `clock_specs` (SDC `create_clock` / `create_generated_clock` definitions) are supplied,
    master clocks adopt SDC names/periods and the DEF clock graph is cut at each generated clock's
    source pin so downstream nodes, sinks, and routed segments are partitioned cleanly into each
    generated clock with `parent_clock`, `gen_rule`, and `period_ns`.

    Clock policy (`clock_policy`):
    - `"auto"` (default): resolves to `"sdc_strict"` whenever `clock_specs` is supplied, and `"def_infer"`
      in pure DEF-only runs without SDC specs.
    - `"sdc_strict"`: ONLY clocks declared in `clock_specs` become master/generated clocks. Unmatched
      DEF `+ USE CLOCK` ports and non-SDC internal macro/PLL/divider/topological nets are never promoted
      to clocks; their physical wiring and counts are preserved in `unmatched_clock_nets` / `unmatched_routes`.
    - `"include_inferred"`: preserves SDC clocks (`clock_origin="sdc"`) AND opts in to exposing unmatched
      DEF ports and non-SDC internal macro/PLL/divider/topological nets in a separate inferred clock tier
      (`clock_origin="inferred_*"`, `is_generated=False`, never mislabeled as SDC generated clocks).
    """
    if not def_path.is_file():
        return None

    dbu = float(scene.stats.get("dbu") or 1000.0)
    resolved_lef_macros = _ensure_lef_macros_with_pins(lef_paths, lef_macros)
    lef_out_pins_by_master: dict[str, set[str]] = {}
    for mname, info in resolved_lef_macros.items():
        raw_outs = info.get("output_pins") if isinstance(info, dict) else getattr(info, "output_pins", None)
        if raw_outs:
            lef_out_pins_by_master[mname] = {str(p).upper() for p in raw_outs}
    lef_pin_lookup = _build_lef_pin_lookup(resolved_lef_macros)

    # Pass 1: collect `+ USE CLOCK` statements (reuse pre-extracted statements from net_route pass when available)
    clock_nets: list[tuple[str, list[tuple[str, str]], list[tuple[str, float, float, float, float]], bool, bool]] = []
    referenced_insts: set[bytes] = set()

    def _consume_clock_stmt(stmt: bytes) -> None:
        st_s = stmt.lstrip()
        if not st_s.startswith(b"-"):
            return
        parts = st_s[1:].split(None, 1)
        if not parts:
            return
        net_name = parts[0].decode("utf-8", "replace").replace("\\/", "/")
        conn_slice = _extract_def_conn_slice(st_s)
        conns: list[tuple[str, str]] = []
        for inst_b, pin_b in _PIN_CONN_B_RE.findall(conn_slice):
            inst_clean = inst_b.replace(b"\\", b"") if b"\\" in inst_b else inst_b
            pin_clean = pin_b.replace(b"\\", b"") if b"\\" in pin_b else pin_b
            if inst_clean != b"PIN":
                referenced_insts.add(inst_clean)
            conns.append((inst_clean.decode("utf-8", "replace"), pin_clean.decode("utf-8", "replace")))
        stmt_u = stmt.upper()
        is_ndr = b"NONDEFAULTRULE" in stmt_u
        is_shield = b"SHIELDNET" in stmt_u
        segs = _parse_def_routed_segments(stmt, dbu) if routing_mode != "none" else []
        clock_nets.append((net_name, conns, segs, is_ndr, is_shield))

    comp_ranges = getattr(def_section_index, "comp_ranges", None) if def_section_index is not None else None
    net_ranges = getattr(def_section_index, "net_ranges", None) if def_section_index is not None else None
    is_gz = def_path.name.lower().endswith(".gz")
    eff_workers = min(workers or (os.cpu_count() or 1), 16)

    def _consume_clock_stmts_batch(stmts_batch: list[bytes]) -> None:
        if not stmts_batch:
            return
        rs_m = get_rust_accel()
        if rs_m is not None and hasattr(rs_m, "parse_cts_clock_stmts_rs"):
            parsed = rs_m.parse_cts_clock_stmts_rs(
                stmts_batch,
                float(dbu),
                routing_mode != "none",
                eff_workers,
            )
            for net_name, conns, segs, is_ndr, is_shield, ref_insts in parsed:
                for ri in ref_insts:
                    referenced_insts.add(bytes(ri))
                clock_nets.append((net_name, conns, segs, is_ndr, is_shield))
            return
        for st in stmts_batch:
            _consume_clock_stmt(st)

    if pre_extracted_clock_net_stmts is not None:
        _consume_clock_stmts_batch(list(pre_extracted_clock_net_stmts))
    elif get_rust_accel() is not None and (net_ranges or is_gz):
        rs_stmts = get_rust_accel().scan_def_clock_nets_rs(
            str(def_path),
            list(net_ranges or ()),
            eff_workers,
        )
        _consume_clock_stmts_batch(list(rs_stmts))
    elif not is_gz and net_ranges and eff_workers >= 2 and _cts_can_fork():
        total_net_bytes = sum(max(0, e - s) for s, e in net_ranges)
        sub_ranges = _split_semicolon_ranges(
            def_path,
            list(net_ranges),
            eff_workers,
            min_slice_bytes=max(1024 * 1024, total_net_bytes // (eff_workers * 2)),
        )
        _FORK_CTS_NETS_CTX.clear()
        _FORK_CTS_NETS_CTX["def_path"] = def_path
        try:
            with mp.get_context("fork").Pool(processes=min(eff_workers, len(sub_ranges))) as pool:
                stmt_parts = pool.map(_fork_scan_clock_nets_range_worker, sub_ranges)
        finally:
            _FORK_CTS_NETS_CTX.clear()
        for part_stmts in stmt_parts:
            for stmt in part_stmts:
                _consume_clock_stmt(stmt)
    else:
        in_nets = False
        buf = bytearray()
        for chunk in _iter_raw_chunks(def_path, 8 * 1024 * 1024):
            if not in_nets:
                scan = bytes(buf[-64:]) + chunk
                m_start = re.search(rb"(?im)^[ \t]*NETS\b[^;]*;", scan)
                if m_start:
                    in_nets = True
                    buf = bytearray(scan[m_start.end() :])
                else:
                    buf = bytearray(scan[-64:])
                    continue
            else:
                buf.extend(chunk)

            m_end = re.search(rb"(?im)^[ \t]*END[ \t]+NETS\b", buf)
            if m_end:
                work = bytes(buf[: m_end.start()])
                in_nets = False
            else:
                last_semi = buf.rfind(b";")
                if last_semi < 0:
                    continue
                work = bytes(buf[: last_semi + 1])
                del buf[: last_semi + 1]

            if b"CLOCK" not in work and b"clock" not in work:
                if not in_nets:
                    break
                continue

            for stmt in work.split(b";"):
                if b"CLOCK" not in stmt and b"clock" not in stmt:
                    continue
                if not re.search(rb"\+\s*USE\s+CLOCK\b", stmt, re.IGNORECASE):
                    continue
                _consume_clock_stmt(stmt)

            if not in_nets:
                break

    if not clock_nets:
        return None

    # Pass 2: lightweight lookup of `(llx, lly, master, orient)` ONLY for `referenced_insts` in COMPONENTS
    inst_info: dict[str, tuple[float, float, str, str]] = {}
    macro_map = {m.inst_name: m for m in scene.macros}
    macro_norm_map = {_norm_inst_key(m.inst_name): m for m in scene.macros}
    macro_size_map: dict[str, tuple[float, float]] = {}
    pin_map = {p.name: (p.x, p.y) for p in scene.pins}
    for m in scene.macros:
        m_tuple = (round(m.llx, 4), round(m.lly, 4), m.master, m.orient)
        inst_info[m.inst_name] = m_tuple
        norm_m = _norm_inst_key(m.inst_name)
        inst_info.setdefault(norm_m, m_tuple)
        macro_size_map[m.inst_name] = (m.width, m.height)
        macro_size_map.setdefault(norm_m, (m.width, m.height))

    need_std = {
        ib for ib in referenced_insts
        if (s_ib := ib.decode("utf-8", "replace")) not in inst_info and _norm_inst_key(s_ib) not in inst_info
    }
    if need_std:
        inst_info.update(
            _scan_def_component_placements(
                def_path,
                need_std,
                dbu,
                comp_ranges=comp_ranges,
                workers=workers,
            )
        )

    net_ep_cache: dict[int, _NetSegEndpointIndex] = {}

    def _get_net_ep_index(net_idx: int) -> _NetSegEndpointIndex:
        idx_obj = net_ep_cache.get(net_idx)
        if idx_obj is None:
            idx_obj = _NetSegEndpointIndex(clock_nets[net_idx][2])
            net_ep_cache[net_idx] = idx_obj
        return idx_obj

    def _pin_xy(
        inst: str,
        pin: str,
        *,
        net_idx: int | None = None,
        net_ep_index: _NetSegEndpointIndex | None = None,
        want_dir: Literal["in", "out", "any"] = "any",
        fallback_xy: tuple[float, float] = (0.0, 0.0),
    ) -> tuple[float, float]:
        ep = net_ep_index if net_ep_index is not None else (_get_net_ep_index(net_idx) if net_idx is not None else None)
        res = _resolve_pin_world_xy(
            inst,
            pin,
            inst_info=inst_info,
            macro_size_map=macro_size_map,
            lef_pin_lookup=lef_pin_lookup,
            net_ep_index=ep,
            want_dir=want_dir,
            fallback_xy=fallback_xy,
            require_pin_match=False,
        )
        return res if res is not None else fallback_xy

    # Build directed clock graph from DEF clock nets (output pins drive input pins)
    _OUT_PINS = {
        "Y", "Y1", "Z", "Z1", "ZN", "ZN1", "X", "X1", "Q", "QN",
        "GCLK", "GCK", "ECK", "OUT", "O", "O1", "CLKOUT", "CKOUT",
        "CLK_OUT", "CGOUT", "GOUT", "CLK_O", "CO",
    }
    _MACRO_OUT_PINS = {"CLKOUT", "CKOUT", "CLK_OUT", "GCLK_OUT", "OUT", "CLK_O"}
    _CLK_IN_PINS = {"CP", "CK", "CLK", "CLKA", "CLKB", "CLKW", "CLKR", "GCLK", "A", "I", "IN"}
    _LIKELY_IN_PINS = {
        "CP", "CK", "CLK", "CLKA", "CLKB", "CLKW", "CLKR",
        "A", "A0", "A1", "A2", "B", "B0", "B1", "B2",
        "I", "I0", "I1", "I2", "IN", "IN0", "IN1",
        "D", "D0", "D1", "E", "EN", "SE", "TE", "S", "S0", "S1",
        "CLKIN", "CKIN", "CLK_IN", "REFCLK", "REF_CLK",
    }

    def _resolve_macro(inst_name: str):
        m = macro_map.get(inst_name)
        if m is not None:
            return m
        return macro_norm_map.get(_norm_inst_key(inst_name))

    parsed_specs: list[RawCtsClockSpec] = []
    spec_source_pin_pairs: set[tuple[str, str]] = set()
    spec_source_pin_pairs_ci: set[tuple[str, str]] = set()
    if clock_specs:
        for raw_sp in clock_specs:
            sp = _coerce_clock_spec(raw_sp)
            if sp is None:
                continue
            parsed_specs.append(sp)
            for raw_tok in sp.source_pins:
                norm_tok = _norm_inst_key(raw_tok)
                if "/" in norm_tok:
                    s_inst, s_pin = norm_tok.rsplit("/", 1)
                    if s_inst and s_pin:
                        p_up = s_pin.upper()
                        spec_source_pin_pairs.add((s_inst, p_up))
                        spec_source_pin_pairs_ci.add((s_inst.lower(), p_up))

    def _is_intrinsic_driver_pin(inst: str, pin: str) -> bool:
        p_up = pin.upper()
        master = inst_info.get(inst, (0.0, 0.0, ""))[2]
        lef_outs = lef_out_pins_by_master.get(master)
        if lef_outs is not None:
            return p_up in lef_outs
        if _resolve_macro(inst) is not None:
            return p_up in _MACRO_OUT_PINS
        return p_up in _OUT_PINS

    def _is_spec_driver_candidate(inst: str, pin: str, has_other_intrinsic_drv: bool) -> bool:
        p_up = pin.upper()
        norm_i = _norm_inst_key(inst)
        if (norm_i, p_up) not in spec_source_pin_pairs and (norm_i.lower(), p_up) not in spec_source_pin_pairs_ci:
            return False
        master = inst_info.get(inst, (0.0, 0.0, ""))[2]
        lef_outs = lef_out_pins_by_master.get(master)
        if lef_outs is not None:
            return p_up in lef_outs
        if has_other_intrinsic_drv and not _is_intrinsic_driver_pin(inst, pin):
            # Do not invert net direction when an SDC source points to a load/input pin on an already-driven net
            if p_up in _LIKELY_IN_PINS or _MACRO_CLK_PIN_RE.match(pin):
                return False
        return True

    def _is_driver_pin(inst: str, pin: str) -> bool:
        if _is_intrinsic_driver_pin(inst, pin):
            return True
        if spec_source_pin_pairs:
            return _is_spec_driver_candidate(inst, pin, has_other_intrinsic_drv=False)
        return False

    resolved_policy: CtsClockPolicyMode
    if clock_policy == "sdc_strict":
        resolved_policy = "sdc_strict"
    elif clock_policy == "include_inferred":
        resolved_policy = "include_inferred"
    else:
        resolved_policy = "sdc_strict" if bool(clock_specs) else "def_infer"

    data = RawCtsData(source_tool="def", clock_policy=resolved_policy)
    next_node_id = 1
    inst_to_node_id: dict[tuple[str, str], int] = {}
    clk_nodes_by_inst: dict[str, list[tuple[str, int, int]]] = {}
    leaf_clk_cells_by_inst: dict[str, list[tuple[str, int, int, float, float, str]]] = {}
    root_port_nodes: dict[str, tuple[str, int]] = {}
    seen_clk_sink_pins: set[tuple[str, str, str]] = set()

    def _run_missing_sram_recovery() -> None:
        nonlocal next_node_id
        seen_macro_insts = {sk.macro_inst for sk in data.sinks if sk.is_macro and sk.macro_inst}
        missing_srams = [m for m in scene.macros if m.kind == "sram" and m.inst_name not in seen_macro_insts]
        if not (missing_srams and (clk_nodes_by_inst or leaf_clk_cells_by_inst or root_port_nodes) and len(missing_srams) <= 4000):
            return
        missing_norm_to_macro = {_norm_inst_key(m.inst_name): m for m in missing_srams}
        leaf_tokens_list = [
            m.inst_name.rsplit("/", 1)[-1].split("[", 1)[0].encode("utf-8", "ignore")
            for m in missing_srams
        ]
        leaf_tokens = set(leaf_tokens_list) if all(len(tok) >= 2 for tok in leaf_tokens_list) else set()
        promoted_leaf_insts: set[tuple[str, str]] = set()

        def _process_candidate_net(pairs_str: list[tuple[str, str]], sram_net_segs: list[tuple[str, float, float, float, float]]) -> None:
            nonlocal next_node_id
            sram_hits: list[tuple[Any, str]] = []
            clk_parents: list[tuple[str, int, int]] = []
            leaf_candidates: list[tuple[str, str]] = []
            for inst_s, pin_s in pairs_str:
                if inst_s == "PIN":
                    rp = root_port_nodes.get(pin_s)
                    if rp is not None:
                        clk_parents.append((rp[0], rp[1], 0))
                    continue
                sm = missing_norm_to_macro.get(_norm_inst_key(inst_s))
                if sm is not None and _MACRO_CLK_PIN_RE.match(pin_s):
                    sram_hits.append((sm, pin_s))
                elif inst_s in clk_nodes_by_inst and _is_driver_pin(inst_s, pin_s):
                    clk_parents.extend(clk_nodes_by_inst[inst_s])
                elif inst_s in leaf_clk_cells_by_inst and _is_driver_pin(inst_s, pin_s):
                    leaf_candidates.append((inst_s, pin_s))
            if not sram_hits:
                return
            sram_ep_idx = _NetSegEndpointIndex(sram_net_segs) if sram_net_segs else None
            for inst_s, leaf_drv_pin in leaf_candidates:
                for c_name, p_nid, c_dep, c_x, c_y, c_master in leaf_clk_cells_by_inst[inst_s]:
                    k_node = (c_name, inst_s)
                    nid = inst_to_node_id.get(k_node)
                    if nid is None:
                        nid = next_node_id
                        next_node_id += 1
                        inst_to_node_id[k_node] = nid
                        clk_nodes_by_inst.setdefault(inst_s, []).append((c_name, nid, c_dep))
                        lx, ly = _pin_xy(
                            inst_s,
                            leaf_drv_pin,
                            net_ep_index=sram_ep_idx,
                            want_dir="out",
                            fallback_xy=(c_x, c_y),
                        )
                        data.nodes.append(RawCtsNode(
                            node_id=nid,
                            parent_id=p_nid,
                            clock=c_name,
                            x=lx,
                            y=ly,
                            depth=c_dep,
                            role=_infer_role_from_master(c_master),
                            fanout=len(sram_hits),
                            inst_hint=inst_s,
                        ))
                        promoted_leaf_insts.add(k_node)
                    clk_parents.append((c_name, nid, c_dep))
            if not clk_parents:
                return
            for clk_name, parent_nid, p_depth in clk_parents:
                for sm, pin_s in sram_hits:
                    dedup_k = (clk_name, sm.inst_name, pin_s.upper())
                    if dedup_k in seen_clk_sink_pins:
                        continue
                    seen_clk_sink_pins.add(dedup_k)
                    mx, my = _pin_xy(
                        sm.inst_name,
                        pin_s,
                        net_ep_index=sram_ep_idx,
                        want_dir="in",
                    )
                    data.sinks.append(RawCtsSink(
                        parent_node_id=parent_nid,
                        clock=clk_name,
                        x=mx,
                        y=my,
                        depth=min(255, p_depth + 1),
                        is_macro=True,
                        is_latch=False,
                        macro_inst=sm.inst_name,
                        pin_name=pin_s,
                        inst_hint=sm.inst_name,
                    ))

        rs_sr = get_rust_accel()
        if rs_sr is not None and hasattr(rs_sr, "scan_def_sram_recovery_nets_rs") and (net_ranges or is_gz):
            rs_hits = rs_sr.scan_def_sram_recovery_nets_rs(
                str(def_path),
                list(net_ranges or ()),
                list(missing_norm_to_macro.keys()),
                list(leaf_tokens),
                float(dbu),
                routing_mode != "none",
                eff_workers,
            )
            for pairs_str, sram_net_segs in rs_hits:
                _process_candidate_net(pairs_str, sram_net_segs)
        else:
            in_nets_s2 = False
            buf2 = bytearray()
            with _open_bin_maybe_gz(def_path) as f:
                while True:
                    chunk = f.read(8 * 1024 * 1024)
                    if not chunk:
                        break
                    if not in_nets_s2:
                        scan = bytes(buf2[-64:]) + chunk
                        m_start = re.search(rb"(?im)^[ \t]*NETS\b[^;]*;", scan)
                        if m_start:
                            in_nets_s2 = True
                            buf2 = bytearray(scan[m_start.end() :])
                        else:
                            buf2 = bytearray(scan[-64:])
                            continue
                    else:
                        buf2.extend(chunk)
                    m_end = re.search(rb"(?im)^[ \t]*END[ \t]+NETS\b", buf2)
                    if m_end:
                        work = bytes(buf2[: m_end.start()])
                        in_nets_s2 = False
                    else:
                        ls = buf2.rfind(b";")
                        if ls < 0:
                            continue
                        work = bytes(buf2[: ls + 1])
                        del buf2[: ls + 1]
                    if leaf_tokens and not any(tok in work for tok in leaf_tokens):
                        if not in_nets_s2:
                            break
                        continue
                    for stmt in work.split(b";"):
                        if re.search(rb"\+\s*USE\s+CLOCK\b", stmt, re.IGNORECASE):
                            continue
                        st_s = stmt.lstrip()
                        if not st_s.startswith(b"-"):
                            continue
                        conn_slice = _extract_def_conn_slice(st_s)
                        raw_pairs = _PIN_CONN_B_RE.findall(conn_slice)
                        if len(raw_pairs) < 2:
                            continue
                        pairs_str = [
                            (
                                inst_b.replace(b"\\", b"").decode("utf-8", "replace"),
                                pin_b.replace(b"\\", b"").decode("utf-8", "replace"),
                            )
                            for inst_b, pin_b in raw_pairs
                        ]
                        sram_net_segs = _parse_def_routed_segments(stmt, dbu) if routing_mode != "none" else []
                        _process_candidate_net(pairs_str, sram_net_segs)
                    if not in_nets_s2:
                        break
        if promoted_leaf_insts:
            data.sinks = [
                sk for sk in data.sinks
                if sk.is_macro or (sk.clock, sk.inst_hint) not in promoted_leaf_insts
            ]

    rs_cts_mod = get_rust_accel()
    if rs_cts_mod is not None and hasattr(rs_cts_mod, "extract_cts_graph_rs"):
        rs_lef_lookup = {
            mname: (
                mp.width,
                mp.height,
                [(pu, ov, list(shs)) for pu, (ov, shs) in mp.pins_by_up.items()],
                list(mp.out_pins_up),
                list(mp.clk_in_pins_up),
            )
            for mname, mp in lef_pin_lookup.items()
        }
        rs_specs = [
            (sp.name, list(sp.source_pins), sp.parent_clock, sp.is_generated, sp.gen_rule, sp.period_ns)
            for sp in parsed_specs
        ]
        rs_g = rs_cts_mod.extract_cts_graph_rs(
            clock_nets,
            inst_info,
            [m.inst_name for m in scene.macros],
            macro_size_map,
            pin_map,
            {k: list(v) for k, v in lef_out_pins_by_master.items()},
            rs_lef_lookup,
            rs_specs,
            routing_mode,
            resolved_policy,
        )
        for cn, rpin, rx, ry in rs_g["clock_roots"]:
            data.clock_roots[cn] = (rpin, rx, ry)
        for cn, pclk, pclks, is_gen, grule, pns, orig, is_inf in rs_g["clock_meta"]:
            data.clock_meta[cn] = RawCtsClockMeta(
                parent_clock=pclk,
                parent_clocks=tuple(pclks),
                is_generated=is_gen,
                gen_rule=grule,
                period_ns=pns,
                clock_origin=orig,  # type: ignore[arg-type]
                is_inferred=is_inf,
            )
        for nid, pid, clk, nx, ny, dep, role, fo, ihint, in_nid in rs_g["nodes"]:
            data.nodes.append(RawCtsNode(
                node_id=nid,
                parent_id=pid,
                clock=clk,
                x=nx,
                y=ny,
                depth=dep,
                role=role,
                fanout=fo,
                inst_hint=ihint,
                in_net_id=in_nid,
            ))
        for pnid, clk, sx, sy, dep, is_mac, is_lat, mac_inst, pin_nm, ihint, in_nid in rs_g["sinks"]:
            data.sinks.append(RawCtsSink(
                parent_node_id=pnid,
                clock=clk,
                x=sx,
                y=sy,
                depth=dep,
                is_macro=is_mac,
                is_latch=is_lat,
                macro_inst=mac_inst,
                pin_name=pin_nm,
                inst_hint=ihint,
                in_net_id=in_nid,
            ))
        for clk, lay, x0, y0, x1, y1, dep, is_tr, is_lf, is_ndr, is_sh, nid, dnid in rs_g["routes"]:
            data.routes.append(RawCtsRoute(
                clock=clk,
                layer=lay,
                x0=x0,
                y0=y0,
                x1=x1,
                y1=y1,
                depth=dep,
                is_trunk=is_tr,
                is_leaf=is_lf,
                is_ndr=is_ndr,
                is_shield=is_sh,
                net_id=nid,
                driver_node_id=dnid,
            ))
        for um_kind, src_pin, nname, is_pub, rx, ry, bbox, pclks, ncnt, ccnt, skcnt, mskcnt, segcnt, wl, mlays, promo in rs_g["unmatched_clock_nets"]:
            data.unmatched_clock_nets.append(RawCtsUnmatchedClockNet(
                kind=um_kind,  # type: ignore[arg-type]
                source_pin=src_pin,
                net_name=nname,
                source_is_public=is_pub,
                root_x=rx,
                root_y=ry,
                bbox_um=bbox,
                parent_clocks=tuple(pclks),
                net_count=ncnt,
                cell_count=ccnt,
                sink_count=skcnt,
                macro_sink_count=mskcnt,
                route_seg_count=segcnt,
                wirelength_um=wl,
                metal_layers=tuple(mlays),
                promoted_clock=promo,
            ))
        for clk, lay, x0, y0, x1, y1, dep, is_tr, is_lf, is_ndr, is_sh, _nid, _dnid in rs_g["unmatched_routes"]:
            data.unmatched_routes.append(RawCtsRoute(
                clock=clk,
                layer=lay,
                x0=x0,
                y0=y0,
                x1=x1,
                y1=y1,
                depth=dep,
                is_trunk=is_tr,
                is_leaf=is_lf,
                is_ndr=is_ndr,
                is_shield=is_sh,
            ))
        next_node_id = int(rs_g["next_node_id"])
        clk_nodes_by_inst = {k: list(v) for k, v in rs_g["clk_nodes_by_inst"]}
        leaf_clk_cells_by_inst = {k: list(v) for k, v in rs_g["leaf_clk_cells_by_inst"]}
        root_port_nodes = {k: (c, nid) for k, c, nid in rs_g["root_port_nodes"]}
        inst_to_node_id = {(c, i): nid for c, i, nid in rs_g["inst_to_node_id"]}
        seen_clk_sink_pins = set(rs_g["seen_clk_sink_pins"])
        _run_missing_sram_recovery()
        if not data.nodes and not data.sinks and not data.routes and not data.unmatched_clock_nets:
            return None
        return data

    driver_to_nets: dict[str, list[int]] = {}
    net_driver: list[tuple[str, bool]] = []  # (driver_name, is_port)
    net_driver_pin: list[str] = []  # driver pin name on that net ("" for IO port)
    net_loads: list[list[tuple[str, str]]] = []  # [(inst, pin)]
    root_nets: list[tuple[str, int]] = []  # (clock_name, net_idx)

    for idx, (nname, conns, _segs, _ndr, _sh) in enumerate(clock_nets):
        drv_name = ""
        drv_pin = ""
        drv_is_port = False
        loads: list[tuple[str, str]] = []
        # First honor explicit SDC clock_specs output/driver pin if present on this net
        spec_drv_idx: int | None = None
        if spec_source_pin_pairs:
            intrinsic_indices = [
                ci for ci, (c_inst, c_pin) in enumerate(conns)
                if c_inst == "PIN" or _is_intrinsic_driver_pin(c_inst, c_pin)
            ]
            for ci, (inst, pin) in enumerate(conns):
                if inst == "PIN":
                    continue
                has_other = any(other_i != ci for other_i in intrinsic_indices)
                if _is_spec_driver_candidate(inst, pin, has_other_intrinsic_drv=has_other):
                    spec_drv_idx = ci
                    break
        if spec_drv_idx is not None:
            drv_name, drv_pin = conns[spec_drv_idx]
            loads = [c for ci, c in enumerate(conns) if ci != spec_drv_idx]
        else:
            for inst, pin in conns:
                if inst == "PIN":
                    if not drv_name:
                        drv_name = pin
                        drv_is_port = True
                    else:
                        loads.append((inst, pin))
                elif not drv_name and _is_driver_pin(inst, pin):
                    drv_name = inst
                    drv_pin = pin
                else:
                    loads.append((inst, pin))
            if not drv_name and conns:
                # Prefer a non-macro cell whose pin is not a clock input pin over a macro/SRAM sink
                pick_i = 0
                for ci, (c_inst, c_pin) in enumerate(conns):
                    if c_inst != "PIN" and _resolve_macro(c_inst) is None and not _MACRO_CLK_PIN_RE.match(c_pin):
                        pick_i = ci
                        break
                drv_name, drv_pin = conns[pick_i]
                loads = [c for ci, c in enumerate(conns) if ci != pick_i]
        net_driver.append((drv_name, drv_is_port))
        net_driver_pin.append(drv_pin)
        net_loads.append(loads)
        if drv_is_port:
            root_nets.append((drv_name, idx))
        elif drv_name:
            driver_to_nets.setdefault(drv_name, []).append(idx)

    # Match optional SDC / CTS-dump `clock_specs` (master + generated clocks) onto DEF `+ USE CLOCK` nets
    # by exact `inst/pin` (independent of cell class), supporting multi-source clocks, multi-mode `-add`
    # specs sharing the same MUX/output pin, and input-pin handoffs.
    master_specs_by_net: dict[int, list[RawCtsClockSpec]] = {}
    gen_specs_by_net: dict[int, list[RawCtsClockSpec]] = {}
    if parsed_specs:
        port_to_nets: dict[str, list[int]] = {}
        port_ci_to_exact: dict[str, dict[str, list[int]]] = {}
        drv_pin_to_nets: dict[tuple[str, str], list[int]] = {}
        drv_pin_ci_to_exact: dict[tuple[str, str], dict[str, list[int]]] = {}
        drv_inst_to_nets: dict[str, list[int]] = {}
        drv_inst_ci_to_exact: dict[str, dict[str, list[int]]] = {}
        load_pin_set: set[tuple[str, str]] = set()
        load_pin_ci_to_insts: dict[tuple[str, str], set[str]] = {}
        net_name_to_idx: dict[str, int] = {}
        for idx, (nname, _conns, _segs, _ndr, _sh) in enumerate(clock_nets):
            net_name_to_idx[_norm_inst_key(nname)] = idx
            dname, dis_port = net_driver[idx]
            dpin = net_driver_pin[idx]
            if dis_port and dname:
                p_norm = _norm_inst_key(dname)
                port_to_nets.setdefault(p_norm, []).append(idx)
                port_ci_to_exact.setdefault(p_norm.lower(), {}).setdefault(p_norm, []).append(idx)
            elif dname:
                d_norm = _norm_inst_key(dname)
                drv_inst_to_nets.setdefault(d_norm, []).append(idx)
                drv_inst_ci_to_exact.setdefault(d_norm.lower(), {}).setdefault(d_norm, []).append(idx)
                if dpin:
                    p_up = dpin.upper()
                    drv_pin_to_nets.setdefault((d_norm, p_up), []).append(idx)
                    drv_pin_ci_to_exact.setdefault((d_norm.lower(), p_up), {}).setdefault(d_norm, []).append(idx)
            for l_inst, l_pin in net_loads[idx]:
                if l_inst == "PIN":
                    continue
                l_norm = _norm_inst_key(l_inst)
                lp_up = l_pin.upper()
                load_pin_set.add((l_norm, lp_up))
                load_pin_ci_to_insts.setdefault((l_norm.lower(), lp_up), set()).add(l_norm)

        def _ci_unique_nets(bucket: dict[str, list[int]] | None) -> list[int]:
            if not bucket or len(bucket) != 1:
                return []
            return next(iter(bucket.values()))

        def _match_single_source_pin(raw_tok: str) -> list[int]:
            norm_full = _norm_inst_key(raw_tok)
            if not norm_full:
                return []
            if "/" in norm_full:
                s_inst, s_pin = norm_full.rsplit("/", 1)
                p_up = s_pin.upper()
                # 1) Exact (inst, output_pin) match — cell-class agnostic
                hits = drv_pin_to_nets.get((s_inst, p_up))
                if hits:
                    return list(hits)
                # 2) Unique case-insensitive (inst, output_pin) fallback
                ci_hits = _ci_unique_nets(drv_pin_ci_to_exact.get((s_inst.lower(), p_up)))
                if ci_hits:
                    return list(ci_hits)
                # 3) Input/load pin match: hand off at the instance's driven clock net(s)
                if (s_inst, p_up) in load_pin_set:
                    out_hits = drv_inst_to_nets.get(s_inst)
                    if out_hits:
                        return list(out_hits)
                ci_load_insts = load_pin_ci_to_insts.get((s_inst.lower(), p_up))
                if ci_load_insts and len(ci_load_insts) == 1:
                    only_inst = next(iter(ci_load_insts))
                    out_hits = drv_inst_to_nets.get(only_inst)
                    if out_hits:
                        return list(out_hits)
                # 4) Single-output instance fallback (handles pin-name aliases when cell has 1 clock output)
                inst_hits = drv_inst_to_nets.get(s_inst) or _ci_unique_nets(drv_inst_ci_to_exact.get(s_inst.lower()))
                if inst_hits and len(inst_hits) == 1:
                    return list(inst_hits)
                # 5) Exact DEF net name match
                if norm_full in net_name_to_idx:
                    return [net_name_to_idx[norm_full]]
                return []
            # Single token: try IO port first, then top-level single-output driver inst, then DEF net name
            p_hits = port_to_nets.get(norm_full) or _ci_unique_nets(port_ci_to_exact.get(norm_full.lower()))
            if p_hits:
                return list(p_hits)
            i_hits = drv_inst_to_nets.get(norm_full) or _ci_unique_nets(drv_inst_ci_to_exact.get(norm_full.lower()))
            if i_hits and len(i_hits) == 1:
                return list(i_hits)
            if norm_full in net_name_to_idx:
                return [net_name_to_idx[norm_full]]
            return []

        def _match_spec_nets(sp: RawCtsClockSpec) -> list[int]:
            matched: list[int] = []
            seen_m: set[int] = set()
            for tok in sp.source_pins:
                for m_idx in _match_single_source_pin(tok):
                    if m_idx not in seen_m:
                        seen_m.add(m_idx)
                        matched.append(m_idx)
            return matched

        # Order functional specs before scan/DFT specs; keep ALL `-add` specs sharing a pin so
        # `build_cts_pack_from_raw()` fuses their shared subtree into a single `CtsClockSet` with zero row bloat.
        ordered_specs = sorted(
            parsed_specs,
            key=lambda sp: (1 if _SCAN_CLK_RE.search(sp.name.rsplit("/", 1)[-1]) else 0),
        )
        for sp in ordered_specs:
            matched_indices = _match_spec_nets(sp)
            if not matched_indices:
                continue
            sp_low = sp.name.lower()
            for matched_idx in matched_indices:
                if sp.is_generated:
                    bucket = gen_specs_by_net.setdefault(matched_idx, [])
                    if not any(existing.name.lower() == sp_low for existing in bucket):
                        bucket.append(sp)
                else:
                    bucket = master_specs_by_net.setdefault(matched_idx, [])
                    if not any(existing.name.lower() == sp_low for existing in bucket):
                        bucket.append(sp)

    visited_nets: dict[str, set[int]] = {}
    parent_clock_of: dict[str, str] = {}
    inst_input_clocks: dict[str, list[tuple[str, int, int]]] = {}
    cut_parent_by_net: dict[int, list[tuple[str, int, int]]] = {}
    cut_in_net_by_key: dict[tuple[int, str, int], int] = {}
    inst_in_net_by_key: dict[tuple[str, str, int], int] = {}

    def _format_root_pin_label(r_net_idx: int) -> str:
        d_name, d_is_port = net_driver[r_net_idx]
        if not d_name:
            return ""
        if d_is_port:
            return d_name[:256]
        d_pin = net_driver_pin[r_net_idx]
        if d_pin:
            return f"{d_name}/{d_pin}"[:256]
        return d_name[:256]

    def _run_clock_bfs(
        clk_name: str,
        r_net_idx: int,
        *,
        root_pin_label: str,
        parent_clk: str | None = None,
        parent_clks: Sequence[str] = (),
        parent_node_id: int = -1,
        parent_in_net_id: int = -1,
        base_depth: int = 0,
        root_role: str = "root",
        gen_rule: str = "",
        period_ns: float | None = None,
        is_generated_override: bool | None = None,
        clock_origin: CtsClockOrigin = "sdc",
        is_inferred: bool = False,
        drop_if_empty: bool = False,
    ) -> bool:
        nonlocal next_node_id

        drv_name, is_port = net_driver[r_net_idx]
        if is_port:
            rx, ry = pin_map.get(drv_name, (0.0, 0.0))
        else:
            drv_mac = _resolve_macro(drv_name)
            drv_inst_key = drv_mac.inst_name if drv_mac is not None else drv_name
            rx, ry = _pin_xy(
                drv_inst_key,
                net_driver_pin[r_net_idx],
                net_idx=r_net_idx,
                want_dir="out",
                fallback_xy=pin_map.get(drv_name, (0.0, 0.0)),
            )

        # Snapshot lengths for atomic rollback when an internal Pass-2 candidate is an empty bypass/stub
        nodes_start = len(data.nodes)
        sinks_start = len(data.sinks)
        routes_start = len(data.routes)
        saved_next_nid = next_node_id
        added_inst_node_keys: list[tuple[str, str]] = []
        added_clk_nodes: list[str] = []
        added_leaf_cells: list[str] = []
        added_input_clocks: list[str] = []
        added_cut_parents: list[int] = []
        added_sink_keys: list[tuple[str, str, str]] = []
        newly_visited: list[int] = []

        root_nid = next_node_id
        next_node_id += 1
        init_depth = max(0, min(255, base_depth))
        data.nodes.append(RawCtsNode(
            node_id=root_nid,
            parent_id=parent_node_id,
            clock=clk_name,
            x=rx,
            y=ry,
            depth=init_depth,
            role=root_role,
            fanout=len(net_loads[r_net_idx]),
            inst_hint="" if is_port else drv_name,
            in_net_id=parent_in_net_id,
        ))
        if is_port:
            root_port_nodes[drv_name] = (clk_name, root_nid)
        elif drv_name:
            clk_nodes_by_inst.setdefault(drv_name, []).append((clk_name, root_nid, init_depth))
            added_clk_nodes.append(drv_name)

        existed_visited = clk_name in visited_nets
        clk_visited_nets = visited_nets.setdefault(clk_name, set())
        queue: deque[tuple[int, int, int]] = deque([(r_net_idx, root_nid, init_depth)])
        while queue:
            n_idx, parent_nid, cur_depth = queue.popleft()
            if n_idx in clk_visited_nets:
                continue
            clk_visited_nets.add(n_idx)
            newly_visited.append(n_idx)
            _nname, _conns, segs, is_ndr, is_shield = clock_nets[n_idx]
            loads = net_loads[n_idx]
            child_nets_found = False

            for inst, pin in loads:
                if inst == "PIN":
                    continue
                mac_obj = _resolve_macro(inst)
                resolved_inst = mac_obj.inst_name if mac_obj is not None else inst
                inst_rec = inst_info.get(resolved_inst) or inst_info.get(inst)
                master = inst_rec[2] if inst_rec is not None else ""
                downstream = driver_to_nets.get(inst, [])
                master_cut_downstream = [dn for dn in downstream if dn in master_specs_by_net and dn != r_net_idx]
                cut_downstream = [dn for dn in downstream if dn in gen_specs_by_net and dn != r_net_idx]
                cont_downstream = [
                    dn for dn in downstream
                    if (dn not in gen_specs_by_net and dn not in master_specs_by_net) or dn == r_net_idx
                ]
                is_macro = mac_obj is not None
                is_clk_cell = _is_clk_cell_master(master)
                is_div_ff = _is_divider_ff_master(master)
                next_d = min(255, cur_depth + 1)

                # Traverse non-cut clock-tree cells AND clock-gating latches (`latch_cg`/`gICG`) inside the
                # current clock tree; stop at Hard Macros, sequential flip-flop dividers, and explicit
                # SDC `create_clock` / `create_generated_clock` cut points (`master_specs_by_net` / `gen_specs_by_net`).
                if cont_downstream and not is_macro and (is_clk_cell or not is_div_ff):
                    open_downstream = [dn for dn in cont_downstream if dn not in clk_visited_nets]
                    child_nets_found = True
                    key = (clk_name, inst)
                    if key in inst_to_node_id:
                        nid = inst_to_node_id[key]
                    else:
                        nid = next_node_id
                        next_node_id += 1
                        inst_to_node_id[key] = nid
                        added_inst_node_keys.append(key)
                        clk_nodes_by_inst.setdefault(inst, []).append((clk_name, nid, next_d))
                        added_clk_nodes.append(inst)
                        role = _infer_role_from_master(master)
                        fo = sum(len(net_loads[dn]) for dn in cont_downstream)
                        dn0 = cont_downstream[0]
                        out_pin = net_driver_pin[dn0]
                        if out_pin:
                            nx, ny = _pin_xy(
                                resolved_inst,
                                out_pin,
                                net_idx=dn0,
                                want_dir="out",
                                fallback_xy=(rx, ry),
                            )
                        else:
                            nx, ny = _pin_xy(
                                resolved_inst,
                                pin,
                                net_idx=n_idx,
                                want_dir="in",
                                fallback_xy=(rx, ry),
                            )
                        data.nodes.append(RawCtsNode(
                            node_id=nid,
                            parent_id=parent_nid,
                            clock=clk_name,
                            x=nx,
                            y=ny,
                            depth=next_d,
                            role=role,
                            fanout=fo,
                            inst_hint=inst,
                            in_net_id=n_idx,
                        ))
                        for dn in open_downstream:
                            queue.append((dn, nid, next_d))
                    for dn in cut_downstream:
                        cut_parent_by_net.setdefault(dn, []).append((clk_name, nid, next_d))
                        cut_in_net_by_key.setdefault((dn, clk_name, nid), n_idx)
                        added_cut_parents.append(dn)
                elif (cut_downstream or master_cut_downstream) and not is_macro and not is_div_ff:
                    # Combinational/clock-tree SDC `create_clock` / `create_generated_clock` source cell
                    # (e.g. CLKMUX / CLKDIV / ICG / BUF): cut upstream clock right here without emitting a
                    # bogus FF sink. Only record `cut_parent_by_net` for generated clocks; master clocks
                    # always start as independent parentless roots (`parent_id = -1`).
                    child_nets_found = True
                    for dn in cut_downstream:
                        cut_parent_by_net.setdefault(dn, []).append((clk_name, parent_nid, next_d))
                        cut_in_net_by_key.setdefault((dn, clk_name, parent_nid), n_idx)
                        added_cut_parents.append(dn)
                else:
                    # Record driving clock for sequential divider FFs, macros & SDC cut nets so Pass 2 links `parent_clock_id`
                    for dn in cut_downstream:
                        cut_parent_by_net.setdefault(dn, []).append((clk_name, parent_nid, next_d))
                        cut_in_net_by_key.setdefault((dn, clk_name, parent_nid), n_idx)
                        added_cut_parents.append(dn)
                    if downstream or is_macro:
                        inst_input_clocks.setdefault(inst, []).append((clk_name, parent_nid, next_d))
                        inst_in_net_by_key.setdefault((inst, clk_name, parent_nid), n_idx)
                        added_input_clocks.append(inst)
                        if resolved_inst != inst:
                            inst_input_clocks.setdefault(resolved_inst, []).append((clk_name, parent_nid, next_d))
                            inst_in_net_by_key.setdefault((resolved_inst, clk_name, parent_nid), n_idx)
                            added_input_clocks.append(resolved_inst)

                    resolved_pin = pin if (is_macro or pin.upper() in _CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(pin)) else "CLK"
                    sink_dedup_key = (clk_name, resolved_inst, resolved_pin.upper())
                    if sink_dedup_key in seen_clk_sink_pins:
                        continue
                    seen_clk_sink_pins.add(sink_dedup_key)
                    added_sink_keys.append(sink_dedup_key)
                    sx, sy = _pin_xy(
                        resolved_inst,
                        pin,
                        net_idx=n_idx,
                        want_dir="in",
                        fallback_xy=(rx, ry),
                    )
                    if not is_macro and (is_clk_cell or not is_div_ff):
                        leaf_clk_cells_by_inst.setdefault(inst, []).append(
                            (clk_name, parent_nid, next_d, sx, sy, master),
                        )
                        added_leaf_cells.append(inst)
                    data.sinks.append(RawCtsSink(
                        parent_node_id=parent_nid,
                        clock=clk_name,
                        x=sx,
                        y=sy,
                        depth=next_d,
                        is_macro=is_macro,
                        is_latch=bool(not is_macro and _LATCH_MASTER_RE.search(master)),
                        macro_inst=resolved_inst if is_macro else "",
                        pin_name=resolved_pin,
                        inst_hint=resolved_inst,
                        in_net_id=n_idx,
                    ))

            is_leaf_net = not child_nets_found
            is_trunk_net = not is_leaf_net
            if routing_mode == "full" or (routing_mode == "trunk" and is_trunk_net):
                for layer, x0, y0, x1, y1 in segs:
                    data.routes.append(RawCtsRoute(
                        clock=clk_name,
                        layer=layer,
                        x0=x0,
                        y0=y0,
                        x1=x1,
                        y1=y1,
                        depth=min(255, cur_depth),
                        is_trunk=is_trunk_net,
                        is_leaf=is_leaf_net,
                        is_ndr=is_ndr,
                        is_shield=is_shield,
                        net_id=n_idx,
                        driver_node_id=parent_nid,
                    ))

        if (
            drop_if_empty
            and len(data.sinks) == sinks_start
            and len(data.nodes) <= nodes_start + 1
            and not added_cut_parents
        ):
            del data.nodes[nodes_start:]
            del data.sinks[sinks_start:]
            del data.routes[routes_start:]
            next_node_id = saved_next_nid
            for k in added_inst_node_keys:
                inst_to_node_id.pop(k, None)
            for k in added_sink_keys:
                seen_clk_sink_pins.discard(k)
            for inst_k in added_clk_nodes:
                lst = clk_nodes_by_inst.get(inst_k)
                if lst:
                    lst.pop()
                    if not lst:
                        clk_nodes_by_inst.pop(inst_k, None)
            for inst_k in added_leaf_cells:
                lst = leaf_clk_cells_by_inst.get(inst_k)
                if lst:
                    lst.pop()
                    if not lst:
                        leaf_clk_cells_by_inst.pop(inst_k, None)
            for inst_k in added_input_clocks:
                lst = inst_input_clocks.get(inst_k)
                if lst:
                    lst.pop()
                    if not lst:
                        inst_input_clocks.pop(inst_k, None)
            for dn_k in added_cut_parents:
                lst = cut_parent_by_net.get(dn_k)
                if lst:
                    lst.pop()
                    if not lst:
                        cut_parent_by_net.pop(dn_k, None)
            if not existed_visited:
                visited_nets.pop(clk_name, None)
            else:
                for n_idx in newly_visited:
                    clk_visited_nets.discard(n_idx)
            return False

        data.clock_roots.setdefault(clk_name, (root_pin_label[:256], rx, ry))
        all_p_list: list[str] = []
        if parent_clk:
            all_p_list.append(parent_clk)
        for pc in parent_clks:
            if pc and pc != clk_name and pc not in all_p_list:
                all_p_list.append(pc)
        is_gen_flag = False if is_inferred else (
            is_generated_override if is_generated_override is not None else bool(all_p_list)
        )
        if all_p_list or is_gen_flag or gen_rule or period_ns is not None or is_inferred or clock_origin != "sdc":
            if parent_clk and clk_name not in parent_clock_of:
                parent_clock_of[clk_name] = parent_clk
            prev_meta = data.clock_meta.get(clk_name)
            if prev_meta is None:
                data.clock_meta[clk_name] = RawCtsClockMeta(
                    parent_clock=parent_clk or (all_p_list[0] if all_p_list else ""),
                    parent_clocks=tuple(all_p_list),
                    is_generated=is_gen_flag,
                    gen_rule=gen_rule,
                    period_ns=period_ns,
                    clock_origin=clock_origin,
                    is_inferred=is_inferred,
                )
            else:
                if parent_clk and not prev_meta.parent_clock:
                    prev_meta.parent_clock = parent_clk
                if all_p_list:
                    merged_ps = list(prev_meta.parent_clocks)
                    for pc in all_p_list:
                        if pc not in merged_ps:
                            merged_ps.append(pc)
                    prev_meta.parent_clocks = tuple(merged_ps)
                if is_gen_flag and not prev_meta.is_inferred:
                    prev_meta.is_generated = True
                if gen_rule and not prev_meta.gen_rule:
                    prev_meta.gen_rule = gen_rule
                if period_ns is not None and prev_meta.period_ns is None:
                    prev_meta.period_ns = period_ns
                if prev_meta.is_inferred and not is_inferred:
                    prev_meta.is_inferred = False
                    prev_meta.clock_origin = clock_origin
        return True

    def _measure_unmatched_physical_subtree(
        r_net_idx: int,
        *,
        stop_nets: set[int],
        record_routes: bool,
        route_label: str,
    ) -> tuple[int, int, int, int, int, float, tuple[str, ...], tuple[float, float, float, float] | None]:
        """Read-only BFS over physical `+ USE CLOCK` nets for unmatched-net diagnostics (no clock creation)."""
        seen_n: set[int] = set()
        seen_cells: set[str] = set()
        seen_sinks: set[tuple[str, str]] = set()
        seen_macro_sinks: set[tuple[str, str]] = set()
        layers_seen: list[str] = []
        layers_set: set[str] = set()
        seg_count = 0
        wirelength = 0.0
        min_x = float("inf")
        min_y = float("inf")
        max_x = float("-inf")
        max_y = float("-inf")
        q_diag: deque[tuple[int, int]] = deque([(r_net_idx, 0)])
        while q_diag:
            n_idx, cur_d = q_diag.popleft()
            if n_idx in seen_n:
                continue
            if n_idx != r_net_idx and n_idx in stop_nets:
                continue
            seen_n.add(n_idx)
            _nname, _conns, segs, is_ndr, is_shield = clock_nets[n_idx]
            child_found = False
            for inst, pin in net_loads[n_idx]:
                if inst == "PIN":
                    continue
                mac_obj = _resolve_macro(inst)
                resolved_inst = mac_obj.inst_name if mac_obj is not None else inst
                inst_rec = inst_info.get(resolved_inst) or inst_info.get(inst)
                master = inst_rec[2] if inst_rec is not None else ""
                downstream = driver_to_nets.get(inst, [])
                cont_downstream = [dn for dn in downstream if dn not in stop_nets and dn != r_net_idx]
                is_macro = mac_obj is not None
                is_clk_cell = _is_clk_cell_master(master)
                is_div_ff = _is_divider_ff_master(master)
                if cont_downstream and not is_macro and (is_clk_cell or not is_div_ff):
                    child_found = True
                    seen_cells.add(inst)
                    for dn in cont_downstream:
                        if dn not in seen_n:
                            q_diag.append((dn, min(255, cur_d + 1)))
                else:
                    resolved_pin = pin if (is_macro or pin.upper() in _CLK_IN_PINS or _MACRO_CLK_PIN_RE.match(pin)) else "CLK"
                    sk_k = (resolved_inst, resolved_pin.upper())
                    seen_sinks.add(sk_k)
                    if is_macro:
                        seen_macro_sinks.add(sk_k)
            is_leaf_net = not child_found
            is_trunk_net = not is_leaf_net
            for layer, sx0, sy0, sx1, sy1 in segs:
                seg_count += 1
                dx = sx1 - sx0
                dy = sy1 - sy0
                wirelength += (dx * dx + dy * dy) ** 0.5
                if sx0 < min_x:
                    min_x = sx0
                if sx1 < min_x:
                    min_x = sx1
                if sx0 > max_x:
                    max_x = sx0
                if sx1 > max_x:
                    max_x = sx1
                if sy0 < min_y:
                    min_y = sy0
                if sy1 < min_y:
                    min_y = sy1
                if sy0 > max_y:
                    max_y = sy0
                if sy1 > max_y:
                    max_y = sy1
                if layer and layer not in layers_set:
                    layers_set.add(layer)
                    layers_seen.append(layer)
                if record_routes and (routing_mode == "full" or (routing_mode == "trunk" and is_trunk_net)):
                    data.unmatched_routes.append(RawCtsRoute(
                        clock=route_label,
                        layer=layer,
                        x0=sx0,
                        y0=sy0,
                        x1=sx1,
                        y1=sy1,
                        depth=min(255, cur_d),
                        is_trunk=is_trunk_net,
                        is_leaf=is_leaf_net,
                        is_ndr=is_ndr,
                        is_shield=is_shield,
                    ))
        bbox = (
            (round(min_x, 4), round(min_y, 4), round(max_x, 4), round(max_y, 4))
            if min_x <= max_x and min_y <= max_y
            else None
        )
        return (
            len(seen_n),
            len(seen_cells),
            len(seen_sinks),
            len(seen_macro_sinks),
            seg_count,
            round(wirelength, 3),
            tuple(layers_seen[:32]),
            bbox,
        )

    # 1) Traverse top-level IO PIN & SDC master clock roots first (per-clock visited_nets preserves shared MUXes)
    port_root_indices: set[int] = set()
    started_root_nets: set[int] = set()
    unmatched_port_roots: list[tuple[str, int]] = []
    for port_name, r_net_idx in root_nets:
        port_root_indices.add(r_net_idx)
        mspecs = master_specs_by_net.get(r_net_idx)
        if mspecs:
            started_root_nets.add(r_net_idx)
            for mspec in mspecs:
                _run_clock_bfs(
                    mspec.name,
                    r_net_idx,
                    root_pin_label=port_name,
                    gen_rule=mspec.gen_rule,
                    period_ns=mspec.period_ns,
                    is_generated_override=False,
                    clock_origin="sdc",
                )
        elif r_net_idx in gen_specs_by_net:
            continue
        elif resolved_policy == "def_infer":
            started_root_nets.add(r_net_idx)
            _run_clock_bfs(
                port_name,
                r_net_idx,
                root_pin_label=port_name,
                is_generated_override=False,
                clock_origin="def",
            )
        else:
            # Under `sdc_strict` / `include_inferred`, never promote an unmatched DEF port into an SDC master clock.
            unmatched_port_roots.append((port_name, r_net_idx))

    # Also traverse explicit SDC master clocks rooted on internal pins (e.g. PLL CLKOUT `create_clock`)
    for r_net_idx, mspecs in master_specs_by_net.items():
        if r_net_idx in port_root_indices:
            continue
        started_root_nets.add(r_net_idx)
        rpin_lbl = _format_root_pin_label(r_net_idx)
        for mspec in mspecs:
            _run_clock_bfs(
                mspec.name,
                r_net_idx,
                root_pin_label=rpin_lbl,
                gen_rule=mspec.gen_rule,
                period_ns=mspec.period_ns,
                is_generated_override=False,
                clock_origin="sdc",
            )

    # 2) Traverse SDC `create_generated_clock` cut subtrees (`gen_specs_by_net`) — plus internal clock roots
    #    ONLY in pure DEF-only (`def_infer`) mode. Under `sdc_strict` / `include_inferred`, non-SDC macro/PLL/
    #    divider/topological sources are NEVER promoted into SDC generated clocks; they are deferred to Pass 2b
    #    for unmatched-net physical diagnostics (or separate opt-in `inferred_*` tier with `is_generated=False`).
    all_load_insts = {inst for loads in net_loads for inst, _ in loads}
    # Candidate tuple: (r_net_idx, spec_ord, drv_name, is_macro_drv, is_div_ff, is_topo_src, gspec)
    pending_internal: list[tuple[int, int, str, bool, bool, bool, RawCtsClockSpec | None]] = []
    unmatched_internal_candidates: list[tuple[int, str, bool, bool, bool]] = []
    for idx, (drv_name, is_port) in enumerate(net_driver):
        gspecs = gen_specs_by_net.get(idx)
        if not gspecs and (idx in started_root_nets or is_port or not drv_name):
            continue
        is_macro_drv = bool(drv_name and _resolve_macro(drv_name) is not None)
        drv_master = inst_info.get(drv_name, (0.0, 0.0, ""))[2] if drv_name else ""
        is_div_ff = _is_divider_ff_master(drv_master)
        is_topo_src = bool(drv_name and drv_name not in all_load_insts)
        if gspecs:
            for spec_ord, gspec in enumerate(gspecs):
                pending_internal.append((idx, spec_ord, drv_name, is_macro_drv, is_div_ff, is_topo_src, gspec))
        elif is_topo_src or is_macro_drv or is_div_ff:
            if resolved_policy == "def_infer":
                pending_internal.append((idx, -1, drv_name, is_macro_drv, is_div_ff, is_topo_src, None))
            else:
                unmatched_internal_candidates.append((idx, drv_name, is_macro_drv, is_div_ff, is_topo_src))

    pending_gen_names_ci: dict[str, str] = {
        sp.name.lower(): sp.name
        for sp_list in gen_specs_by_net.values()
        for sp in sp_list
    }

    def _find_existing_clock_ci(name: str) -> str | None:
        if name in data.clock_roots:
            return name
        low = name.lower()
        for existing in data.clock_roots:
            if existing.lower() == low:
                return existing
        return None

    def _is_scan_clock(clk_name: str) -> bool:
        cur: str | None = clk_name
        seen_c: set[str] = set()
        while cur and cur not in seen_c:
            seen_c.add(cur)
            leaf = cur.rsplit("/", 1)[-1]
            if _SCAN_CLK_RE.search(leaf):
                return True
            cur = parent_clock_of.get(cur)
        return False

    def _gather_parent_candidates(
        net_idx: int,
        drv_name: str,
        gspec: RawCtsClockSpec | None,
    ) -> list[tuple[str, int, int]]:
        cands: list[tuple[str, int, int]] = []
        if net_idx in cut_parent_by_net:
            cands.extend(cut_parent_by_net[net_idx])
        if drv_name:
            if drv_name in inst_input_clocks:
                cands.extend(inst_input_clocks[drv_name])
            mac = _resolve_macro(drv_name)
            if mac is not None and mac.inst_name != drv_name and mac.inst_name in inst_input_clocks:
                cands.extend(inst_input_clocks[mac.inst_name])
        if gspec is not None:
            self_low = gspec.name.lower()
            cands = [c for c in cands if c[0].lower() != self_low]
        return cands

    def _pick_parent_for_candidate(
        net_idx: int,
        drv_name: str,
        gspec: RawCtsClockSpec | None,
    ) -> tuple[str, int, int] | None:
        cands = _gather_parent_candidates(net_idx, drv_name, gspec)

        if gspec is not None:
            # SDC is golden: NEVER infer or override an SDC clock's parent from DEF physical routing.
            if not gspec.parent_clock:
                return None
            want_low = gspec.parent_clock.lower()
            # 1) Exact / case-insensitive physical edge match to the SDC-declared parent_clock
            exact_hits = [c for c in cands if c[0].lower() == want_low]
            if exact_hits:
                return min(exact_hits, key=lambda c: c[2])
            # 2) Wait if SDC parent_clock is another GEN_* clock that has not run yet
            if want_low in pending_gen_names_ci and _find_existing_clock_ci(gspec.parent_clock) is None:
                return None
            # 3) Logical SDC parent already exists in `data.clock_roots` (SDC wins over any DEF conflict)
            existing_p = _find_existing_clock_ci(gspec.parent_clock)
            if existing_p is not None:
                return (existing_p, -1, 0)
            return None

        if not cands:
            return None
        # Physical diagnostic parent lookup for non-SDC candidates only
        best_i = min(
            range(len(cands)),
            key=lambda i: (1 if _is_scan_clock(cands[i][0]) else 0, cands[i][2], i),
        )
        return cands[best_i]

    def _collect_all_parents_for_candidate(
        net_idx: int,
        drv_name: str,
        gspec: RawCtsClockSpec | None,
        primary_clk: str | None,
    ) -> tuple[str, ...]:
        """Collect driving parent clocks for a candidate.

        When `gspec` is provided (SDC golden), returns ONLY the SDC-declared parent (`primary_clk`)
        and never merges unrelated physical DEF MUX inputs into the SDC clock hierarchy (shared MUX
        wiring is represented separately via `CtsClockSet` shared/join markers).
        For non-SDC diagnostic summaries (`gspec is None`), collects physical feeding clocks.
        """
        out: list[str] = []
        if primary_clk:
            out.append(primary_clk)
        if gspec is not None:
            return tuple(out)
        cands = _gather_parent_candidates(net_idx, drv_name, gspec)
        if not cands:
            return tuple(out)
        # Deduplicate parent clock names ordered functional-first, then shallower depth
        best_by_clk: dict[str, int] = {}
        for p_name, _p_nid, p_dep in cands:
            prev_d = best_by_clk.get(p_name)
            if prev_d is None or p_dep < prev_d:
                best_by_clk[p_name] = p_dep
        ordered_extra = sorted(
            best_by_clk.keys(),
            key=lambda cn: (1 if _is_scan_clock(cn) else 0, best_by_clk[cn], cn),
        )
        for cn in ordered_extra:
            if cn not in out:
                out.append(cn)
        return tuple(out)

    def _alloc_internal_clock_name(r_net_idx: int, drv_name: str, fallback_tag: str) -> str:
        raw = clock_nets[r_net_idx][0].replace("\\", "").strip()
        if not raw:
            raw = drv_name.replace("\\", "").strip()
        if not raw:
            raw = f"int_{fallback_tag}_{r_net_idx + 1}"
        base = raw[:256]
        if base not in data.clock_roots:
            return base
        seq = 2
        while True:
            suffix = f"_{seq}"
            cand = f"{base[: 256 - len(suffix)]}{suffix}"
            if cand not in data.clock_roots:
                return cand
            seq += 1

    # Build static dependency DAG among internal candidates (physical reachability + SDC parent_clock)
    cand_by_key: dict[tuple[int, int], tuple[int, int, str, bool, bool, bool, RawCtsClockSpec | None]] = {
        (item[0], item[1]): item for item in pending_internal
    }
    cand_keys_by_net: dict[int, list[tuple[int, int]]] = {}
    cand_keys_by_drv: dict[str, list[tuple[int, int]]] = {}
    for c_net, c_ord, c_drv, c_is_mac, _c_div, _c_topo, _c_gspec in pending_internal:
        ckey = (c_net, c_ord)
        cand_keys_by_net.setdefault(c_net, []).append(ckey)
        if c_drv:
            cand_keys_by_drv.setdefault(c_drv, []).append(ckey)
            if c_is_mac:
                mac = _resolve_macro(c_drv)
                if mac is not None and mac.inst_name != c_drv:
                    cand_keys_by_drv.setdefault(mac.inst_name, []).append(ckey)

    pending_gen_keys_by_name_ci: dict[str, list[tuple[int, int]]] = {}
    for item in pending_internal:
        if item[6] is not None:
            pending_gen_keys_by_name_ci.setdefault(item[6].name.lower(), []).append((item[0], item[1]))

    dep_children: dict[tuple[int, int], set[tuple[int, int]]] = {u: set() for u in cand_by_key}
    dep_parents: dict[tuple[int, int], set[tuple[int, int]]] = {u: set() for u in cand_by_key}

    for c_net, c_ord, _drv, _im, _id, _it, gspec in pending_internal:
        ckey = (c_net, c_ord)
        if gspec is not None and gspec.parent_clock:
            for p_key in pending_gen_keys_by_name_ci.get(gspec.parent_clock.lower(), ()):
                if p_key != ckey:
                    dep_children[p_key].add(ckey)
                    dep_parents[ckey].add(p_key)

    for src_net, src_keys in cand_keys_by_net.items():
        seen_probe: set[int] = set()
        q_probe: deque[int] = deque([src_net])
        reached_dst_keys: set[tuple[int, int]] = set()
        while q_probe:
            n_idx = q_probe.popleft()
            if n_idx in seen_probe:
                continue
            seen_probe.add(n_idx)
            for inst, _pin in net_loads[n_idx]:
                if inst == "PIN":
                    continue
                mac_obj = _resolve_macro(inst)
                resolved_inst = mac_obj.inst_name if mac_obj is not None else inst
                master = inst_info.get(resolved_inst, inst_info.get(inst, (0.0, 0.0, "")))[2]
                downstream = driver_to_nets.get(inst, [])
                master_cut_downstream = [dn for dn in downstream if dn in master_specs_by_net and dn != src_net]
                cut_downstream = [dn for dn in downstream if dn in gen_specs_by_net and dn != src_net]
                cont_downstream = [
                    dn for dn in downstream
                    if (dn not in gen_specs_by_net and dn not in master_specs_by_net) or dn == src_net
                ]
                is_macro = mac_obj is not None
                is_clk_cell = _is_clk_cell_master(master)
                is_div_ff = _is_divider_ff_master(master)

                for dn in cut_downstream:
                    for dst_key in cand_keys_by_net.get(dn, ()):
                        if dst_key[0] != src_net:
                            reached_dst_keys.add(dst_key)

                if cont_downstream and not is_macro and (is_clk_cell or not is_div_ff):
                    for dn in cont_downstream:
                        if dn not in seen_probe:
                            q_probe.append(dn)
                elif not ((cut_downstream or master_cut_downstream) and not is_macro and not is_div_ff):
                    if downstream or is_macro:
                        targets = (inst, resolved_inst) if resolved_inst != inst else (inst,)
                        for target_inst in targets:
                            for dst_key in cand_keys_by_drv.get(target_inst, ()):
                                if dst_key[0] != src_net:
                                    reached_dst_keys.add(dst_key)
        for src_key in src_keys:
            for dst_key in reached_dst_keys:
                if dst_key != src_key:
                    dep_children[src_key].add(dst_key)
                    dep_parents[dst_key].add(src_key)

    # Topological execution (Kahn + deterministic cycle-breaker) so upstream internal clocks always populate
    # `inst_input_clocks` / `cut_parent_by_net` before downstream candidates pick their parent(s).
    unprocessed: set[tuple[int, int]] = set(cand_by_key)
    in_deg: dict[tuple[int, int], int] = {u: len(dep_parents[u]) for u in cand_by_key}

    while unprocessed:
        ready = [u for u in unprocessed if in_deg[u] == 0]
        if ready:
            def _ready_sort_key(u: tuple[int, int]) -> tuple[int, int, int, int, int]:
                rn, so, drv, is_mac, _id, _it, gsp = cand_by_key[u]
                p_info = _pick_parent_for_candidate(rn, drv, gsp)
                return (
                    0 if gsp is not None else 1,
                    0 if is_mac else 1,
                    p_info[2] if p_info is not None else 255,
                    rn,
                    so,
                )

            pick_key = min(ready, key=_ready_sort_key)
        else:
            # Break defensive cycle among internal candidates: prefer one already fed by a non-scan parent,
            # then resolved SDC specs, then macros/topological sources, then lowest in-degree.
            def _cycle_sort_key(u: tuple[int, int]) -> tuple[int, int, int, int, int, int, int]:
                rn, so, drv, is_mac, _id, is_topo, gsp = cand_by_key[u]
                p_info = _pick_parent_for_candidate(rn, drv, gsp)
                has_func_parent = p_info is not None and not _is_scan_clock(p_info[0])
                sdc_ready = (
                    gsp is not None
                    and (
                        not gsp.parent_clock
                        or _find_existing_clock_ci(gsp.parent_clock) is not None
                        or gsp.parent_clock.lower() not in pending_gen_keys_by_name_ci
                    )
                )
                return (
                    0 if has_func_parent else 1,
                    0 if sdc_ready else 1,
                    0 if (is_mac or is_topo) else 1,
                    in_deg[u],
                    p_info[2] if p_info is not None else 255,
                    rn,
                    so,
                )

            pick_key = min(unprocessed, key=_cycle_sort_key)

        unprocessed.remove(pick_key)
        r_net_idx, _spec_ord, drv_name, is_macro_drv, is_div_ff, _is_topo_src, gspec = cand_by_key[pick_key]
        drv_master = inst_info.get(drv_name, (0.0, 0.0, ""))[2] if drv_name else ""
        is_pll = bool(is_macro_drv and _PLL_MACRO_RE.search(f"{drv_name} {drv_master}"))
        root_pin_label = _format_root_pin_label(r_net_idx)

        parent_info = _pick_parent_for_candidate(r_net_idx, drv_name, gspec)
        if gspec is not None:
            p_clk = parent_info[0] if parent_info is not None else (_find_existing_clock_ci(gspec.parent_clock) if gspec.parent_clock else None)
            p_nid = parent_info[1] if parent_info is not None else -1
            p_depth = parent_info[2] if parent_info is not None else 0
            p_in_net = -1
            if p_clk is not None and p_nid >= 0:
                p_in_net = cut_in_net_by_key.get((r_net_idx, p_clk, p_nid), -1)
                if p_in_net < 0 and drv_name:
                    p_in_net = inst_in_net_by_key.get((drv_name, p_clk, p_nid), -1)
                    if p_in_net < 0:
                        drv_mac = _resolve_macro(drv_name)
                        if drv_mac is not None:
                            p_in_net = inst_in_net_by_key.get((drv_mac.inst_name, p_clk, p_nid), -1)
            all_p_clks = _collect_all_parents_for_candidate(r_net_idx, drv_name, gspec, p_clk)
            gen_rule = gspec.gen_rule or ("pll" if is_pll else ("macro" if is_macro_drv else "div"))
            if is_macro_drv or p_nid < 0:
                root_role = "root"
            elif is_div_ff:
                root_role = "div"
            else:
                inferred = _infer_role_from_master(drv_master)
                root_role = inferred if inferred != "logic" else "div"
            _run_clock_bfs(
                gspec.name,
                r_net_idx,
                root_pin_label=root_pin_label,
                parent_clk=p_clk,
                parent_clks=all_p_clks,
                parent_node_id=p_nid,
                parent_in_net_id=p_in_net,
                base_depth=p_depth,
                root_role=root_role,
                gen_rule=gen_rule,
                period_ns=gspec.period_ns,
                is_generated_override=True,
                clock_origin="sdc",
                drop_if_empty=True,
            )
        elif parent_info is not None:
            p_clk, p_nid, p_depth = parent_info
            p_in_net = cut_in_net_by_key.get((r_net_idx, p_clk, p_nid), -1)
            if p_in_net < 0 and drv_name:
                p_in_net = inst_in_net_by_key.get((drv_name, p_clk, p_nid), -1)
            all_p_clks = _collect_all_parents_for_candidate(r_net_idx, drv_name, None, p_clk)
            gen_rule = "pll" if is_pll else ("macro" if is_macro_drv else "div")
            clk_name = _alloc_internal_clock_name(r_net_idx, drv_name, gen_rule)
            _run_clock_bfs(
                clk_name,
                r_net_idx,
                root_pin_label=root_pin_label,
                parent_clk=p_clk,
                parent_clks=all_p_clks,
                parent_node_id=p_nid,
                parent_in_net_id=p_in_net,
                base_depth=p_depth,
                root_role="root" if is_macro_drv else "div",
                gen_rule=gen_rule,
                clock_origin="def",
                drop_if_empty=True,
            )
        else:
            tag = "pll" if is_pll else ("macro" if is_macro_drv else "clk")
            gen_rule = "pll" if is_pll else ("macro" if is_macro_drv else "")
            clk_name = _alloc_internal_clock_name(r_net_idx, drv_name, tag)
            _run_clock_bfs(
                clk_name,
                r_net_idx,
                root_pin_label=root_pin_label,
                parent_clk=None,
                parent_node_id=-1,
                base_depth=0,
                root_role="root",
                gen_rule=gen_rule,
                clock_origin="def",
                drop_if_empty=True,
            )

        for ch in dep_children[pick_key]:
            if ch in unprocessed:
                in_deg[ch] = max(0, in_deg[ch] - 1)

    # 2b) Under `sdc_strict` / `include_inferred`, preserve unmatched DEF ports & non-SDC internal
    #     macro/PLL/divider/topological nets as physical/unmatched-net diagnostics — and ONLY promote
    #     them into a clearly tagged opt-in `inferred_*` clock tier (never SDC master/generated!) when
    #     `resolved_policy == "include_inferred"`.
    if resolved_policy in ("sdc_strict", "include_inferred"):
        sdc_owned_nets: set[int] = set(master_specs_by_net) | set(gen_specs_by_net)
        for vset in visited_nets.values():
            sdc_owned_nets.update(vset)
        record_diag_routes = resolved_policy == "sdc_strict"

        for port_name, r_net_idx in unmatched_port_roots:
            if r_net_idx in sdc_owned_nets:
                continue
            rx, ry = pin_map.get(port_name, (0.0, 0.0))
            n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox = _measure_unmatched_physical_subtree(
                r_net_idx,
                stop_nets=sdc_owned_nets,
                record_routes=record_diag_routes,
                route_label=f"unmatched_port:{port_name}",
            )
            promoted_name = ""
            if resolved_policy == "include_inferred":
                base_p = port_name.strip()[:256]
                cand_name = base_p if (base_p and base_p not in data.clock_roots) else _alloc_internal_clock_name(
                    r_net_idx, port_name, "port"
                )
                ok = _run_clock_bfs(
                    cand_name,
                    r_net_idx,
                    root_pin_label=port_name,
                    gen_rule="inferred_port",
                    is_generated_override=False,
                    clock_origin="inferred_port",
                    is_inferred=True,
                    drop_if_empty=False,
                )
                if ok:
                    promoted_name = cand_name
            data.unmatched_clock_nets.append(RawCtsUnmatchedClockNet(
                kind="unmatched_port",
                source_pin=port_name[:256],
                net_name=clock_nets[r_net_idx][0].replace("\\", "").strip()[:256],
                source_is_public=True,
                root_x=round(rx, 4),
                root_y=round(ry, 4),
                bbox_um=bbox,
                parent_clocks=(),
                net_count=n_cnt,
                cell_count=c_cnt,
                sink_count=sk_cnt,
                macro_sink_count=msk_cnt,
                route_seg_count=seg_cnt,
                wirelength_um=wl_um,
                metal_layers=m_layers,
                promoted_clock=promoted_name,
            ))

        ordered_unmatched_internal = sorted(
            unmatched_internal_candidates,
            key=lambda it: (0 if it[2] else 1, it[0]),
        )
        inferred_seq_by_kind: dict[str, int] = {}
        for r_net_idx, drv_name, is_macro_drv, is_div_ff, _is_topo_src in ordered_unmatched_internal:
            if r_net_idx in sdc_owned_nets:
                continue
            drv_master = inst_info.get(drv_name, (0.0, 0.0, ""))[2] if drv_name else ""
            is_pll = bool(is_macro_drv and _PLL_MACRO_RE.search(f"{drv_name} {drv_master}"))
            um_kind: CtsUnmatchedClockKind = (
                "inferred_pll" if is_pll
                else ("inferred_macro" if is_macro_drv else ("inferred_divider" if is_div_ff else "inferred_source"))
            )
            root_pin_label = _format_root_pin_label(r_net_idx)
            drv_mac = _resolve_macro(drv_name)
            drv_inst_key = drv_mac.inst_name if drv_mac is not None else drv_name
            rx, ry = _pin_xy(
                drv_inst_key,
                net_driver_pin[r_net_idx],
                net_idx=r_net_idx,
                want_dir="out",
                fallback_xy=pin_map.get(drv_name, (0.0, 0.0)),
            )
            n_cnt, c_cnt, sk_cnt, msk_cnt, seg_cnt, wl_um, m_layers, bbox = _measure_unmatched_physical_subtree(
                r_net_idx,
                stop_nets=sdc_owned_nets,
                record_routes=record_diag_routes,
                route_label=f"{um_kind}:{root_pin_label or clock_nets[r_net_idx][0]}",
            )
            if sk_cnt == 0 and c_cnt == 0 and seg_cnt == 0:
                continue
            parent_info = _pick_parent_for_candidate(r_net_idx, drv_name, None)
            p_clk = parent_info[0] if parent_info is not None else None
            p_nid = parent_info[1] if parent_info is not None else -1
            p_depth = parent_info[2] if parent_info is not None else 0
            all_p_clks = _collect_all_parents_for_candidate(r_net_idx, drv_name, None, p_clk)
            promoted_name = ""
            if resolved_policy == "include_inferred":
                if is_macro_drv and root_pin_label:
                    base_inf = f"inferred:{root_pin_label}"[:256]
                else:
                    seq_k = inferred_seq_by_kind.get(um_kind, 0) + 1
                    inferred_seq_by_kind[um_kind] = seq_k
                    base_inf = f"{um_kind}_{seq_k}"
                cand_name = base_inf
                if cand_name in data.clock_roots:
                    seq_dup = 2
                    while f"{base_inf[:250]}_{seq_dup}" in data.clock_roots:
                        seq_dup += 1
                    cand_name = f"{base_inf[:250]}_{seq_dup}"
                ok = _run_clock_bfs(
                    cand_name,
                    r_net_idx,
                    root_pin_label=root_pin_label if is_macro_drv else cand_name,
                    parent_clk=None,
                    parent_clks=(),
                    parent_node_id=-1,
                    base_depth=0,
                    root_role="root" if is_macro_drv else "div",
                    gen_rule=um_kind,
                    is_generated_override=False,
                    clock_origin=um_kind,
                    is_inferred=True,
                    drop_if_empty=True,
                )
                if ok:
                    promoted_name = cand_name
            data.unmatched_clock_nets.append(RawCtsUnmatchedClockNet(
                kind=um_kind,
                source_pin=root_pin_label[:256],
                net_name=clock_nets[r_net_idx][0].replace("\\", "").strip()[:256],
                source_is_public=is_macro_drv,
                root_x=round(rx, 4),
                root_y=round(ry, 4),
                bbox_um=bbox,
                parent_clocks=all_p_clks,
                net_count=n_cnt,
                cell_count=c_cnt,
                sink_count=sk_cnt,
                macro_sink_count=msk_cnt,
                route_seg_count=seg_cnt,
                wirelength_um=wl_um,
                metal_layers=m_layers,
                promoted_clock=promoted_name,
            ))

    # 3) Recover SRAM CLK sinks driven by a clock-tree cell over a leaf net missing `+ USE CLOCK` (e.g. post-MBIST mux)
    _run_missing_sram_recovery()

    if not data.nodes and not data.sinks and not data.routes and not data.unmatched_clock_nets:
        return None
    return data


def _build_histogram(values: list[float], bins: int = 24) -> CtsHistogram | None:
    if not values:
        return None
    lo = min(values)
    hi = max(values)
    span = hi - lo
    if span <= 1e-6:
        return CtsHistogram(min_val=round(lo, 2), bin_width=1.0, counts=[len(values)])
    bw = max(0.5, span / bins)
    counts = [0] * bins
    for v in values:
        bi = int((v - lo) / bw)
        if bi >= bins:
            bi = bins - 1
        elif bi < 0:
            bi = 0
        counts[bi] += 1
    return CtsHistogram(min_val=round(lo, 2), bin_width=round(bw, 3), counts=counts)


def _merge_raw_cts(primary: RawCtsData | None, secondary: RawCtsData | None) -> RawCtsData | None:
    """Fuse EDA CTS timing/topology dump (`primary`) with DEF clock topology/routing/bounds (`secondary`).

    Supports two FC/ICC2/Innovus fusion modes without leaking scan/DFT or case-analysis-blocked branches:
    1. Full EDA topology (`primary.nodes` present): keeps EDA `nodes` + `sinks` (with arrival/skew/slew),
       and prunes DEF `+ USE CLOCK` `routes` down to nets reaching active EDA nodes/sinks.
    2. Sink-guided timing fusion (`primary.sinks` present without `primary.nodes`): matches DEF `sinks`
       strictly against EDA active sinks, injects EDA timing/flags onto matched DEF sinks (preserving
       DEF `parent_node_id`/LEF coords), retains any unmatched EDA sinks, and bottom-up prunes DEF
       `nodes` and `routes` to remove dead/scan branches.
    """
    if primary is None:
        return secondary
    if secondary is None:
        return primary

    use_pri_topo = bool(primary.nodes or primary.sinks)
    sink_guided_mode = bool(primary.sinks) and not bool(primary.nodes) and bool(secondary.nodes)
    merged_nodes = list(primary.nodes) if primary.nodes else list(secondary.nodes)
    merged_sinks = list(primary.sinks) if primary.sinks else list(secondary.sinks)

    sec_to_pri_clk: dict[str, str] = {}
    if use_pri_topo:
        pri_clocks: set[str] = set(primary.clock_roots)
        for nd in primary.nodes:
            pri_clocks.add(nd.clock)
        for sk in primary.sinks:
            pri_clocks.add(sk.clock)
        pri_ci_buckets: dict[str, list[str]] = {}
        for pc in pri_clocks:
            pri_ci_buckets.setdefault(pc.lower(), []).append(pc)
        pri_by_rpin: dict[str, list[str]] = {}
        for pc, (rpin, _rx, _ry) in primary.clock_roots.items():
            rp = (rpin or "").strip()
            if not rp:
                continue
            pri_by_rpin.setdefault(rp, []).append(pc)
            if "/" in rp:
                pri_by_rpin.setdefault(rp.rsplit("/", 1)[0], []).append(pc)

        sec_clocks_seen: set[str] = set(secondary.clock_roots)
        for nd in secondary.nodes:
            sec_clocks_seen.add(nd.clock)
        for sk in secondary.sinks:
            sec_clocks_seen.add(sk.clock)
        for rt in secondary.routes:
            sec_clocks_seen.add(rt.clock)

        for sc in sec_clocks_seen:
            if sc in pri_clocks:
                sec_to_pri_clk[sc] = sc
                continue
            ci_hits = pri_ci_buckets.get(sc.lower())
            if ci_hits and len(ci_hits) == 1:
                sec_to_pri_clk[sc] = ci_hits[0]
                continue
            srp = (secondary.clock_roots.get(sc, ("", 0.0, 0.0))[0] or "").strip()
            if srp:
                rp_hits = pri_by_rpin.get(srp)
                if not rp_hits and "/" in srp:
                    rp_hits = pri_by_rpin.get(srp.rsplit("/", 1)[0])
                if rp_hits and len(rp_hits) == 1:
                    sec_to_pri_clk[sc] = rp_hits[0]

    # Build primary active-instance index & prune/fuse DEF nodes and routes when primary provides topology/sinks
    keep_sec_nodes: set[int] = set()
    keep_sec_nets_by_clk: dict[str, set[int]] = {}
    matched_pri_clocks: set[str] = set()
    active_pri_clocks: set[str] = set()
    clocks_with_pri_hints: set[str] = set()

    if use_pri_topo and (sink_guided_mode or (not primary.routes and bool(secondary.routes))):
        for nd in primary.nodes:
            active_pri_clocks.add(nd.clock)
        for sk in primary.sinks:
            active_pri_clocks.add(sk.clock)
        anc_pri_q = list(active_pri_clocks)
        while anc_pri_q:
            cur_c = anc_pri_q.pop()
            pm = primary.clock_meta.get(cur_c)
            if pm is None:
                continue
            for pc in (pm.parent_clock, *pm.parent_clocks):
                if pc and pc not in active_pri_clocks:
                    active_pri_clocks.add(pc)
                    anc_pri_q.append(pc)

        pri_sink_by_clk_pin: dict[tuple[str, str, str], list[tuple[int, RawCtsSink]]] = {}
        pri_sink_by_clk_inst: dict[tuple[str, str], list[tuple[int, RawCtsSink]]] = {}
        for idx, sk in enumerate(primary.sinks):
            raw_inst = sk.macro_inst if (sk.is_macro and sk.macro_inst) else (sk.inst_hint or sk.macro_inst)
            norm_i = _norm_inst_key(raw_inst)
            if not norm_i or norm_i.upper() in _PLACEHOLDER_PIN_TOKENS:
                continue
            clocks_with_pri_hints.add(sk.clock)
            pin_up = (sk.pin_name or "CLK").strip().upper() or "CLK"
            pri_sink_by_clk_pin.setdefault((sk.clock, norm_i, pin_up), []).append((idx, sk))
            pri_sink_by_clk_inst.setdefault((sk.clock, norm_i), []).append((idx, sk))
            # Also index `inst/pin` split when caller passed pin full_name in `inst_hint`
            if "/" in norm_i:
                parent_i, tail_p = norm_i.rsplit("/", 1)
                if parent_i and tail_p:
                    pri_sink_by_clk_pin.setdefault((sk.clock, parent_i, tail_p.upper()), []).append((idx, sk))
                    pri_sink_by_clk_inst.setdefault((sk.clock, parent_i), []).append((idx, sk))

        pri_node_insts_by_clk: dict[str, set[str]] = {}
        for nd in primary.nodes:
            norm_i = _norm_inst_key(nd.inst_hint)
            if not norm_i or norm_i.upper() in _PLACEHOLDER_PIN_TOKENS:
                continue
            clocks_with_pri_hints.add(nd.clock)
            bucket = pri_node_insts_by_clk.setdefault(nd.clock, set())
            bucket.add(norm_i)
            if "/" in norm_i:
                bucket.add(norm_i.rsplit("/", 1)[0])

        pri_child_src_insts_by_parent: dict[str, set[str]] = {}
        for g_clk in active_pri_clocks:
            gm = primary.clock_meta.get(g_clk)
            if gm is None:
                continue
            parent_list = [pc for pc in (gm.parent_clock, *gm.parent_clocks) if pc]
            if not parent_list:
                continue
            src_tokens: list[str] = list(gm.source_pins)
            rpin = (primary.clock_roots.get(g_clk, ("", 0.0, 0.0))[0] or "").strip()
            if rpin:
                src_tokens.append(rpin)
            for st in src_tokens:
                ns = _norm_inst_key(st)
                if not ns or ns.upper() in _PLACEHOLDER_PIN_TOKENS:
                    continue
                cand_i = ns.rsplit("/", 1)[0] if "/" in ns else ns
                for pc in parent_list:
                    b = pri_child_src_insts_by_parent.setdefault(pc, set())
                    b.add(ns)
                    if cand_i:
                        b.add(cand_i)

        sec_node_by_id: dict[int, RawCtsNode] = {nd.node_id: nd for nd in secondary.nodes}

        def _mark_sec_node_ancestors(nid: int) -> None:
            cur = nid
            seen_walk: set[int] = set()
            while cur >= 0 and cur not in seen_walk:
                seen_walk.add(cur)
                s_nd = sec_node_by_id.get(cur)
                if s_nd is None:
                    break
                keep_sec_nodes.add(cur)
                if s_nd.in_net_id >= 0:
                    p_nd = sec_node_by_id.get(s_nd.parent_id) if s_nd.parent_id >= 0 else None
                    net_clk_raw = p_nd.clock if p_nd is not None else s_nd.clock
                    net_clk = sec_to_pri_clk.get(net_clk_raw, net_clk_raw)
                    keep_sec_nets_by_clk.setdefault(net_clk, set()).add(s_nd.in_net_id)
                    matched_pri_clocks.add(net_clk)
                cur = s_nd.parent_id

        def _match_pri_sink(p_clk: str, sec_sk: RawCtsSink) -> tuple[int, RawCtsSink] | None:
            cands_inst: list[str] = []
            if sec_sk.is_macro and sec_sk.macro_inst:
                nm = _norm_inst_key(sec_sk.macro_inst)
                if nm:
                    cands_inst.append(nm)
            if sec_sk.inst_hint:
                ni = _norm_inst_key(sec_sk.inst_hint)
                if ni and ni not in cands_inst:
                    cands_inst.append(ni)
            if not cands_inst:
                return None
            sec_pin_up = (sec_sk.pin_name or "CLK").strip().upper() or "CLK"
            for ci in cands_inst:
                exact = pri_sink_by_clk_pin.get((p_clk, ci, sec_pin_up))
                if exact:
                    return exact[0]
            for ci in cands_inst:
                by_inst = pri_sink_by_clk_inst.get((p_clk, ci))
                if not by_inst:
                    continue
                if not sec_sk.is_macro:
                    if len(by_inst) == 1:
                        return by_inst[0]
                    for item in by_inst:
                        cp = (item[1].pin_name or "CLK").strip().upper() or "CLK"
                        if cp == sec_pin_up or cp == "CLK" or sec_pin_up == "CLK":
                            return item
                elif len(by_inst) == 1:
                    cp = (by_inst[0][1].pin_name or "CLK").strip().upper() or "CLK"
                    if cp == "CLK" or sec_pin_up == "CLK":
                        return by_inst[0]
            return None

        consumed_pri_sink_idxs: set[int] = set()
        fused_sinks: list[RawCtsSink] = []
        for sec_sk in secondary.sinks:
            p_clk = sec_to_pri_clk.get(sec_sk.clock, sec_sk.clock)
            hit = _match_pri_sink(p_clk, sec_sk)
            if hit is None:
                continue
            fc_idx, fc_sk = hit
            consumed_pri_sink_idxs.add(fc_idx)
            matched_pri_clocks.add(p_clk)
            if sec_sk.in_net_id >= 0:
                keep_sec_nets_by_clk.setdefault(p_clk, set()).add(sec_sk.in_net_id)
            if sec_sk.parent_node_id >= 0:
                _mark_sec_node_ancestors(sec_sk.parent_node_id)
            if sink_guided_mode:
                use_x = sec_sk.x if (sec_sk.x != 0.0 or sec_sk.y != 0.0) else fc_sk.x
                use_y = sec_sk.y if (sec_sk.x != 0.0 or sec_sk.y != 0.0) else fc_sk.y
                fc_pin = (fc_sk.pin_name or "").strip()
                use_pin = fc_pin if (fc_pin and fc_pin.upper() != "CLK") else (sec_sk.pin_name or fc_pin or "CLK")
                fused_sinks.append(RawCtsSink(
                    parent_node_id=sec_sk.parent_node_id,
                    clock=p_clk,
                    x=use_x,
                    y=use_y,
                    depth=fc_sk.depth if fc_sk.depth > 0 else sec_sk.depth,
                    skew_group=fc_sk.skew_group or sec_sk.skew_group,
                    arrival_ps=fc_sk.arrival_ps,
                    skew_ps=fc_sk.skew_ps,
                    slew_ps=fc_sk.slew_ps,
                    is_macro=bool(sec_sk.is_macro or fc_sk.is_macro),
                    is_latch=bool(sec_sk.is_latch or fc_sk.is_latch),
                    macro_inst=sec_sk.macro_inst or fc_sk.macro_inst,
                    pin_name=use_pin,
                    bound=fc_sk.bound or sec_sk.bound,
                    expected_bound=fc_sk.expected_bound or sec_sk.expected_bound,
                    inst_hint=sec_sk.inst_hint or fc_sk.inst_hint,
                    out_of_bound=bool(fc_sk.out_of_bound or sec_sk.out_of_bound),
                    slew_violation=bool(fc_sk.slew_violation or sec_sk.slew_violation),
                    in_net_id=sec_sk.in_net_id,
                ))

        for s_nd in secondary.nodes:
            p_clk = sec_to_pri_clk.get(s_nd.clock, s_nd.clock)
            ni = _norm_inst_key(s_nd.inst_hint)
            if not ni:
                continue
            if (
                ni in pri_node_insts_by_clk.get(p_clk, ())
                or ni in pri_child_src_insts_by_parent.get(p_clk, ())
            ):
                matched_pri_clocks.add(p_clk)
                _mark_sec_node_ancestors(s_nd.node_id)

        if sink_guided_mode:
            if fused_sinks:
                unconsumed = [sk for idx, sk in enumerate(primary.sinks) if idx not in consumed_pri_sink_idxs]
                merged_sinks = fused_sinks + unconsumed
                merged_nodes = [
                    RawCtsNode(
                        node_id=nd.node_id,
                        parent_id=nd.parent_id if nd.parent_id in keep_sec_nodes else -1,
                        clock=sec_to_pri_clk.get(nd.clock, nd.clock),
                        x=nd.x,
                        y=nd.y,
                        depth=nd.depth,
                        role=nd.role,
                        skew_group=nd.skew_group,
                        arrival_ps=nd.arrival_ps,
                        slew_ps=nd.slew_ps,
                        fanout=nd.fanout,
                        bound=nd.bound,
                        expected_bound=nd.expected_bound,
                        inst_hint=nd.inst_hint,
                        reconvergent=nd.reconvergent,
                        slew_violation=nd.slew_violation,
                        in_net_id=nd.in_net_id,
                    )
                    for nd in secondary.nodes
                    if nd.node_id in keep_sec_nodes
                ]
            else:
                merged_nodes = []
                merged_sinks = list(primary.sinks)

    if primary.routes:
        merged_routes = list(primary.routes)
    elif use_pri_topo and secondary.routes:
        pruned_routes: list[RawCtsRoute] = []
        for rt in secondary.routes:
            p_clk = sec_to_pri_clk.get(rt.clock, rt.clock)
            if active_pri_clocks and p_clk not in active_pri_clocks:
                continue
            if (p_clk in clocks_with_pri_hints or p_clk in keep_sec_nets_by_clk) and p_clk in matched_pri_clocks:
                if rt.net_id >= 0 and rt.net_id not in keep_sec_nets_by_clk.get(p_clk, ()):
                    continue
            pruned_routes.append(RawCtsRoute(
                clock=p_clk,
                layer=rt.layer,
                x0=rt.x0,
                y0=rt.y0,
                x1=rt.x1,
                y1=rt.y1,
                depth=rt.depth,
                width_um=rt.width_um,
                is_trunk=rt.is_trunk,
                is_leaf=rt.is_leaf,
                is_ndr=rt.is_ndr,
                is_shield=rt.is_shield,
                net_id=rt.net_id,
                driver_node_id=rt.driver_node_id,
            ))
        merged_routes = pruned_routes
    else:
        merged_routes = list(secondary.routes)

    # Collect active clocks referenced by merged nodes/sinks/routes plus their ancestor chain
    active_clocks: set[str] = set()
    for nd in merged_nodes:
        active_clocks.add(nd.clock)
    for sk in merged_sinks:
        active_clocks.add(sk.clock)
    for rt in merged_routes:
        active_clocks.add(rt.clock)

    # Preserve ancestor clocks of any active clock so parent_clock_id / parent_clock_ids DAG stays intact
    anc_queue = list(active_clocks)
    while anc_queue:
        cur_c = anc_queue.pop()
        p_meta = primary.clock_meta.get(cur_c)
        s_meta = secondary.clock_meta.get(cur_c)
        cand_parents: list[str] = []
        if p_meta is not None:
            if p_meta.parent_clock:
                cand_parents.append(p_meta.parent_clock)
            cand_parents.extend(p_meta.parent_clocks)
        if s_meta is not None:
            if s_meta.parent_clock:
                cand_parents.append(s_meta.parent_clock)
            cand_parents.extend(s_meta.parent_clocks)
        for cand_p in cand_parents:
            if cand_p and cand_p not in active_clocks and (cand_p in primary.clock_roots or cand_p in secondary.clock_roots):
                active_clocks.add(cand_p)
                anc_queue.append(cand_p)

    # Keep physical primary clocks + all active clocks, while skipping source-less virtual clocks
    # (e.g. IO_*_VCLK with empty `sources` and 0 nodes/sinks/routes)
    referenced_clocks: set[str] = set(active_clocks)
    for cname, (rpin, _rx, _ry) in primary.clock_roots.items():
        if cname in referenced_clocks:
            continue
        p_meta = primary.clock_meta.get(cname)
        rpin_clean = (rpin or "").strip()
        has_sources = bool(rpin_clean and rpin_clean.upper() not in _PLACEHOLDER_PIN_TOKENS) or bool(
            p_meta is not None and p_meta.source_pins
        )
        if has_sources:
            referenced_clocks.add(cname)

    merged_clock_roots: dict[str, tuple[str, float, float]] = {}
    for k, v in secondary.clock_roots.items():
        if k in referenced_clocks:
            merged_clock_roots[k] = v
    for k, (p_rpin, p_rx, p_ry) in primary.clock_roots.items():
        if k not in referenced_clocks:
            continue
        sec_v = secondary.clock_roots.get(k)
        if sec_v is not None:
            s_rpin, s_rx, s_ry = sec_v
            use_rpin = p_rpin if (p_rpin and p_rpin.strip().upper() not in _PLACEHOLDER_PIN_TOKENS) else s_rpin
            if p_rx == 0.0 and p_ry == 0.0 and (s_rx != 0.0 or s_ry != 0.0):
                merged_clock_roots[k] = (use_rpin, s_rx, s_ry)
            else:
                merged_clock_roots[k] = (use_rpin, p_rx, p_ry)
        else:
            merged_clock_roots[k] = (p_rpin, p_rx, p_ry)

    merged_clock_meta: dict[str, RawCtsClockMeta] = {}
    for k, v in secondary.clock_meta.items():
        if k in referenced_clocks:
            merged_clock_meta[k] = v
    for k, pm in primary.clock_meta.items():
        if k not in referenced_clocks:
            continue
        sm = secondary.clock_meta.get(k)
        if sm is not None:
            if pm.clock_origin == "sdc" and not pm.is_inferred:
                # SDC (`primary`) is golden: never overwrite parent/is_generated from DEF (`secondary`).
                sdc_ps: list[str] = []
                if pm.parent_clock:
                    sdc_ps.append(pm.parent_clock)
                for pc in pm.parent_clocks:
                    if pc and pc not in sdc_ps:
                        sdc_ps.append(pc)
                merged_clock_meta[k] = RawCtsClockMeta(
                    parent_clock=pm.parent_clock if pm.is_generated else "",
                    parent_clocks=tuple(sdc_ps) if pm.is_generated else (),
                    is_generated=bool(pm.is_generated),
                    gen_rule=pm.gen_rule or (sm.gen_rule if pm.is_generated else ""),
                    period_ns=pm.period_ns if pm.period_ns is not None else sm.period_ns,
                    source_pins=pm.source_pins or sm.source_pins,
                    clock_origin="sdc",
                    is_inferred=False,
                )
            else:
                primary_p = pm.parent_clock or sm.parent_clock
                merged_ps: list[str] = []
                if primary_p:
                    merged_ps.append(primary_p)
                for pc in (*pm.parent_clocks, *sm.parent_clocks):
                    if pc and pc not in merged_ps:
                        merged_ps.append(pc)
                merged_clock_meta[k] = RawCtsClockMeta(
                    parent_clock=primary_p,
                    parent_clocks=tuple(merged_ps),
                    is_generated=False if pm.is_inferred else bool(pm.is_generated or (sm.is_generated and not sm.is_inferred)),
                    gen_rule=pm.gen_rule or sm.gen_rule,
                    period_ns=pm.period_ns if pm.period_ns is not None else sm.period_ns,
                    source_pins=pm.source_pins or sm.source_pins,
                    clock_origin=pm.clock_origin,
                    is_inferred=pm.is_inferred,
                )
        else:
            merged_clock_meta[k] = pm

    merged = RawCtsData(
        source_tool=primary.source_tool if primary.source_tool != "def" else secondary.source_tool,
        corner=primary.corner or secondary.corner,
        clock_roots=merged_clock_roots,
        clock_meta=merged_clock_meta,
        bounds=list(primary.bounds),
        nodes=merged_nodes,
        sinks=merged_sinks,
        routes=merged_routes,
        clock_policy=primary.clock_policy or secondary.clock_policy,
        unmatched_clock_nets=list(primary.unmatched_clock_nets) + list(secondary.unmatched_clock_nets),
        unmatched_routes=list(primary.unmatched_routes) + list(secondary.unmatched_routes),
    )
    if primary.nodes and secondary.routes and not primary.routes:
        merged.source_tool = "mixed" if primary.source_tool == "def" else primary.source_tool
    existing_b = {b.name for b in merged.bounds}
    for b in secondary.bounds:
        if b.name not in existing_b:
            merged.bounds.append(b)
            existing_b.add(b.name)
    return merged


def build_cts_pack_from_raw(
    raw: RawCtsData,
    *,
    scene: FloorplanScene,
    fp_ver: str,
    design_stage: str | None = None,
    routing_mode: CtsRoutingMode = "full",
    extra_bounds: list[RawCtsBound] | None = None,
    workers: int | None = None,
) -> BuiltCtsPack:
    """Quantize, anonymize, cross-check against Floorplan Bounds, and assemble `DAFPCTS1` v1 pack."""
    x0_die, y0_die, x1_die, y1_die = scene.die_bbox

    # 1. Merge Floorplan scene regions (`fence`/`guide`/`region`) + raw CTS bounds + extra bounds
    bounds_by_name: dict[str, RawCtsBound] = {}
    for reg in scene.regions:
        if reg.kind in ("blockage", "soft_blockage"):
            continue
        bt = reg.bound_type if reg.bound_type in ("fence", "guide", "soft", "exclusive", "movebound", "region") else "region"
        if reg.name in bounds_by_name:
            bounds_by_name[reg.name].polygons.append(list(reg.points))
        else:
            bounds_by_name[reg.name] = RawCtsBound(
                name=reg.name,
                bound_type=bt,  # type: ignore[arg-type]
                polygons=[list(reg.points)],
                member_patterns=list(reg.member_patterns),
            )
    for b in list(raw.bounds) + list(extra_bounds or []):
        if b.name in bounds_by_name:
            existing = bounds_by_name[b.name]
            existing.bound_type = b.bound_type
            if b.polygons:
                existing.polygons = list(b.polygons)
            if b.member_patterns:
                existing.member_patterns = list(b.member_patterns)
        else:
            bounds_by_name[b.name] = b

    bound_list = list(bounds_by_name.values())[:1000]

    rs_pack_mod = get_rust_accel()
    if rs_pack_mod is not None and hasattr(rs_pack_mod, "build_cts_pack_rows_rs"):
        rs_bounds_in = [(b.name, b.polygons, b.member_patterns) for b in bound_list]
        rs_macros_in = []
        for m in scene.macros:
            ow, oh = oriented_size(m.width, m.height, m.orient)
            mx0, my0, mx1, my1 = m.llx, m.lly, m.llx + ow, m.lly + oh
            wpoly = m.world_polygon() if (m.polygon and len(m.polygon) >= 3) else None
            if wpoly:
                mx0 = min(pt[0] for pt in wpoly)
                my0 = min(pt[1] for pt in wpoly)
                mx1 = max(pt[0] for pt in wpoly)
                my1 = max(pt[1] for pt in wpoly)
            rs_macros_in.append((m.inst_name, m.kind, mx0, my0, mx1, my1, wpoly))
        rs_clock_roots_in = [(cn, rpin, float(rx), float(ry)) for cn, (rpin, rx, ry) in raw.clock_roots.items()]
        rs_clock_meta_in = [
            (
                cn,
                cm.parent_clock,
                list(cm.parent_clocks),
                bool(cm.is_generated),
                cm.gen_rule,
                cm.period_ns,
                cm.clock_origin,
                bool(cm.is_inferred),
            )
            for cn, cm in raw.clock_meta.items()
        ]
        rs_nodes_in = [
            (
                nd.node_id,
                nd.parent_id,
                nd.clock,
                float(nd.x),
                float(nd.y),
                int(nd.depth),
                nd.role,
                nd.skew_group,
                nd.arrival_ps,
                nd.slew_ps,
                int(nd.fanout),
                nd.bound,
                nd.expected_bound,
                nd.inst_hint,
                bool(nd.reconvergent),
                bool(nd.slew_violation),
            )
            for nd in raw.nodes
        ]
        rs_sinks_in = [
            (
                sk.parent_node_id,
                sk.clock,
                float(sk.x),
                float(sk.y),
                int(sk.depth),
                sk.skew_group,
                sk.arrival_ps,
                sk.skew_ps,
                sk.slew_ps,
                bool(sk.is_macro),
                bool(sk.is_latch),
                sk.macro_inst,
                sk.pin_name,
                sk.bound,
                sk.expected_bound,
                sk.inst_hint,
                bool(sk.out_of_bound),
                bool(sk.slew_violation),
            )
            for sk in raw.sinks
        ]
        rs_routes_in = [
            (
                rt.clock,
                rt.layer,
                float(rt.x0),
                float(rt.y0),
                float(rt.x1),
                float(rt.y1),
                int(rt.depth),
                float(rt.width_um),
                bool(rt.is_trunk),
                bool(rt.is_leaf),
                bool(rt.is_ndr),
                bool(rt.is_shield),
            )
            for rt in raw.routes
        ]
        rs_out = rs_pack_mod.build_cts_pack_rows_rs(
            (float(x0_die), float(y0_die), float(x1_die), float(y1_die)),
            routing_mode,
            raw.clock_policy or "",
            rs_bounds_in,
            rs_macros_in,
            rs_clock_roots_in,
            rs_clock_meta_in,
            rs_nodes_in,
            rs_sinks_in,
            rs_routes_in,
        )
        clock_id_map_rs = {cn: cid for cid, cn in enumerate(rs_out["clock_names"])}
        clock_sets_rs = [
            CtsClockSet(id=sid, clock_ids=list(cids), primary_clock_id=pcid, depth_offsets=list(doffs))
            for sid, cids, pcid, doffs in rs_out["clock_sets"]
        ]
        clocks_summary_rs = [
            CtsClockSummary(
                id=cid,
                name=cname,
                root_pin=rpin,
                root_x=rx,
                root_y=ry,
                is_generated=is_gen,
                clock_origin=orig,  # type: ignore[arg-type]
                parent_clock_id=pcid,
                parent_clock_ids=list(pcids),
                master_clock_id=mcid,
                gen_rule=grule,
                period_ns=pns,
                source_tool=raw.source_tool,
                corner=raw.corner,
                has_timing=has_t,
                cell_count=ccnt,
                sink_count=skcnt,
                macro_sink_count=mskcnt,
                route_seg_count=rcnt,
                trunk_seg_count=tcnt,
                min_depth=mind,
                max_depth=maxd,
                min_latency_ps=minlat,
                median_latency_ps=medlat,
                max_latency_ps=maxlat,
                global_skew_ps=gsk,
                max_slew_ps=mslw,
                out_of_bound_sinks=oobcnt,
                depth_hist=list(dhist),
                latency_hist=(CtsHistogram(min_val=lh[0], bin_width=lh[1], counts=list(lh[2])) if lh else None),
                skew_hist=(CtsHistogram(min_val=sh[0], bin_width=sh[1], counts=list(sh[2])) if sh else None),
                skew_groups=list(sgs),
            )
            for (
                cid, cname, rpin, rx, ry, is_gen, orig, pcid, pcids, mcid, grule, pns, has_t,
                ccnt, skcnt, mskcnt, rcnt, tcnt, mind, maxd, minlat, medlat, maxlat, gsk, mslw,
                oobcnt, dhist, lh, sh, sgs,
            ) in rs_out["clocks_summary"]
        ]
        bounds_summary_rs = [
            CtsBoundSummary(
                id=bid,
                name=b.name,
                bound_type=b.bound_type,
                polygons=b.polygons,
                member_patterns=b.member_patterns[:64],
                sink_count=scnt,
                violation_sink_count=vcnt,
                clock_cell_count=ccnt,
            )
            for (bid, b), (scnt, vcnt, ccnt) in zip(enumerate(bound_list), rs_out["bounds_counts"])
        ]
        macro_sinks_rs = [
            CtsMacroSink(
                macro_inst=mi,
                pin_name=pn,
                clock_id=cid,
                parent_node_id=pnid,
                depth=dep,
                x=x,
                y=y,
                arrival_ps=arr,
                skew_ps=skw,
                slew_ps=slw,
                bound_id=bid,
                out_of_bound=oob,
            )
            for mi, pn, cid, pnid, dep, x, y, arr, skw, slw, bid, oob in rs_out["macro_sinks"]
        ]
        unmatched_summaries_rs: list[CtsUnmatchedClockSummary] = []
        anon_seq_rs: dict[str, int] = {}
        for um in raw.unmatched_clock_nets[:512]:
            if um.source_is_public and um.source_pin.strip():
                src_lbl = um.source_pin.strip()[:256]
            else:
                seq_n = anon_seq_rs.get(um.kind, 0) + 1
                anon_seq_rs[um.kind] = seq_n
                src_lbl = f"{um.kind}_{seq_n}"
            um_parent_ids = []
            for pc_name in um.parent_clocks:
                pc_id = clock_id_map_rs.get(pc_name)
                if pc_id is not None and pc_id not in um_parent_ids:
                    um_parent_ids.append(pc_id)
            promo_id = clock_id_map_rs.get(um.promoted_clock) if um.promoted_clock else None
            unmatched_summaries_rs.append(CtsUnmatchedClockSummary(
                kind=um.kind,
                source_label=src_lbl,
                root_x=round(um.root_x, 4),
                root_y=round(um.root_y, 4),
                bbox_um=um.bbox_um,
                parent_clock_ids=um_parent_ids[:64],
                net_count=max(0, um.net_count),
                cell_count=max(0, um.cell_count),
                sink_count=max(0, um.sink_count),
                macro_sink_count=max(0, um.macro_sink_count),
                route_seg_count=max(0, um.route_seg_count),
                wirelength_um=round(max(0.0, um.wirelength_um), 3),
                metal_layers=list(um.metal_layers[:32]),
                promoted_clock_id=promo_id,
            ))
        return build_cts_pack_artifacts(
            fp_ver=fp_ver,
            design_stage=design_stage,
            design_name=scene.design_name,
            source_tool=raw.source_tool,
            routing_mode=routing_mode,
            corner=raw.corner,
            die_bbox_um=scene.die_bbox,
            metal_layers=list(rs_out["metal_layers"]),
            wire_widths_um=list(rs_out["wire_widths"]),
            skew_groups=list(rs_out["skew_groups"]),
            clocks=clocks_summary_rs,
            clock_sets=clock_sets_rs,
            clock_policy=raw.clock_policy,
            unmatched_clock_nets=unmatched_summaries_rs,
            bounds=bounds_summary_rs,
            macro_sinks=macro_sinks_rs,
            node_rows=rs_out["node_rows"],
            sink_rows=rs_out["sink_rows"],
            sink_names=rs_out["sink_names"],
            route_rows=rs_out["route_rows"],
            unique_sink_count=int(rs_out["unique_sink_count"]),
            unique_macro_sink_count=int(rs_out["unique_macro_sink_count"]),
            unique_oob_sinks=int(rs_out["unique_oob_sinks"]),
            workers=workers,
        )

    bound_name_to_id = {b.name: idx for idx, b in enumerate(bound_list)}
    bound_bboxes = [
        (
            min(pt[0] for poly in b.polygons for pt in poly),
            min(pt[1] for poly in b.polygons for pt in poly),
            max(pt[0] for poly in b.polygons for pt in poly),
            max(pt[1] for poly in b.polygons for pt in poly),
        )
        for b in bound_list
    ]

    def _point_in_bound(bid: int, px: float, py: float) -> bool:
        bx0, by0, bx1, by1 = bound_bboxes[bid]
        if px < bx0 or px > bx1 or py < by0 or py > by1:
            return False
        return any(point_in_polygon(px, py, poly) for poly in bound_list[bid].polygons)

    def _resolve_bound(px: float, py: float, explicit_name: str, expected_name: str, inst_hint: str) -> tuple[int, bool]:
        exp_id = bound_name_to_id.get(expected_name, CTS_NO_BOUND) if expected_name else CTS_NO_BOUND
        if exp_id == CTS_NO_BOUND and explicit_name and explicit_name in bound_name_to_id:
            exp_id = bound_name_to_id[explicit_name]
        if exp_id == CTS_NO_BOUND and inst_hint:
            for bid, b in enumerate(bound_list):
                if b.member_patterns and any(fnmatch.fnmatch(inst_hint, pat) for pat in b.member_patterns):
                    exp_id = bid
                    break
        if exp_id != CTS_NO_BOUND:
            inside = _point_in_bound(exp_id, px, py)
            return exp_id, (not inside)
        # Spatial containment lookup when no explicit expected bound
        for bid in range(len(bound_list)):
            if _point_in_bound(bid, px, py):
                return bid, False
        return CTS_NO_BOUND, False

    # 2. Index clocks, skew groups, metal layers, widths
    clock_names: list[str] = []
    clock_id_map: dict[str, int] = {}

    def _get_clock_id(cname: str) -> int:
        c = (cname or "clk_default").strip()[:256]
        if c not in clock_id_map:
            clock_id_map[c] = len(clock_names)
            clock_names.append(c)
        return clock_id_map[c]

    for cn in raw.clock_roots:
        _get_clock_id(cn)
    for nd in raw.nodes:
        _get_clock_id(nd.clock)
    for sk in raw.sinks:
        _get_clock_id(sk.clock)
    for rt in raw.routes:
        _get_clock_id(rt.clock)

    skew_groups: list[str] = []
    sg_map: dict[str, int] = {}

    def _get_sg_id(sg: str) -> int:
        s = (sg or "").strip()[:120]
        if not s:
            return CTS_NO_SKEW_GROUP
        if s not in sg_map:
            if len(skew_groups) >= 512:
                return CTS_NO_SKEW_GROUP
            sg_map[s] = len(skew_groups)
            skew_groups.append(s)
        return sg_map[s]

    metal_layers: list[str] = []
    layer_map: dict[str, int] = {}
    wire_widths: list[float] = []
    width_map: dict[float, int] = {}

    def _get_layer_idx(lay: str) -> int:
        l = (lay or "M4").strip()[:32]
        if l not in layer_map:
            if len(metal_layers) >= 64:
                return 0
            layer_map[l] = len(metal_layers)
            metal_layers.append(l)
        return layer_map[l]

    def _get_width_idx(w: float) -> int:
        rw = round(max(0.0, w), 4)
        if rw not in width_map:
            if len(wire_widths) >= 256:
                return 0
            width_map[rw] = len(wire_widths)
            wire_widths.append(rw)
        return width_map[rw]

    # 2b. Resolve cycle-safe clock hierarchy DAG (`parent_clock_ids`) strictly from SDC declarations.
    #     DEF `+ USE CLOCK` node/clock_set transitions are physical wiring only and NEVER infer `parent`
    #     or `is_generated`. Clocks without explicit SDC declaration stay roots (`parent_clock_id=None`,
    #     `is_generated=False`), and SDC always wins on any DEF/SDC conflict.
    raw_parent_cids_by_cid: dict[int, list[int]] = {}
    is_gen_by_cid: dict[int, bool] = {}
    is_inferred_by_cid: dict[int, bool] = {}
    clock_origin_by_cid: dict[int, CtsClockOrigin] = {}
    gen_rule_by_cid: dict[int, str] = {}
    period_by_cid: dict[int, float | None] = {}
    default_origin: CtsClockOrigin = "def" if raw.clock_policy == "def_infer" else "sdc"

    # First pass: determine origin & inferred/SDC status for every clock
    for cid, cname in enumerate(clock_names):
        meta = raw.clock_meta.get(cname)
        origin = meta.clock_origin if meta is not None else default_origin
        is_inf = bool((meta and meta.is_inferred) or origin.startswith("inferred_"))
        is_inferred_by_cid[cid] = is_inf
        clock_origin_by_cid[cid] = origin
        gen_rule_by_cid[cid] = meta.gen_rule if meta else ""
        period_by_cid[cid] = meta.period_ns if meta else None

    # Second pass: populate `is_generated` and `parent_clock_ids` strictly from `clock_origin == "sdc"` declarations
    for cid, cname in enumerate(clock_names):
        meta = raw.clock_meta.get(cname)
        is_sdc = clock_origin_by_cid[cid] == "sdc" and not is_inferred_by_cid[cid]
        if not is_sdc:
            is_gen_by_cid[cid] = False
            raw_parent_cids_by_cid[cid] = []
            continue
        is_gen = bool(meta and meta.is_generated)
        is_gen_by_cid[cid] = is_gen
        p_list: list[int] = []
        if is_gen and meta is not None:
            if meta.parent_clock and meta.parent_clock in clock_id_map:
                p_id = clock_id_map[meta.parent_clock]
                if p_id != cid and clock_origin_by_cid[p_id] == "sdc" and not is_inferred_by_cid[p_id]:
                    p_list.append(p_id)
            for pc_name in meta.parent_clocks:
                if pc_name in clock_id_map:
                    pc_id = clock_id_map[pc_name]
                    if (
                        pc_id != cid
                        and pc_id not in p_list
                        and clock_origin_by_cid[pc_id] == "sdc"
                        and not is_inferred_by_cid[pc_id]
                    ):
                        p_list.append(pc_id)
        raw_parent_cids_by_cid[cid] = p_list

    # Build cycle-safe multi-parent DAG (`parent_cids_by_cid`) and primary representative parent (`parent_cid_by_cid`)
    parent_cids_by_cid: dict[int, list[int]] = {cid: [] for cid in range(len(clock_names))}

    def _can_reach_parent(start_cid: int, target_cid: int) -> bool:
        stack = [start_cid]
        seen_r: set[int] = set()
        while stack:
            cur = stack.pop()
            if cur == target_cid:
                return True
            if cur in seen_r:
                continue
            seen_r.add(cur)
            for nxt in parent_cids_by_cid.get(cur, ()):
                if nxt not in seen_r:
                    stack.append(nxt)
        return False

    for cid in range(len(clock_names)):
        for p_cid in raw_parent_cids_by_cid[cid]:
            if p_cid == cid or p_cid in parent_cids_by_cid[cid]:
                continue
            # Adding edge (cid -> parent p_cid) creates a cycle iff p_cid can already reach cid via parents
            if _can_reach_parent(p_cid, cid):
                continue
            parent_cids_by_cid[cid].append(p_cid)

    parent_cid_by_cid: dict[int, int | None] = {
        cid: (parent_cids_by_cid[cid][0] if parent_cids_by_cid[cid] else None)
        for cid in range(len(clock_names))
    }

    ancestors_by_cid: dict[int, set[int]] = {}
    for cid in range(len(clock_names)):
        anc: set[int] = set()
        stack = list(parent_cids_by_cid[cid])
        while stack:
            cur_c = stack.pop()
            if cur_c == cid or cur_c in anc:
                continue
            anc.add(cur_c)
            for nxt_p in parent_cids_by_cid.get(cur_c, ()):
                if nxt_p not in anc:
                    stack.append(nxt_p)
        ancestors_by_cid[cid] = anc

    def _resolve_master_cid(cid: int) -> int | None:
        cur = parent_cid_by_cid.get(cid)
        if cur is None:
            return None
        seen = {cid}
        top = cur
        while cur is not None and cur not in seen:
            seen.add(cur)
            top = cur
            cur = parent_cid_by_cid.get(cur)
        return top

    # 2b-ter. Multi-clock ownership set allocator (`CtsClockSet` with per-clock depth_offsets — zero row duplication)
    clock_sets: list[CtsClockSet] = []
    clock_set_id_by_key: dict[tuple[tuple[int, ...], tuple[int, ...]], int] = {}
    clock_set_members_by_id: dict[int, tuple[int, ...]] = {}
    clock_set_primary_by_id: dict[int, int] = {}
    clock_set_depth_offsets_by_id: dict[int, dict[int, int]] = {}
    next_clock_set_id = len(clock_names)

    def _is_scan_cid(cid: int) -> bool:
        cur: int | None = cid
        seen_s: set[int] = set()
        while cur is not None and cur not in seen_s:
            seen_s.add(cur)
            leaf = clock_names[cur].rsplit("/", 1)[-1]
            if _SCAN_CLK_RE.search(leaf):
                return True
            cur = parent_cid_by_cid.get(cur)
        return False

    def _effective_owner_cids(raw_cids: set[int]) -> tuple[int, ...]:
        if len(raw_cids) <= 1:
            return tuple(raw_cids)
        # Drop redundant ancestor clocks when a descendant clock in the same hierarchy also owns the element,
        # while retaining ALL parallel / sibling / independent MUX input clocks.
        pruned = [
            c for c in raw_cids
            if not any(c in ancestors_by_cid[other] for other in raw_cids if other != c)
        ]
        if not pruned:
            pruned = list(raw_cids)
        pruned.sort(key=lambda c: (1 if is_inferred_by_cid.get(c, False) else 0, 1 if _is_scan_cid(c) else 0, c))
        return tuple(pruned)

    def _assign_clock_owner(raw_cids: set[int], depths_by_cid: dict[int, int] | None = None) -> int:
        nonlocal next_clock_set_id
        eff = _effective_owner_cids(raw_cids)
        if len(eff) == 1:
            return eff[0]
        primary_cid = eff[0]
        offsets: tuple[int, ...] = ()
        if depths_by_cid:
            p_dep = depths_by_cid.get(primary_cid, 0)
            cand_offs = tuple(max(-255, min(255, depths_by_cid.get(c, p_dep) - p_dep)) for c in eff)
            if any(o != 0 for o in cand_offs):
                offsets = cand_offs
        key = (eff, offsets)
        existing = clock_set_id_by_key.get(key)
        if existing is not None:
            return existing
        if len(clock_sets) >= 2048 or next_clock_set_id > 65_534:
            # Fallback to same clock_ids with zero offsets if set table is saturated
            fallback_existing = clock_set_id_by_key.get((eff, ()))
            return fallback_existing if fallback_existing is not None else eff[0]
        sid = next_clock_set_id
        next_clock_set_id += 1
        clock_sets.append(
            CtsClockSet(
                id=sid,
                clock_ids=list(eff),
                primary_clock_id=primary_cid,
                depth_offsets=list(offsets),
            )
        )
        clock_set_id_by_key[key] = sid
        clock_set_members_by_id[sid] = eff
        clock_set_primary_by_id[sid] = primary_cid
        if offsets:
            clock_set_depth_offsets_by_id[sid] = {c: o for c, o in zip(eff, offsets)}
        return sid

    def _expand_cids(assigned_cid: int) -> tuple[int, ...]:
        return clock_set_members_by_id.get(assigned_cid, (assigned_cid,))

    def _primary_cid_of(assigned_cid: int) -> int:
        return clock_set_primary_by_id.get(assigned_cid, assigned_cid)

    def _effective_depth_for(assigned_cid: int, base_depth: int, member_cid: int) -> int:
        offs = clock_set_depth_offsets_by_id.get(assigned_cid)
        if not offs:
            return base_depth
        return max(0, min(255, base_depth + offs.get(member_cid, 0)))

    # 2b-bis. Normalize & resolve SRAM / Hard Macro sinks against `scene.macros`
    # so corporate dumps / DEF extracts with unflagged SRAMs, `inst/pin` paths, or
    # empty `macro_inst` still map cleanly into `CTS_SINK_FLAG_MACRO_CLK` and `macro_sinks`.
    scene_macro_by_exact = {m.inst_name: m for m in scene.macros}
    scene_macro_by_norm = {_norm_inst_key(m.inst_name): m for m in scene.macros}
    scene_macro_short_counts: dict[str, int] = {}
    scene_macro_by_short: dict[str, Any] = {}
    for m in scene.macros:
        short = _norm_inst_key(m.inst_name).rsplit("/", 1)[-1]
        scene_macro_short_counts[short] = scene_macro_short_counts.get(short, 0) + 1
        scene_macro_by_short[short] = m

    # Build fast 32x32 spatial grid over physical Hard Macros (`kind != "subblock"`; subblocks contain std-cell FFs)
    hard_macro_geoms: list[tuple[str, str, float, float, float, float, list[tuple[float, float]] | None]] = []
    hm_min_x = float("inf")
    hm_min_y = float("inf")
    hm_max_x = float("-inf")
    hm_max_y = float("-inf")
    for m in scene.macros:
        if m.kind == "subblock":
            continue
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mx0, my0, mx1, my1 = m.llx, m.lly, m.llx + ow, m.lly + oh
        wpoly = m.world_polygon() if (m.polygon and len(m.polygon) >= 3) else None
        if wpoly:
            mx0 = min(pt[0] for pt in wpoly)
            my0 = min(pt[1] for pt in wpoly)
            mx1 = max(pt[0] for pt in wpoly)
            my1 = max(pt[1] for pt in wpoly)
        hard_macro_geoms.append((m.inst_name, m.kind, mx0, my0, mx1, my1, wpoly))
        if mx0 < hm_min_x:
            hm_min_x = mx0
        if my0 < hm_min_y:
            hm_min_y = my0
        if mx1 > hm_max_x:
            hm_max_x = mx1
        if my1 > hm_max_y:
            hm_max_y = my1

    _HM_GRID = 32
    _hm_buckets: dict[tuple[int, int], list[int]] = {}
    _hm_span_x = max(1.0, hm_max_x - hm_min_x) if hard_macro_geoms else 1.0
    _hm_span_y = max(1.0, hm_max_y - hm_min_y) if hard_macro_geoms else 1.0
    for gi, (_iname, _mkind, gx0, gy0, gx1, gy1, _wp) in enumerate(hard_macro_geoms):
        pad = 2.0
        bx0 = max(0, min(_HM_GRID - 1, int(((gx0 - pad) - hm_min_x) / _hm_span_x * _HM_GRID)))
        bx1 = max(0, min(_HM_GRID - 1, int(((gx1 + pad) - hm_min_x) / _hm_span_x * _HM_GRID)))
        by0 = max(0, min(_HM_GRID - 1, int(((gy0 - pad) - hm_min_y) / _hm_span_y * _HM_GRID)))
        by1 = max(0, min(_HM_GRID - 1, int(((gy1 + pad) - hm_min_y) / _hm_span_y * _HM_GRID)))
        for bx in range(bx0, bx1 + 1):
            for by in range(by0, by1 + 1):
                _hm_buckets.setdefault((bx, by), []).append(gi)

    def _match_macro_by_name(raw_name: str, allow_short: bool) -> tuple[Any | None, str]:
        s = raw_name.strip()
        if not s or s in ("-", "NA"):
            return None, ""
        m = scene_macro_by_exact.get(s)
        if m is not None:
            return m, ""
        norm = _norm_inst_key(s)
        m = scene_macro_by_norm.get(norm)
        if m is not None:
            return m, ""
        if "/" in norm:
            parent_p, tail_p = norm.rsplit("/", 1)
            m = scene_macro_by_norm.get(parent_p)
            if m is not None and (allow_short or m.kind != "subblock"):
                return m, tail_p
        if allow_short:
            short = norm.rsplit("/", 1)[-1]
            if scene_macro_short_counts.get(short) == 1:
                return scene_macro_by_short[short], ""
            if "/" in norm:
                p_short = norm.rsplit("/", 1)[0].rsplit("/", 1)[-1]
                if scene_macro_short_counts.get(p_short) == 1:
                    return scene_macro_by_short[p_short], norm.rsplit("/", 1)[-1]
        return None, ""

    def _match_hard_macro_by_coord(px: float, py: float, margin: float) -> str:
        if not hard_macro_geoms:
            return ""
        if px < hm_min_x - margin or px > hm_max_x + margin or py < hm_min_y - margin or py > hm_max_y + margin:
            return ""
        bx = max(0, min(_HM_GRID - 1, int((px - hm_min_x) / _hm_span_x * _HM_GRID)))
        by = max(0, min(_HM_GRID - 1, int((py - hm_min_y) / _hm_span_y * _HM_GRID)))
        cands = _hm_buckets.get((bx, by))
        if not cands:
            return ""
        best_inst = ""
        best_dist = float("inf")
        for gi in cands:
            iname, _mkind, gx0, gy0, gx1, gy1, wpoly = hard_macro_geoms[gi]
            if margin <= 0.0:
                eps = min(0.05, (gx1 - gx0) * 0.01, (gy1 - gy0) * 0.01)
                if px <= gx0 + eps or px >= gx1 - eps or py <= gy0 + eps or py >= gy1 - eps:
                    continue
                if wpoly is not None and not point_in_polygon(px, py, wpoly, include_boundary=False):
                    continue
                return iname
            if px < gx0 - margin or px > gx1 + margin or py < gy0 - margin or py > gy1 + margin:
                continue
            dx = 0.0 if gx0 <= px <= gx1 else min(abs(px - gx0), abs(px - gx1))
            dy = 0.0 if gy0 <= py <= gy1 else min(abs(py - gy0), abs(py - gy1))
            if dx == 0.0 and dy == 0.0 and wpoly is not None:
                if point_in_polygon(px, py, wpoly, include_boundary=True):
                    return iname
            dist = dx * dx + dy * dy
            if dist <= margin * margin and dist < best_dist:
                best_dist = dist
                best_inst = iname
        return best_inst

    def _normalize_raw_sink(sk: RawCtsSink) -> RawCtsSink:
        matched_macro = None
        extracted_pin = ""
        for cand in (sk.macro_inst, sk.inst_hint):
            if cand:
                matched_macro, extracted_pin = _match_macro_by_name(cand, allow_short=sk.is_macro)
                if matched_macro is not None:
                    break
        resolved_is_macro = sk.is_macro
        resolved_macro_inst = sk.macro_inst
        resolved_pin = sk.pin_name
        if matched_macro is not None:
            resolved_is_macro = True
            resolved_macro_inst = matched_macro.inst_name
            if extracted_pin and (not resolved_pin or resolved_pin.upper() == "CLK"):
                resolved_pin = extracted_pin
        elif resolved_is_macro:
            if not resolved_macro_inst or resolved_macro_inst not in scene_macro_by_exact:
                by_xy = _match_hard_macro_by_coord(sk.x, sk.y, margin=2.0)
                if by_xy:
                    resolved_macro_inst = by_xy
        else:
            # Physical Hard Macros (SRAM/IP/Macro, never subblocks) cannot host std-cell FFs inside their interior
            by_xy = _match_hard_macro_by_coord(sk.x, sk.y, margin=0.0)
            if by_xy:
                resolved_is_macro = True
                resolved_macro_inst = by_xy
        if (
            resolved_is_macro == sk.is_macro
            and resolved_macro_inst == sk.macro_inst
            and resolved_pin == sk.pin_name
        ):
            return sk
        return RawCtsSink(
            parent_node_id=sk.parent_node_id,
            clock=sk.clock,
            x=sk.x,
            y=sk.y,
            depth=sk.depth,
            skew_group=sk.skew_group,
            arrival_ps=sk.arrival_ps,
            skew_ps=sk.skew_ps,
            slew_ps=sk.slew_ps,
            is_macro=resolved_is_macro,
            is_latch=False if resolved_is_macro else sk.is_latch,
            macro_inst=resolved_macro_inst if resolved_is_macro else "",
            pin_name=resolved_pin or "CLK",
            bound=sk.bound,
            expected_bound=sk.expected_bound,
            inst_hint=sk.inst_hint,
            out_of_bound=sk.out_of_bound,
            slew_violation=sk.slew_violation,
        )

    # 2c-nodes. Merge physical clock-tree cells reached by multiple MUX input clocks into a single node row
    #           owned by their `CtsClockSet`, and build `node_id_remap` for downstream parent links.
    #           Never merge a parentless root node (`parent_id < 0`) with a non-root node (`parent_id >= 0`),
    #           or merge roots across different pins / master-vs-generated tiers.
    node_groups_order: list[tuple[Any, ...]] = []
    node_groups: dict[tuple[Any, ...], list[tuple[int, RawCtsNode]]] = {}
    for nd in raw.nodes:
        cid = _get_clock_id(nd.clock)
        inst_k = nd.inst_hint.strip()
        if not inst_k:
            nkey: tuple[Any, ...] = ("N", nd.node_id)
        elif nd.parent_id < 0:
            rpin_k = (raw.clock_roots.get(nd.clock, ("", 0.0, 0.0))[0] or "").strip().lower()
            nkey = (
                "R",
                inst_k,
                rpin_k,
                int(is_gen_by_cid.get(cid, False)),
                quantize_coord_u16(nd.x, x0_die, x1_die),
                quantize_coord_u16(nd.y, y0_die, y1_die),
            )
        else:
            nkey = ("I", inst_k)
        grp = node_groups.get(nkey)
        if grp is None:
            node_groups[nkey] = [(cid, nd)]
            node_groups_order.append(nkey)
        else:
            grp.append((cid, nd))

    node_id_remap: dict[int, int] = {}
    merged_node_entries: list[tuple[int, RawCtsNode]] = []  # (assigned_cid, rep_node)
    for nkey in node_groups_order:
        grp = node_groups[nkey]
        if len(grp) == 1:
            cid, nd = grp[0]
            node_id_remap[nd.node_id] = nd.node_id
            merged_node_entries.append((cid, nd))
            continue
        owners = {c for c, _ in grp}
        node_depths_by_cid: dict[int, int] = {}
        for c, nd in grp:
            d = max(0, min(255, nd.depth))
            if c not in node_depths_by_cid or d < node_depths_by_cid[c]:
                node_depths_by_cid[c] = d
        assigned_cid = _assign_clock_owner(owners, node_depths_by_cid)
        primary_cid = _primary_cid_of(assigned_cid)
        rep_nd = next((nd for c, nd in grp if c == primary_cid), grp[0][1])
        base_nd_depth = node_depths_by_cid.get(primary_cid, rep_nd.depth)
        canon_nid = rep_nd.node_id
        for _c, nd in grp:
            node_id_remap[nd.node_id] = canon_nid
        # Preserve worst-case timing / flags across merged views of the same physical clock cell
        arr_best = rep_nd.arrival_ps
        slew_best = rep_nd.slew_ps
        fanout_best = rep_nd.fanout
        reconv = rep_nd.reconvergent
        slew_v = rep_nd.slew_violation
        sg_best = rep_nd.skew_group
        bnd_best = rep_nd.bound
        exp_bnd_best = rep_nd.expected_bound
        for _c, nd in grp:
            if nd.arrival_ps is not None and (arr_best is None or nd.arrival_ps > arr_best):
                arr_best = nd.arrival_ps
            if nd.slew_ps is not None and (slew_best is None or nd.slew_ps > slew_best):
                slew_best = nd.slew_ps
            if nd.fanout > fanout_best:
                fanout_best = nd.fanout
            reconv = reconv or nd.reconvergent
            slew_v = slew_v or nd.slew_violation
            if not sg_best and nd.skew_group:
                sg_best = nd.skew_group
            if not bnd_best and nd.bound:
                bnd_best = nd.bound
            if not exp_bnd_best and nd.expected_bound:
                exp_bnd_best = nd.expected_bound
        merged_nd = RawCtsNode(
            node_id=canon_nid,
            parent_id=rep_nd.parent_id,
            clock=clock_names[primary_cid],
            x=rep_nd.x,
            y=rep_nd.y,
            depth=base_nd_depth,
            role=rep_nd.role,
            skew_group=sg_best,
            arrival_ps=arr_best,
            slew_ps=slew_best,
            fanout=fanout_best,
            bound=bnd_best,
            expected_bound=exp_bnd_best,
            inst_hint=rep_nd.inst_hint,
            reconvergent=reconv,
            slew_violation=slew_v,
        )
        merged_node_entries.append((assigned_cid, merged_nd))

    # Remap parent_id on merged nodes cleanly (and guard against self-parenting)
    resolved_nodes: list[tuple[int, int, RawCtsNode]] = []  # (assigned_cid, mapped_parent_id, nd)
    for assigned_cid, nd in merged_node_entries:
        mapped_pid = node_id_remap.get(nd.parent_id, nd.parent_id) if nd.parent_id >= 0 else -1
        if mapped_pid == nd.node_id:
            mapped_pid = -1
        resolved_nodes.append((assigned_cid, mapped_pid, nd))

    # 2c-sinks. Merge physical sink pins across clocks:
    #   (a) Within the same clock: merge duplicate rows of the exact same physical pin.
    #   (b) Across ancestor -> descendant clocks: drop redundant ancestor rows when a descendant owns that pin.
    #   (c) Across parallel/sibling MUX input clocks: fuse into ONE physical sink row owned by their `CtsClockSet`.
    def _sink_physical_key(sk: RawCtsSink, qx: int, qy: int) -> tuple[Any, ...]:
        pin_up = (sk.pin_name or "CLK").strip().upper() or "CLK"
        if sk.is_macro and sk.macro_inst.strip():
            return ("M", sk.macro_inst.strip(), pin_up)
        if sk.inst_hint.strip():
            return ("I", sk.inst_hint.strip(), pin_up)
        return ("XY", qx, qy, int(bool(sk.is_macro)), int(bool(sk.is_latch)), pin_up)

    def _merge_duplicate_sink(prev: RawCtsSink, cand: RawCtsSink) -> RawCtsSink:
        arr = prev.arrival_ps
        if cand.arrival_ps is not None and (arr is None or cand.arrival_ps > arr):
            arr = cand.arrival_ps
        skew = prev.skew_ps
        if cand.skew_ps is not None and (skew is None or abs(cand.skew_ps) > abs(skew)):
            skew = cand.skew_ps
        slew = prev.slew_ps
        if cand.slew_ps is not None and (slew is None or cand.slew_ps > slew):
            slew = cand.slew_ps
        return RawCtsSink(
            parent_node_id=prev.parent_node_id if prev.parent_node_id >= 0 else cand.parent_node_id,
            clock=prev.clock,
            x=prev.x,
            y=prev.y,
            depth=max(prev.depth, cand.depth),
            skew_group=prev.skew_group or cand.skew_group,
            arrival_ps=arr,
            skew_ps=skew,
            slew_ps=slew,
            is_macro=bool(prev.is_macro or cand.is_macro),
            is_latch=bool(prev.is_latch or cand.is_latch),
            macro_inst=prev.macro_inst or cand.macro_inst,
            pin_name=prev.pin_name if prev.pin_name and prev.pin_name != "CLK" else (cand.pin_name or prev.pin_name or "CLK"),
            bound=prev.bound or cand.bound,
            expected_bound=prev.expected_bound or cand.expected_bound,
            inst_hint=prev.inst_hint or cand.inst_hint,
            out_of_bound=bool(prev.out_of_bound or cand.out_of_bound),
            slew_violation=bool(prev.slew_violation or cand.slew_violation),
        )

    phys_sink_order: list[tuple[Any, ...]] = []
    phys_sink_by_key: dict[tuple[Any, ...], tuple[int, int, dict[int, RawCtsSink]]] = {}
    for raw_sk in raw.sinks:
        sk = _normalize_raw_sink(raw_sk)
        cid = _get_clock_id(sk.clock)
        qx = quantize_coord_u16(sk.x, x0_die, x1_die)
        qy = quantize_coord_u16(sk.y, y0_die, y1_die)
        pkey = _sink_physical_key(sk, qx, qy)
        entry = phys_sink_by_key.get(pkey)
        if entry is None:
            phys_sink_by_key[pkey] = (qx, qy, {cid: sk})
            phys_sink_order.append(pkey)
        else:
            by_clk = entry[2]
            prev_sk = by_clk.get(cid)
            by_clk[cid] = sk if prev_sk is None else _merge_duplicate_sink(prev_sk, sk)

    deduped_sinks: list[tuple[int, int, int, int, int, RawCtsSink]] = []  # (assigned_cid, pid, qx, qy, mapped_pnid, sk)
    for pid, pkey in enumerate(phys_sink_order):
        qx, qy, by_clk = phys_sink_by_key[pkey]
        owners = set(by_clk.keys())
        eff = _effective_owner_cids(owners)
        sink_depths_by_cid = {c: max(0, min(255, by_clk[c].depth)) for c in eff}
        assigned_cid = _assign_clock_owner(owners, sink_depths_by_cid)
        primary_cid = eff[0]
        merged_sk = by_clk[primary_cid]
        base_sk_depth = sink_depths_by_cid[primary_cid]
        for other_cid in eff[1:]:
            merged_sk = _merge_duplicate_sink(merged_sk, by_clk[other_cid])
        if merged_sk.depth != base_sk_depth:
            merged_sk = RawCtsSink(
                parent_node_id=merged_sk.parent_node_id,
                clock=merged_sk.clock,
                x=merged_sk.x,
                y=merged_sk.y,
                depth=base_sk_depth,
                skew_group=merged_sk.skew_group,
                arrival_ps=merged_sk.arrival_ps,
                skew_ps=merged_sk.skew_ps,
                slew_ps=merged_sk.slew_ps,
                is_macro=merged_sk.is_macro,
                is_latch=merged_sk.is_latch,
                macro_inst=merged_sk.macro_inst,
                pin_name=merged_sk.pin_name,
                bound=merged_sk.bound,
                expected_bound=merged_sk.expected_bound,
                inst_hint=merged_sk.inst_hint,
                out_of_bound=merged_sk.out_of_bound,
                slew_violation=merged_sk.slew_violation,
            )
        mapped_pnid = node_id_remap.get(merged_sk.parent_node_id, merged_sk.parent_node_id) if merged_sk.parent_node_id >= 0 else -1
        deduped_sinks.append((assigned_cid, pid, qx, qy, mapped_pnid, merged_sk))

    # 3. Compute per-clock latency medians across every member clock of single & shared sinks
    clk_arrivals: dict[int, list[float]] = {}
    for assigned_cid, _pid, _qx, _qy, _pnid, sk in deduped_sinks:
        if sk.arrival_ps is not None:
            for m_cid in _expand_cids(assigned_cid):
                clk_arrivals.setdefault(m_cid, []).append(sk.arrival_ps)
    clk_median: dict[int, float] = {cid: statistics.median(vals) for cid, vals in clk_arrivals.items() if vals}
    clk_gskew: dict[int, float] = {cid: (max(vals) - min(vals)) for cid, vals in clk_arrivals.items() if vals}

    # Count downstream unique physical sinks per merged clock node (bottom-up accumulation; each physical sink appears once)
    children_map: dict[int, list[int]] = {}
    for _acid, mapped_pid, nd in resolved_nodes:
        if mapped_pid >= 0:
            children_map.setdefault(mapped_pid, []).append(nd.node_id)

    direct_sinks_per_node: dict[int, int] = {}
    for _acid, _pid, _qx, _qy, mapped_pnid, _sk in deduped_sinks:
        if mapped_pnid >= 0:
            direct_sinks_per_node[mapped_pnid] = direct_sinks_per_node.get(mapped_pnid, 0) + 1

    subtree_sinks_cache: dict[int, int] = {}

    def _count_subtree_sinks(nid: int, visiting: set[int]) -> int:
        if nid in subtree_sinks_cache:
            return subtree_sinks_cache[nid]
        if nid in visiting:
            return 0
        visiting.add(nid)
        tot = direct_sinks_per_node.get(nid, 0)
        for ch in children_map.get(nid, []):
            tot += _count_subtree_sinks(ch, visiting)
        visiting.remove(nid)
        subtree_sinks_cache[nid] = tot
        return tot

    for _acid, _mpid, nd in resolved_nodes:
        _count_subtree_sinks(nd.node_id, set())

    # 4. Quantize & pack nodes, sinks, routes + collect per-clock & per-bound aggregates
    bound_seen_pids: list[set[int]] = [set() for _ in bound_list]
    bound_seen_viol_pids: list[set[int]] = [set() for _ in bound_list]
    bound_seen_cells: list[set[tuple[str, Any]]] = [set() for _ in bound_list]

    clk_cell_cnt = [0] * len(clock_names)
    clk_sink_cnt = [0] * len(clock_names)
    clk_macro_cnt = [0] * len(clock_names)
    clk_route_cnt = [0] * len(clock_names)
    clk_trunk_cnt = [0] * len(clock_names)
    clk_oob_cnt = [0] * len(clock_names)
    clk_depths: list[list[int]] = [[] for _ in clock_names]
    clk_skews: list[list[float]] = [[] for _ in clock_names]
    clk_slews: list[list[float]] = [[] for _ in clock_names]
    clk_sgs: list[set[str]] = [set() for _ in clock_names]
    clk_root_xy: list[tuple[str, float, float]] = [("", x0_die, y0_die) for _ in clock_names]
    for cn, (rpin, rx, ry) in raw.clock_roots.items():
        if cn in clock_id_map:
            clk_root_xy[clock_id_map[cn]] = (rpin, rx, ry)

    node_rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int, int, int, int]] = []
    for assigned_cid, mapped_pid, nd in resolved_nodes:
        member_cids = _expand_cids(assigned_cid)
        sgid = _get_sg_id(nd.skew_group)
        if nd.skew_group:
            for m_cid in member_cids:
                clk_sgs[m_cid].add(nd.skew_group)
        bid, oob = _resolve_bound(nd.x, nd.y, nd.bound, nd.expected_bound, nd.inst_hint)
        if bid != CTS_NO_BOUND:
            inst_key = nd.inst_hint.strip()
            bound_seen_cells[bid].add(("I", inst_key) if inst_key else ("N", nd.node_id))
        role_id = CTS_ROLE_NAME_TO_ID.get(nd.role.lower(), CTS_ROLE_BUF)
        if role_id == CTS_ROLE_ROOT:
            for m_cid in member_cids:
                if clk_root_xy[m_cid][0] == "":
                    clk_root_xy[m_cid] = (clock_names[m_cid], nd.x, nd.y)
        arr_q = CTS_NO_TIMING_I32 if nd.arrival_ps is None else int(round(nd.arrival_ps * 10.0))
        slew_q = 0 if nd.slew_ps is None else min(65535, max(0, int(round(nd.slew_ps * 10.0))))
        flags = 0
        if nd.reconvergent:
            flags |= CTS_NODE_FLAG_RECONVERGENT
        if oob:
            flags |= CTS_NODE_FLAG_OUT_OF_BOUND
        if nd.slew_violation:
            flags |= CTS_NODE_FLAG_SLEW_VIOL
        depth = max(0, min(255, nd.depth))
        for m_cid in member_cids:
            clk_cell_cnt[m_cid] += 1
        node_rows.append((
            max(0, nd.node_id),
            mapped_pid,
            arr_q,
            subtree_sinks_cache.get(nd.node_id, 0),
            assigned_cid,
            sgid,
            quantize_coord_u16(nd.x, x0_die, x1_die),
            quantize_coord_u16(nd.y, y0_die, y1_die),
            slew_q,
            min(65535, max(0, nd.fanout)),
            bid,
            depth,
            role_id,
            flags,
        ))

    sink_rows: list[tuple[int, int, int, int, int, int, int, int, int, int, int]] = []
    sink_names: list[str] = []
    macro_sinks: list[CtsMacroSink] = []
    unique_pids: set[int] = set()
    unique_macro_pids: set[int] = set()
    unique_oob_pids: set[int] = set()
    for assigned_cid, pid, qx, qy, mapped_pnid, sk in deduped_sinks:
        member_cids = _expand_cids(assigned_cid)
        primary_cid = _primary_cid_of(assigned_cid)
        unique_pids.add(pid)
        sgid = _get_sg_id(sk.skew_group)
        if sk.skew_group:
            for m_cid in member_cids:
                clk_sgs[m_cid].add(sk.skew_group)
        bid, oob_calc = _resolve_bound(sk.x, sk.y, sk.bound, sk.expected_bound, sk.inst_hint)
        oob = bool(sk.out_of_bound or oob_calc)
        if bid != CTS_NO_BOUND:
            bound_seen_pids[bid].add(pid)
            if oob:
                bound_seen_viol_pids[bid].add(pid)
        if oob:
            for m_cid in member_cids:
                clk_oob_cnt[m_cid] += 1
            unique_oob_pids.add(pid)

        arr_ps = sk.arrival_ps
        skew_ps = sk.skew_ps
        if skew_ps is None and arr_ps is not None and primary_cid in clk_median:
            skew_ps = arr_ps - clk_median[primary_cid]
        arr_q = CTS_NO_TIMING_I32 if arr_ps is None else int(round(arr_ps * 10.0))
        if skew_ps is None:
            skew_q = CTS_NO_SKEW_I16
        else:
            skew_q = max(-32767, min(32767, int(round(skew_ps * 10.0))))
            for m_cid in member_cids:
                clk_skews[m_cid].append(skew_ps)
        slew_q = 0 if sk.slew_ps is None else min(65535, max(0, int(round(sk.slew_ps * 10.0))))
        if sk.slew_ps is not None:
            for m_cid in member_cids:
                clk_slews[m_cid].append(sk.slew_ps)

        gskew = clk_gskew.get(primary_cid, 0.0)
        is_outlier = bool(skew_ps is not None and abs(skew_ps) > max(12.0, gskew * 0.35))
        flags = 0
        if sk.is_macro:
            flags |= CTS_SINK_FLAG_MACRO_CLK
        if sk.is_latch:
            flags |= CTS_SINK_FLAG_LATCH
        if oob:
            flags |= CTS_SINK_FLAG_OUT_OF_BOUND
        if is_outlier:
            flags |= CTS_SINK_FLAG_SKEW_OUTLIER
        if sk.slew_violation:
            flags |= CTS_SINK_FLAG_SLEW_VIOL

        depth = max(0, min(255, sk.depth))
        for m_cid in member_cids:
            clk_sink_cnt[m_cid] += 1
            clk_depths[m_cid].append(_effective_depth_for(assigned_cid, depth, m_cid))
        sink_rows.append((
            mapped_pnid,
            arr_q,
            assigned_cid,
            sgid,
            qx,
            qy,
            skew_q,
            slew_q,
            bid,
            depth,
            flags,
        ))
        raw_sink_inst = sk.inst_hint.strip() if sk.inst_hint else ""
        if raw_sink_inst.upper() in _PLACEHOLDER_PIN_TOKENS:
            raw_sink_inst = ""
        if not raw_sink_inst and sk.is_macro and sk.macro_inst:
            raw_sink_inst = sk.macro_inst.strip()
        sink_names.append(raw_sink_inst)
        if sk.is_macro and sk.macro_inst:
            for m_cid in member_cids:
                clk_macro_cnt[m_cid] += 1
            unique_macro_pids.add(pid)
            macro_sinks.append(CtsMacroSink(
                macro_inst=sk.macro_inst[:512],
                pin_name=(sk.pin_name or "CLK")[:128],
                clock_id=assigned_cid,
                parent_node_id=mapped_pnid,
                depth=depth,
                x=round(sk.x, 4),
                y=round(sk.y, 4),
                arrival_ps=round(arr_ps, 2) if arr_ps is not None else None,
                skew_ps=round(skew_ps, 2) if skew_ps is not None else None,
                slew_ps=round(sk.slew_ps, 2) if sk.slew_ps is not None else None,
                bound_id=bid,
                out_of_bound=oob,
            ))

    if len(macro_sinks) > 4000:
        sram_inst_set = {m.inst_name for m in scene.macros if m.kind == "sram"}
        macro_sinks.sort(key=lambda ms: (0 if ms.macro_inst in sram_inst_set else 1, 0 if ms.out_of_bound else 1))
        macro_sinks = macro_sinks[:4000]

    # Merge physical route segments shared across multiple MUX input clocks into one row owned by their `CtsClockSet`
    route_rows: list[tuple[int, int, int, int, int, int, int, int, int]] = []
    if routing_mode != "none":
        route_order: list[tuple[int, int, int, int, int, int]] = []
        route_groups: dict[tuple[int, int, int, int, int, int], list[Any]] = {}
        for rt in raw.routes:
            if routing_mode == "trunk" and not rt.is_trunk:
                continue
            cid = _get_clock_id(rt.clock)
            lidx = _get_layer_idx(rt.layer)
            widx = _get_width_idx(rt.width_um)
            qx0 = quantize_coord_u16(rt.x0, x0_die, x1_die)
            qy0 = quantize_coord_u16(rt.y0, y0_die, y1_die)
            qx1 = quantize_coord_u16(rt.x1, x0_die, x1_die)
            qy1 = quantize_coord_u16(rt.y1, y0_die, y1_die)
            if (qx1, qy1) < (qx0, qy0):
                p0x, p0y, p1x, p1y = qx1, qy1, qx0, qy0
            else:
                p0x, p0y, p1x, p1y = qx0, qy0, qx1, qy1
            rflags = 0
            if rt.is_trunk:
                rflags |= CTS_ROUTE_FLAG_TRUNK
            if rt.is_leaf:
                rflags |= CTS_ROUTE_FLAG_LEAF
            if rt.is_ndr:
                rflags |= CTS_ROUTE_FLAG_NDR
            if rt.is_shield:
                rflags |= CTS_ROUTE_FLAG_SHIELD
            rdep = max(0, min(255, rt.depth))
            rkey = (lidx, p0x, p0y, p1x, p1y, widx)
            ent = route_groups.get(rkey)
            if ent is None:
                route_groups[rkey] = [{cid: rdep}, rflags]
                route_order.append(rkey)
            else:
                dmap = ent[0]
                if cid not in dmap or rdep < dmap[cid]:
                    dmap[cid] = rdep
                ent[1] |= rflags

        for rkey in route_order:
            lidx, p0x, p0y, p1x, p1y, widx = rkey
            r_depths_by_cid, rflags = route_groups[rkey]
            assigned_cid = _assign_clock_owner(set(r_depths_by_cid.keys()), r_depths_by_cid)
            primary_cid = _primary_cid_of(assigned_cid)
            rdep = r_depths_by_cid.get(primary_cid, min(r_depths_by_cid.values()))
            member_cids = _expand_cids(assigned_cid)
            is_trunk = bool(rflags & CTS_ROUTE_FLAG_TRUNK)
            for m_cid in member_cids:
                clk_route_cnt[m_cid] += 1
                if is_trunk:
                    clk_trunk_cnt[m_cid] += 1
            route_rows.append((
                assigned_cid,
                p0x,
                p0y,
                p1x,
                p1y,
                rdep,
                lidx,
                widx,
                rflags,
            ))

    # 5. Build clock & bound summaries (using deduplicated unique sink counts)
    clocks_summary: list[CtsClockSummary] = []
    for cid, cname in enumerate(clock_names):
        rpin, rx, ry = clk_root_xy[cid]
        arrs = clk_arrivals.get(cid, [])
        dlist = clk_depths[cid]
        max_d = max(dlist) if dlist else 0
        min_d = min(dlist) if dlist else 0
        dhist = [0] * min(128, max_d + 1)
        for dv in dlist:
            if dv < len(dhist):
                dhist[dv] += 1
        clocks_summary.append(CtsClockSummary(
            id=cid,
            name=cname,
            root_pin=rpin[:256],
            root_x=round(rx, 4),
            root_y=round(ry, 4),
            is_generated=is_gen_by_cid[cid],
            clock_origin=clock_origin_by_cid[cid],
            parent_clock_id=parent_cid_by_cid[cid],
            parent_clock_ids=parent_cids_by_cid[cid],
            master_clock_id=_resolve_master_cid(cid),
            gen_rule=gen_rule_by_cid[cid],
            period_ns=period_by_cid[cid],
            source_tool=raw.source_tool,
            corner=raw.corner,
            has_timing=bool(arrs),
            cell_count=clk_cell_cnt[cid],
            sink_count=clk_sink_cnt[cid],
            macro_sink_count=clk_macro_cnt[cid],
            route_seg_count=clk_route_cnt[cid],
            trunk_seg_count=clk_trunk_cnt[cid],
            min_depth=min_d,
            max_depth=max_d,
            min_latency_ps=round(min(arrs), 2) if arrs else None,
            median_latency_ps=round(clk_median[cid], 2) if cid in clk_median else None,
            max_latency_ps=round(max(arrs), 2) if arrs else None,
            global_skew_ps=round(clk_gskew[cid], 2) if cid in clk_gskew else None,
            max_slew_ps=round(max(clk_slews[cid]), 2) if clk_slews[cid] else None,
            out_of_bound_sinks=clk_oob_cnt[cid],
            depth_hist=dhist,
            latency_hist=_build_histogram(arrs, bins=24),
            skew_hist=_build_histogram(clk_skews[cid], bins=24),
            skew_groups=sorted(clk_sgs[cid])[:128],
        ))

    bounds_summary = [
        CtsBoundSummary(
            id=bid,
            name=b.name,
            bound_type=b.bound_type,
            polygons=b.polygons,
            member_patterns=b.member_patterns[:64],
            sink_count=len(bound_seen_pids[bid]),
            violation_sink_count=len(bound_seen_viol_pids[bid]),
            clock_cell_count=len(bound_seen_cells[bid]),
        )
        for bid, b in enumerate(bound_list)
    ]

    unmatched_summaries: list[CtsUnmatchedClockSummary] = []
    anon_seq_by_kind: dict[str, int] = {}
    for um in raw.unmatched_clock_nets[:512]:
        if um.source_is_public and um.source_pin.strip():
            src_lbl = um.source_pin.strip()[:256]
        else:
            seq_n = anon_seq_by_kind.get(um.kind, 0) + 1
            anon_seq_by_kind[um.kind] = seq_n
            src_lbl = f"{um.kind}_{seq_n}"
        um_parent_ids: list[int] = []
        for pc_name in um.parent_clocks:
            pc_id = clock_id_map.get(pc_name)
            if pc_id is not None and pc_id not in um_parent_ids:
                um_parent_ids.append(pc_id)
        promo_id = clock_id_map.get(um.promoted_clock) if um.promoted_clock else None
        unmatched_summaries.append(CtsUnmatchedClockSummary(
            kind=um.kind,
            source_label=src_lbl,
            root_x=round(um.root_x, 4),
            root_y=round(um.root_y, 4),
            bbox_um=um.bbox_um,
            parent_clock_ids=um_parent_ids[:64],
            net_count=max(0, um.net_count),
            cell_count=max(0, um.cell_count),
            sink_count=max(0, um.sink_count),
            macro_sink_count=max(0, um.macro_sink_count),
            route_seg_count=max(0, um.route_seg_count),
            wirelength_um=round(max(0.0, um.wirelength_um), 3),
            metal_layers=list(um.metal_layers[:32]),
            promoted_clock_id=promo_id,
        ))

    return build_cts_pack_artifacts(
        fp_ver=fp_ver,
        design_stage=design_stage,
        design_name=scene.design_name,
        source_tool=raw.source_tool,
        routing_mode=routing_mode,
        corner=raw.corner,
        die_bbox_um=scene.die_bbox,
        metal_layers=metal_layers,
        wire_widths_um=wire_widths,
        skew_groups=skew_groups,
        clocks=clocks_summary,
        clock_sets=clock_sets,
        clock_policy=raw.clock_policy,
        unmatched_clock_nets=unmatched_summaries,
        bounds=bounds_summary,
        macro_sinks=macro_sinks,
        node_rows=node_rows,
        sink_rows=sink_rows,
        sink_names=sink_names,
        route_rows=route_rows,
        unique_sink_count=len(unique_pids),
        unique_macro_sink_count=len(unique_macro_pids),
        unique_oob_sinks=len(unique_oob_pids),
        workers=workers,
    )


def _refine_raw_cts_cell_origins_to_pins(
    raw: RawCtsData,
    *,
    def_path: Path | None,
    scene: FloorplanScene,
    lef_pin_lookup: dict[str, _LefMasterPins],
    def_section_index: Any | None = None,
    workers: int | None = None,
) -> None:
    """Upgrade cell-origin / (0, 0) / macro-center coords in external CTS dumps to exact LEF pin or DEF coords.

    Also normalizes `inst/pin` hints (e.g. FC pin full names) into `(inst_hint, pin_name)`.
    Leaves any coordinate that is already placed at a physical pin untouched.
    """
    if not lef_pin_lookup and (def_path is None or not def_path.is_file()):
        return
    if not raw.nodes and not raw.sinks and not raw.clock_roots:
        return

    dbu = float(scene.stats.get("dbu") or 1000.0)
    inst_info: dict[str, tuple[float, float, str, str]] = {}
    macro_size_map: dict[str, tuple[float, float]] = {}
    macro_centers: dict[str, tuple[float, float]] = {}
    for m in scene.macros:
        m_tuple = (round(m.llx, 4), round(m.lly, 4), m.master, m.orient)
        norm_m = _norm_inst_key(m.inst_name)
        inst_info[m.inst_name] = m_tuple
        inst_info.setdefault(norm_m, m_tuple)
        macro_size_map[m.inst_name] = (m.width, m.height)
        macro_size_map.setdefault(norm_m, (m.width, m.height))
        ow, oh = oriented_size(m.width, m.height, m.orient)
        mc = (round(m.llx + ow * 0.5, 4), round(m.lly + oh * 0.5, 4))
        macro_centers[m.inst_name] = mc
        macro_centers.setdefault(norm_m, mc)

    def _split_inst_pin_hint(raw_hint: str, explicit_pin: str = "") -> tuple[str, str]:
        h = _norm_inst_key(raw_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS:
            return "", explicit_pin
        if h in inst_info:
            return h, explicit_pin
        if not explicit_pin and "/" in h:
            parent_h, tail_h = h.rsplit("/", 1)
            if parent_h in inst_info:
                return parent_h, tail_h
        return h, explicit_pin

    # Collect std-cell instance keys that might need DEF COMPONENTS lookup
    need_std_names: set[str] = set()
    for nd in raw.nodes:
        h = _norm_inst_key(nd.inst_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS or h in inst_info:
            continue
        need_std_names.add(h)
        if "/" in h:
            need_std_names.add(h.rsplit("/", 1)[0])
    for sk in raw.sinks:
        for cand in (sk.macro_inst, sk.inst_hint):
            h = _norm_inst_key(cand)
            if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS or h in inst_info:
                continue
            need_std_names.add(h)
            if "/" in h:
                need_std_names.add(h.rsplit("/", 1)[0])
    for rpin, _rx, _ry in raw.clock_roots.values():
        h = _norm_inst_key(rpin)
        if "/" in h:
            parent_h = h.rsplit("/", 1)[0]
            if parent_h and parent_h not in inst_info:
                need_std_names.add(parent_h)

    if need_std_names and def_path is not None and def_path.is_file():
        need_std_bytes = {nm.encode("utf-8", "ignore") for nm in need_std_names if nm}
        if need_std_bytes:
            comp_ranges = getattr(def_section_index, "comp_ranges", None) if def_section_index is not None else None
            inst_info.update(
                _scan_def_component_placements(
                    def_path,
                    need_std_bytes,
                    dbu,
                    comp_ranges=comp_ranges,
                    workers=workers,
                )
            )

    def _is_origin_or_macro_center(px: float, py: float, inst_key: str) -> bool:
        rec = inst_info.get(inst_key)
        if rec is None:
            return False
        llx, lly = rec[0], rec[1]
        is_mac = inst_key in macro_centers
        tol = 0.05 if is_mac else 0.02
        if abs(px - llx) <= tol and abs(py - lly) <= tol:
            return True
        if is_mac:
            mcx, mcy = macro_centers[inst_key]
            if abs(px - mcx) <= 0.05 and abs(py - mcy) <= 0.05:
                return True
        if px == 0.0 and py == 0.0 and (abs(llx) > 1.0 or abs(lly) > 1.0):
            return True
        return False

    def _lookup_inst_and_pin(raw_hint: str, explicit_pin: str = "") -> tuple[str, str]:
        h = _norm_inst_key(raw_hint)
        if not h or h.upper() in _PLACEHOLDER_PIN_TOKENS:
            return "", explicit_pin
        if h in inst_info:
            return h, explicit_pin
        if "/" in h:
            parent_h, tail_h = h.rsplit("/", 1)
            if parent_h in inst_info:
                if not explicit_pin or (explicit_pin.upper() == "CLK" and tail_h.upper() != "CLK"):
                    return parent_h, tail_h
                return parent_h, explicit_pin
        return _split_inst_pin_hint(raw_hint, explicit_pin)

    for nd in raw.nodes:
        inst_k, pin_hint = _lookup_inst_and_pin(nd.inst_hint)
        if inst_k and inst_k in inst_info and inst_k != _norm_inst_key(nd.inst_hint):
            nd.inst_hint = inst_k
        if not inst_k or not _is_origin_or_macro_center(nd.x, nd.y, inst_k):
            continue
        pin_xy: tuple[float, float] | None = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="out",
                require_pin_match=True,
            )
            if pin_xy is None:
                pin_xy = _resolve_pin_world_xy(
                    inst_k,
                    pin_hint,
                    inst_info=inst_info,
                    macro_size_map=macro_size_map,
                    lef_pin_lookup=lef_pin_lookup,
                    want_dir="in",
                    require_pin_match=True,
                )
        if pin_xy is None and nd.x == 0.0 and nd.y == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - nd.x) > 0.01 or abs(pin_xy[1] - nd.y) > 0.01):
            nd.x, nd.y = pin_xy

    for sk in raw.sinks:
        inst_k = ""
        pin_hint = sk.pin_name if (sk.pin_name and sk.pin_name.upper() not in _PLACEHOLDER_PIN_TOKENS) else ""
        for cand in (sk.macro_inst, sk.inst_hint):
            if not cand:
                continue
            ik, ph = _lookup_inst_and_pin(cand, pin_hint)
            if ik and ik in inst_info:
                inst_k = ik
                pin_hint = ph
                if ik != _norm_inst_key(sk.inst_hint):
                    sk.inst_hint = ik
                if sk.is_macro and sk.macro_inst and ik != _norm_inst_key(sk.macro_inst):
                    sk.macro_inst = ik
                if pin_hint and pin_hint != sk.pin_name:
                    sk.pin_name = pin_hint
                break
        if not inst_k or not _is_origin_or_macro_center(sk.x, sk.y, inst_k):
            continue
        pin_xy = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="in",
                require_pin_match=True,
            )
        if pin_xy is None and sk.x == 0.0 and sk.y == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - sk.x) > 0.01 or abs(pin_xy[1] - sk.y) > 0.01):
            sk.x, sk.y = pin_xy

    for cname, (rpin, rx, ry) in list(raw.clock_roots.items()):
        if not rpin or "/" not in rpin:
            continue
        inst_k, pin_hint = _lookup_inst_and_pin(rpin)
        if not inst_k or not _is_origin_or_macro_center(rx, ry, inst_k):
            continue
        pin_xy = None
        if lef_pin_lookup:
            pin_xy = _resolve_pin_world_xy(
                inst_k,
                pin_hint,
                inst_info=inst_info,
                macro_size_map=macro_size_map,
                lef_pin_lookup=lef_pin_lookup,
                want_dir="out",
                require_pin_match=True,
            )
        if pin_xy is None and rx == 0.0 and ry == 0.0 and inst_k in inst_info:
            rec = inst_info[inst_k]
            pin_xy = (rec[0], rec[1])
        if pin_xy is not None and (abs(pin_xy[0] - rx) > 0.01 or abs(pin_xy[1] - ry) > 0.01):
            raw.clock_roots[cname] = (rpin, pin_xy[0], pin_xy[1])


def _overlay_cts_dump_on_corporate(dump_raw: RawCtsData, corp_raw: RawCtsData) -> RawCtsData:
    """Overlay an explicit CLI `--cts-dump` (`dump_raw`) on top of corporate extractor output (`corp_raw`).

    Explicit `--cts-dump` is authoritative for scenario topology/sinks/timing (`nodes`, `sinks`, `routes`,
    `source_tool`, `corner`). Corporate extractor metadata (`clock_roots`/`clock_meta` for matching clocks
    and their ancestors, plus `bounds`) enriches missing fields without re-introducing unrelated clocks
    (such as inactive scan clocks) or overriding dump sinks/pruning.
    """
    corp_roots_ci: dict[str, list[str]] = {}
    for ck in corp_raw.clock_roots:
        corp_roots_ci.setdefault(ck.lower(), []).append(ck)
    corp_meta_ci: dict[str, list[str]] = {}
    for ck in corp_raw.clock_meta:
        corp_meta_ci.setdefault(ck.lower(), []).append(ck)

    def _find_corp_key(cname: str) -> str | None:
        if cname in corp_raw.clock_roots or cname in corp_raw.clock_meta:
            return cname
        low = cname.lower()
        r_hits = corp_roots_ci.get(low)
        if r_hits and len(r_hits) == 1:
            return r_hits[0]
        m_hits = corp_meta_ci.get(low)
        if m_hits and len(m_hits) == 1:
            return m_hits[0]
        return None

    dump_clocks_order: list[str] = []
    dump_clocks_set: set[str] = set()

    def _add_dump_clk(cn: str) -> None:
        s = (cn or "").strip()
        if s and s not in dump_clocks_set:
            dump_clocks_set.add(s)
            dump_clocks_order.append(s)

    for ck in dump_raw.clock_roots:
        _add_dump_clk(ck)
    for ck in dump_raw.clock_meta:
        _add_dump_clk(ck)
    for nd in dump_raw.nodes:
        _add_dump_clk(nd.clock)
    for sk in dump_raw.sinks:
        _add_dump_clk(sk.clock)
    for rt in dump_raw.routes:
        _add_dump_clk(rt.clock)

    merged_clock_roots: dict[str, tuple[str, float, float]] = {}
    merged_clock_meta: dict[str, RawCtsClockMeta] = {}

    if dump_clocks_order:
        # Include ancestor clocks declared in dump or corporate metadata for dump's active clocks only
        queue = list(dump_clocks_order)
        while queue:
            cur = queue.pop(0)
            dm = dump_raw.clock_meta.get(cur)
            ck_corp = _find_corp_key(cur)
            cm = corp_raw.clock_meta.get(ck_corp) if ck_corp is not None else None
            cand_parents: list[str] = []
            if dm is not None:
                if dm.parent_clock:
                    cand_parents.append(dm.parent_clock)
                cand_parents.extend(dm.parent_clocks)
            if cm is not None and (dm is None or (not dm.parent_clock and not dm.parent_clocks)):
                if cm.parent_clock:
                    cand_parents.append(cm.parent_clock)
                cand_parents.extend(cm.parent_clocks)
            for pc in cand_parents:
                pc_clean = _clean_opt_token(pc)
                if not pc_clean:
                    continue
                if pc_clean not in dump_clocks_set:
                    if pc_clean in dump_raw.clock_roots or pc_clean in dump_raw.clock_meta or _find_corp_key(pc_clean) is not None:
                        _add_dump_clk(pc_clean)
                        queue.append(pc_clean)

        for cname in dump_clocks_order:
            d_root = dump_raw.clock_roots.get(cname)
            ck_corp = _find_corp_key(cname)
            c_root = corp_raw.clock_roots.get(ck_corp) if ck_corp is not None else None
            if d_root is not None and c_root is not None:
                d_pin = _clean_opt_token(d_root[0])
                c_pin = _clean_opt_token(c_root[0])
                use_pin = d_pin or c_pin
                use_x = d_root[1] if (d_root[1] != 0.0 or d_root[2] != 0.0) else c_root[1]
                use_y = d_root[2] if (d_root[1] != 0.0 or d_root[2] != 0.0) else c_root[2]
                merged_clock_roots[cname] = (use_pin, use_x, use_y)
            elif d_root is not None:
                merged_clock_roots[cname] = d_root
            elif c_root is not None:
                merged_clock_roots[cname] = c_root

            dm = dump_raw.clock_meta.get(cname)
            cm = corp_raw.clock_meta.get(ck_corp) if ck_corp is not None else None
            if dm is not None and cm is not None:
                use_parent = dm.parent_clock or cm.parent_clock
                merged_ps: list[str] = []
                if use_parent:
                    merged_ps.append(use_parent)
                for pc in (*(dm.parent_clocks or ()), *(cm.parent_clocks if not dm.parent_clocks else ())):
                    if pc and pc not in merged_ps:
                        merged_ps.append(pc)
                merged_clock_meta[cname] = RawCtsClockMeta(
                    parent_clock=use_parent,
                    parent_clocks=tuple(merged_ps),
                    is_generated=bool(dm.is_generated or (cm.is_generated and bool(use_parent))),
                    gen_rule=dm.gen_rule or cm.gen_rule,
                    period_ns=dm.period_ns if dm.period_ns is not None else cm.period_ns,
                    source_pins=dm.source_pins or cm.source_pins,
                    clock_origin=dm.clock_origin,
                    is_inferred=dm.is_inferred,
                )
            elif dm is not None:
                merged_clock_meta[cname] = dm
            elif cm is not None:
                merged_clock_meta[cname] = cm
    else:
        merged_clock_roots = dict(corp_raw.clock_roots)
        merged_clock_meta = dict(corp_raw.clock_meta)

    if dump_raw.nodes:
        merged_nodes = list(dump_raw.nodes)
        merged_sinks = list(dump_raw.sinks) if dump_raw.sinks else list(corp_raw.sinks)
    elif dump_raw.sinks:
        # Preserve sink-guided mode (no corporate nodes injected) so DEF reconstructs & prunes tree nodes.
        merged_nodes = []
        merged_sinks = list(dump_raw.sinks)
    else:
        merged_nodes = list(corp_raw.nodes)
        merged_sinks = list(corp_raw.sinks)

    merged_routes = list(dump_raw.routes) if dump_raw.routes else list(corp_raw.routes)

    merged_bounds = list(dump_raw.bounds)
    seen_bounds = {b.name for b in merged_bounds}
    for b in corp_raw.bounds:
        if b.name not in seen_bounds:
            merged_bounds.append(b)
            seen_bounds.add(b.name)

    has_dump_topo = bool(dump_raw.nodes or dump_raw.sinks)
    return RawCtsData(
        source_tool=dump_raw.source_tool if dump_raw.source_tool != "def" else corp_raw.source_tool,
        corner=dump_raw.corner or corp_raw.corner,
        clock_roots=merged_clock_roots,
        clock_meta=merged_clock_meta,
        bounds=merged_bounds,
        nodes=merged_nodes,
        sinks=merged_sinks,
        routes=merged_routes,
        clock_policy=dump_raw.clock_policy or corp_raw.clock_policy,
        unmatched_clock_nets=list(dump_raw.unmatched_clock_nets) if has_dump_topo else (
            list(dump_raw.unmatched_clock_nets) + list(corp_raw.unmatched_clock_nets)
        ),
        unmatched_routes=list(dump_raw.unmatched_routes) if has_dump_topo else (
            list(dump_raw.unmatched_routes) + list(corp_raw.unmatched_routes)
        ),
    )


def extract_and_build_cts_pack(
    *,
    def_path: Path | None,
    lef_paths: list[Path],
    scene: FloorplanScene,
    project: str,
    block: str,
    fp_ver: str,
    design_stage: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    cts_dump_path: Path | None = None,
    cts_bounds_path: Path | None = None,
    routing_mode: CtsRoutingMode = "full",
    clock_policy: CtsClockPolicy = "auto",
    extractor: FloorplanCtsExtractor | None = None,
    lef_macros: dict[str, dict[str, Any]] | None = None,
    def_section_index: Any | None = None,
    pre_extracted_clock_net_stmts: Sequence[bytes] | None = None,
    workers: int | None = None,
) -> BuiltCtsPack | None:
    """High-level VWP orchestrator fusing corporate extractor / `--cts-dump` / DEF `+ USE CLOCK` into `DAFPCTS1`."""
    work_dir = (cts_dump_path or def_path or Path(".")).resolve().parent
    corp_raw: RawCtsData | None = None
    if extractor is not None:
        call_with_supported_kwargs(
            extractor.prepare,
            work_dir=work_dir,
            project=project,
            block=block,
            fp_ver=fp_ver,
            def_path=def_path,
            lef_paths=lef_paths,
            scene=scene,
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            cts_dump_path=cts_dump_path,
        )
        corp_raw = call_with_supported_kwargs(
            extractor.extract,
            work_dir=work_dir,
            project=project,
            block=block,
            fp_ver=fp_ver,
            def_path=def_path,
            lef_paths=lef_paths,
            scene=scene,
            routing_mode=routing_mode,
            clock_policy=clock_policy,
            design_stage=design_stage,
            net_ver=net_ver,
            revision=revision,
            layout=layout,
            eco_num=eco_num,
            cts_dump_path=cts_dump_path,
        )
    dump_raw: RawCtsData | None = None
    if cts_dump_path is not None and cts_dump_path.is_file():
        dump_raw = parse_cts_dump_file(cts_dump_path)

    if dump_raw is not None and corp_raw is not None:
        primary: RawCtsData | None = _overlay_cts_dump_on_corporate(dump_raw, corp_raw)
    elif dump_raw is not None:
        primary = dump_raw
    else:
        primary = corp_raw

    resolved_lef_macros = _ensure_lef_macros_with_pins(lef_paths, lef_macros)
    if primary is not None and (resolved_lef_macros or (def_path is not None and def_path.is_file())):
        lef_pin_lookup = _build_lef_pin_lookup(resolved_lef_macros) if resolved_lef_macros else {}
        _refine_raw_cts_cell_origins_to_pins(
            primary,
            def_path=def_path,
            scene=scene,
            lef_pin_lookup=lef_pin_lookup,
            def_section_index=def_section_index,
            workers=workers,
        )

    # Supplement with DEF `+ USE CLOCK` topology/routes whenever DEF is present and nodes or routes are missing.
    # Pass clock source pins from `primary` (CTS dump / corporate extractor) into `clock_specs` so DEF BFS
    # hands off subtree & route ownership at each generated clock's exact `inst/pin` (skipping virtual clocks).
    def_raw: RawCtsData | None = None
    if def_path is not None and def_path.is_file():
        need_def_topo = primary is None or (not primary.nodes)
        need_def_routes = routing_mode != "none" and (primary is None or not primary.routes)
        if need_def_topo or need_def_routes:
            derived_specs = _clock_specs_from_raw(primary) if primary is not None else None
            effective_def_policy: CtsClockPolicy = clock_policy
            if effective_def_policy == "auto" and primary is not None and (primary.clock_roots or primary.clock_meta):
                effective_def_policy = "sdc_strict"
            def_raw = extract_cts_from_def(
                def_path,
                scene,
                routing_mode=routing_mode,
                lef_paths=lef_paths,
                lef_macros=resolved_lef_macros or None,
                clock_specs=derived_specs or None,
                clock_policy=effective_def_policy,
                def_section_index=def_section_index,
                pre_extracted_clock_net_stmts=pre_extracted_clock_net_stmts,
                workers=workers,
            )

    fused = _merge_raw_cts(primary, def_raw)
    if fused is None:
        return None
    extra_bounds = parse_cts_bounds_file(cts_bounds_path) if (cts_bounds_path and cts_bounds_path.is_file()) else None
    return build_cts_pack_from_raw(
        fused,
        scene=scene,
        fp_ver=fp_ver,
        design_stage=design_stage,
        routing_mode=routing_mode,
        extra_bounds=extra_bounds,
        workers=workers,
    )
