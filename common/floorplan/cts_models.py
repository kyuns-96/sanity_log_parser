"""CTS extractor data models, constants, clock-spec helpers, and corporate ABC contract.

SECURITY BOUNDARY:
- Raw DEF/LEF/EDA dumps remain local on VWP and are NEVER uploaded.
- `FloorplanCtsExtractor` is the protected corporate adapter ABC implemented under
  `vwp/integration/company_floorplan/` and wired in `vwp/integration/corporate_floorplan.py`.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
import re
from typing import Any, Literal

from .cts_pack import (
    CtsClockOrigin,
    CtsClockPolicyMode,
    CtsUnmatchedClockKind,
)
from .models import FloorplanScene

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

_PLACEHOLDER_PIN_TOKENS = frozenset({"", "-", "NA", "N/A", "NONE", "NULL"})

_PREFERRED_CLK_OUT_PINS: frozenset[str] = frozenset({
    "GCLK", "GCK", "ECK", "CLKOUT", "CKOUT", "CLK_OUT", "CGOUT", "GOUT", "CLK_O",
    "Z", "ZN", "Z1", "ZN1", "Y", "Y1", "X", "X1", "Q", "QN", "OUT", "O", "O1", "CO",
})
_PREFERRED_CLK_IN_PINS: frozenset[str] = frozenset({
    "CP", "CK", "CLK", "CLKA", "CLKB", "CLKW", "CLKR", "GCLK", "CPN", "CKN", "CLKN", "G", "GN", "A", "I", "IN",
})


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


def _clean_opt_token(val: Any) -> str:
    s = str(val or "").strip()
    return "" if s.upper() in _PLACEHOLDER_PIN_TOKENS else s


def _norm_inst_key(name: str) -> str:
    return name.replace("\\", "").strip().lstrip("/")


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
    """Optional SDC master/generated clock definition for exact DEF subtree splitting."""
    name: str
    source_pin: str = ""
    source_inst: str = ""
    parent_clock: str = ""
    is_generated: bool = False
    gen_rule: str = ""
    period_ns: float | None = None
    source_pins: tuple[str, ...] = ()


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


@dataclass(slots=True)
class _LefMasterPins:
    width: float
    height: float
    # pin_name_upper -> (overall_bbox_center_uv, distinct_shape_centers_uv)
    pins_by_up: dict[str, tuple[tuple[float, float], tuple[tuple[float, float], ...]]]
    out_pins_up: tuple[str, ...]
    clk_in_pins_up: tuple[str, ...]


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
    """Derive DEF subtree-splitting `RawCtsClockSpec` entries from a CTS dump / corporate `RawCtsData`."""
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
