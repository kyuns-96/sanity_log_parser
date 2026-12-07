"""Abstract corporate TOP bus connectivity resolver contract (VWP local only).

Why this abstraction exists:
- Which top-level nets form one "bus", which side is the master, and what the bus is called are
  company conventions (interconnect spec, RTL connectivity tables, naming rules). Name/regex heuristics
  in shared code produced arbitrary pairings, so the shared core no longer guesses.
- Internal VWP AI implements a `TopBusResolver` subclass under `vwp/integration/company_floorplan/`
  and returns it from `vwp/integration/corporate_floorplan.py:create_top_bus_resolver()`.
- The resolver only says *what* is connected (`TopBusSpec`). The shared core validates the specs, locates
  the named pins on the sub-block LEF / TOP DEF PINs, and emits anonymized `TopBusLink` records
  (`source="corporate"`). Without a resolver no bus links are produced.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any, Literal

from .models import FloorplanScene, MacroBox, PinMarker, TopBusLink, TopBusProtocol

TOP_IO_INST = "__TOP_IO__"
MAX_TOP_BUS_LINKS = 500
MAX_BUS_PINS = 16

Side = Literal["L", "R", "B", "T"]
_VALID_PROTOCOLS: frozenset[str] = frozenset({"AHB", "AXI", "APB", "CLK", "IRQ", "DATA", "CTRL", "OTHER"})
_VALID_SIDES: frozenset[str] = frozenset({"L", "R", "B", "T"})
_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9_]")


class TopBusSpecError(ValueError):
    """Raised when a `TopBusResolver` returns a spec that violates the contract."""


@dataclass(frozen=True)
class TopBusEndpoint:
    """One end of a bus.

    `inst` is a TOP sub-block instance name exactly as in `TopBusContext.subblocks`, or `TOP_IO_INST` for
    TOP-level DEF PINs. `pins` are pin names on that instance's LEF master (or TOP DEF PIN names) used to
    locate the bus on the block edge. `side` optionally forces the block-local edge when pins are unknown.
    """

    inst: str
    pins: tuple[str, ...] = ()
    side: Side | None = None


@dataclass(frozen=True)
class TopBusSpec:
    """One logical bus between two endpoints. `src` is the master/driver side."""

    bus_name: str
    protocol: TopBusProtocol
    src: TopBusEndpoint
    dst: TopBusEndpoint
    bit_width: int = 1
    note: str = ""


@dataclass(frozen=True)
class TopBusContext:
    """Read-only inputs handed to `TopBusResolver.resolve()`.

    - `subblocks`: TOP sub-block / IP / macro instances from the parsed TOP DEF.
    - `top_pins`: TOP-level DEF PINs (`inst=TOP_IO_INST` endpoints).
    - `lef_macros`: parsed LEF info keyed by master (`pin_centers`, `output_pins`, ...).
    - `iter_nets()`: streams TOP DEF `NETS` as `(net_name, ((inst, pin), ...))`. TOP PIN connections use
      `TOP_IO_INST` as inst; std-cell connections are included so repeater chains can be followed.
    """

    work_dir: Path
    project: str
    block: str
    fp_ver: str
    def_path: Path
    subblocks: tuple[MacroBox, ...]
    top_pins: tuple[PinMarker, ...]
    lef_macros: dict[str, dict[str, Any]]
    iter_nets: Callable[[], Iterator[tuple[str, tuple[tuple[str, str], ...]]]]
    design_stage: str | None = None
    net_ver: str | None = None
    revision: str | None = None
    layout: str | None = None
    eco_num: str | None = None


class TopBusResolver(ABC):
    """Abstract corporate TOP bus resolver. Reads only local VWP run files; never writes DBs or uploads raw data."""

    def prepare(self, *, work_dir: Path, project: str, block: str, fp_ver: str, **_: Any) -> None:
        """Optional one-time preparation (e.g. load the company interconnect spec)."""

    @abstractmethod
    def resolve(self, ctx: TopBusContext) -> Iterable[TopBusSpec]:
        """Return the authoritative bus list for this TOP. Return an empty iterable when there is none."""


def _clean_endpoint(ep: Any, valid_insts: set[str], label: str) -> TopBusEndpoint:
    if not isinstance(ep, TopBusEndpoint):
        raise TopBusSpecError(f"{label} must be TopBusEndpoint, got {type(ep).__name__}.")
    inst = str(ep.inst or "").strip()
    if inst not in valid_insts:
        raise TopBusSpecError(f"{label}.inst is not a TOP sub-block instance or TOP_IO_INST.")
    side = ep.side if ep.side in _VALID_SIDES else None
    if ep.side is not None and side is None:
        raise TopBusSpecError(f"{label}.side must be one of L/R/B/T or None.")
    pins = tuple(dict.fromkeys(str(p).strip() for p in (ep.pins or ()) if str(p).strip()))
    return TopBusEndpoint(inst=inst, pins=pins, side=side)


def normalize_top_bus_specs(raw: Iterable[Any], valid_insts: set[str]) -> list[TopBusSpec]:
    """Validate resolver output. Contract violations raise `TopBusSpecError` instead of being dropped silently."""
    if raw is None:
        return []
    if isinstance(raw, (str, bytes)):
        raise TopBusSpecError("TopBusResolver.resolve() must return an iterable of TopBusSpec.")
    out: list[TopBusSpec] = []
    for idx, spec in enumerate(raw):
        if not isinstance(spec, TopBusSpec):
            raise TopBusSpecError(f"spec[{idx}] must be TopBusSpec, got {type(spec).__name__}.")
        name = str(spec.bus_name or "").strip()
        if not name:
            raise TopBusSpecError(f"spec[{idx}].bus_name is empty.")
        if spec.protocol not in _VALID_PROTOCOLS:
            raise TopBusSpecError(f"spec[{idx}].protocol must be one of {sorted(_VALID_PROTOCOLS)}.")
        if not isinstance(spec.bit_width, int) or spec.bit_width < 1:
            raise TopBusSpecError(f"spec[{idx}].bit_width must be a positive int.")
        src = _clean_endpoint(spec.src, valid_insts, f"spec[{idx}].src")
        dst = _clean_endpoint(spec.dst, valid_insts, f"spec[{idx}].dst")
        if src.inst == dst.inst:
            raise TopBusSpecError(f"spec[{idx}] connects an instance to itself.")
        out.append(TopBusSpec(name[:200], spec.protocol, src, dst, min(spec.bit_width, 200_000), str(spec.note or "")[:400]))
    if len(out) > MAX_TOP_BUS_LINKS:
        raise TopBusSpecError(f"TopBusResolver returned {len(out)} buses; the limit is {MAX_TOP_BUS_LINKS}.")
    return out


def _infer_local_side(u: float, v: float, width: float, height: float) -> Side:
    dists = ((abs(u), "L"), (abs(width - u), "R"), (abs(v), "B"), (abs(height - v), "T"))
    return min(dists, key=lambda d: d[0])[1]  # type: ignore[return-value]


def _anchor(
    ep: TopBusEndpoint,
    macro_by_name: dict[str, MacroBox],
    top_pin_map: dict[str, PinMarker],
    lef_macros: dict[str, dict[str, Any]],
) -> tuple[tuple[float, float] | None, tuple[float, float, float, float] | None, Side | None]:
    """Locate `ep.pins` and return `(local_xy, local_span, side)`; side falls back to `ep.side`."""
    pts: list[tuple[float, float]] = []
    votes: dict[str, int] = defaultdict(int)
    if ep.inst == TOP_IO_INST:
        for pn in ep.pins:
            pm = top_pin_map.get(pn)
            if pm is not None:
                pts.append((pm.x, pm.y))
                votes[pm.side] += 1
    else:
        m = macro_by_name[ep.inst]
        centers = (lef_macros.get(m.master) or {}).get("pin_centers") or {}
        for pn in ep.pins:
            hit = centers.get(pn) if isinstance(centers, dict) else None
            if hit is not None:
                pts.append((float(hit[0]), float(hit[1])))
    if not pts:
        return None, None, ep.side
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    cx = round(sum(xs) / len(xs), 2)
    cy = round(sum(ys) / len(ys), 2)
    span = (round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2))
    if ep.side is not None:
        side: Side | None = ep.side
    elif ep.inst == TOP_IO_INST:
        side = max(votes.items(), key=lambda kv: kv[1])[0] if votes else None  # type: ignore[assignment]
    else:
        m = macro_by_name[ep.inst]
        side = _infer_local_side(cx, cy, m.width, m.height)
    return (cx, cy), span, side


def build_top_bus_links(
    resolver: TopBusResolver,
    *,
    scene: FloorplanScene,
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    iter_nets: Callable[[], Iterator[tuple[str, tuple[tuple[str, str], ...]]]],
    work_dir: Path,
    project: str,
    block: str,
    fp_ver: str,
    design_stage: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
) -> list[TopBusLink]:
    """Run the corporate resolver and convert its specs into anonymized `TopBusLink` records."""
    subblocks = tuple(scene.macros)
    ctx = TopBusContext(
        work_dir=work_dir,
        project=project,
        block=block,
        fp_ver=fp_ver,
        def_path=def_path,
        subblocks=subblocks,
        top_pins=tuple(scene.pins),
        lef_macros=lef_macros,
        iter_nets=iter_nets,
        design_stage=design_stage,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
    )
    macro_by_name = {m.inst_name: m for m in subblocks}
    specs = normalize_top_bus_specs(resolver.resolve(ctx), {*macro_by_name, TOP_IO_INST})
    top_pin_map = {p.name: p for p in scene.pins}
    links: list[TopBusLink] = []
    for idx, spec in enumerate(specs, start=1):
        s_xy, s_span, s_side = _anchor(spec.src, macro_by_name, top_pin_map, lef_macros)
        d_xy, d_span, d_side = _anchor(spec.dst, macro_by_name, top_pin_map, lef_macros)
        links.append(
            TopBusLink(
                id=f"corp_bus_{idx}_{_ID_SAFE_RE.sub('_', spec.bus_name)[:80]}",
                bus_name=spec.bus_name,
                protocol=spec.protocol,
                src_inst=spec.src.inst,
                dst_inst=spec.dst.inst,
                bit_width=spec.bit_width,
                src_local_xy=s_xy,
                dst_local_xy=d_xy,
                src_span=s_span,
                dst_span=d_span,
                src_side=s_side,
                dst_side=d_side,
                src_pins=list(spec.src.pins[:MAX_BUS_PINS]),
                dst_pins=list(spec.dst.pins[:MAX_BUS_PINS]),
                source="corporate",
                note=spec.note,
            )
        )
    return links
