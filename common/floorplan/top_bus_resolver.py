"""Abstract corporate TOP bus connectivity resolver contract (VWP local only).

Why this abstraction exists:
- Which top-level nets form one "bus", which side is the master, and what the bus is called are
  company conventions (interconnect spec, RTL connectivity tables, naming rules). Name/regex heuristics
  in shared code produced arbitrary pairings, so the shared core no longer guesses.
- Internal VWP AI implements:
  1. A company-wide default `DefaultTopBusResolver` subclass under `vwp/integration/company_floorplan/`
     (e.g. `top_bus_default.py`) and returns it from
     `vwp/integration/corporate_floorplan.py:create_default_top_bus_resolver()`.
  2. Optional per-project `ProjectTopBusResolver` (or `TopBusResolver`) subclasses only for projects
     that need custom rules, attached via
     `vwp/integration/corporate_floorplan.py:register_project_top_bus_resolvers(registry)` in either
     `"replace"` mode (use only the project resolver) or `"extend"` mode (run default first, then merge
     or refine with the project resolver).
- The resolver only says *what* is connected (`TopBusSpec`). The shared core validates the specs, locates
  the named pins on the sub-block LEF / TOP DEF PINs, and emits anonymized `TopBusLink` records
  (`source="corporate"`). Without a configured default or matching project resolver no bus links are produced.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any, Literal

from common.design_steps import call_with_supported_kwargs

from .models import FloorplanScene, MacroBox, PinMarker, TopBusLink, TopBusProtocol

TOP_IO_INST = "__TOP_IO__"
MAX_TOP_BUS_LINKS = 500
MAX_BUS_PINS = 16

Side = Literal["L", "R", "B", "T"]
TopBusProjectMode = Literal["replace", "extend"]
_VALID_PROTOCOLS: frozenset[str] = frozenset({"AHB", "AXI", "APB", "CLK", "IRQ", "DATA", "CTRL", "OTHER"})
_VALID_SIDES: frozenset[str] = frozenset({"L", "R", "B", "T"})
_VALID_PROJECT_MODES: frozenset[str] = frozenset({"replace", "extend"})
_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9_]")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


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


class DefaultTopBusResolver(TopBusResolver, ABC):
    """Abstract company-wide default TOP bus resolver applied to all TOP projects unless overridden.

    Internal VWP AI implements a concrete subclass under `vwp/integration/company_floorplan/`
    (e.g. `top_bus_default.py`) and returns it from
    `vwp/integration/corporate_floorplan.py:create_default_top_bus_resolver()`.
    """

    @abstractmethod
    def resolve(self, ctx: TopBusContext) -> Iterable[TopBusSpec]:
        """Return the company-default authoritative bus list for `ctx`."""


class ProjectTopBusResolver(TopBusResolver, ABC):
    """Abstract per-project TOP bus resolver optionally attached to `TopBusResolverRegistry`.

    Only projects whose interconnect rules differ from (or extend) the company default need a subclass
    under `vwp/integration/company_floorplan/` (e.g. `top_bus_<project>.py`), attached via
    `vwp/integration/corporate_floorplan.py:register_project_top_bus_resolvers(registry)`.

    - In `mode="replace"`, only `resolve(ctx)` runs (the default resolver is skipped).
    - In `mode="extend"`, the default resolver runs first and `resolve_with_default(ctx, default_specs)`
      combines or refines the validated default specs. By default it merges `self.resolve(ctx)` onto
      `default_specs` via `merge_top_bus_specs`; override `resolve_with_default` to filter or rewrite
      default specs directly.
    """

    @abstractmethod
    def resolve(self, ctx: TopBusContext) -> Iterable[TopBusSpec]:
        """Return project-specific TOP bus specs (full list in `replace` mode; extra/override specs in `extend` mode)."""

    def resolve_with_default(
        self,
        ctx: TopBusContext,
        default_specs: tuple[TopBusSpec, ...],
    ) -> Iterable[TopBusSpec]:
        """Combine validated `default_specs` with this project's specs when attached in `extend` mode."""
        valid_insts = {m.inst_name for m in ctx.subblocks} | {TOP_IO_INST}
        extra_specs = normalize_top_bus_specs(self.resolve(ctx), valid_insts)
        return merge_top_bus_specs(default_specs, extra_specs)


def _spec_merge_key(spec: Any, label: str) -> tuple[str, str, str]:
    if not isinstance(spec, TopBusSpec):
        raise TopBusSpecError(f"{label} must be TopBusSpec, got {type(spec).__name__}.")
    if not isinstance(spec.src, TopBusEndpoint) or not isinstance(spec.dst, TopBusEndpoint):
        raise TopBusSpecError(f"{label} endpoints must be TopBusEndpoint.")
    return (
        str(spec.bus_name or "").strip(),
        str(spec.src.inst or "").strip(),
        str(spec.dst.inst or "").strip(),
    )


def merge_top_bus_specs(
    base_specs: Iterable[TopBusSpec] | None,
    extra_specs: Iterable[TopBusSpec] | None,
) -> list[TopBusSpec]:
    """Deterministically overlay `extra_specs` onto `base_specs`.

    Entries sharing `(bus_name, src.inst, dst.inst)` are replaced in-place by the entry from
    `extra_specs` (preserving base order); new entries from `extra_specs` are appended in order.
    """
    if isinstance(base_specs, (str, bytes)) or isinstance(extra_specs, (str, bytes)):
        raise TopBusSpecError("merge_top_bus_specs() requires iterables of TopBusSpec.")
    base_list = list(base_specs) if base_specs is not None else []
    extra_list = list(extra_specs) if extra_specs is not None else []

    base_keys = [_spec_merge_key(spec, f"base_specs[{idx}]") for idx, spec in enumerate(base_list)]
    override_by_key: dict[tuple[str, str, str], TopBusSpec] = {}
    extra_order: list[tuple[str, str, str]] = []
    for idx, spec in enumerate(extra_list):
        key = _spec_merge_key(spec, f"extra_specs[{idx}]")
        if key not in override_by_key:
            extra_order.append(key)
        override_by_key[key] = spec

    out: list[TopBusSpec] = []
    placed_override_keys: set[tuple[str, str, str]] = set()
    for spec, key in zip(base_list, base_keys):
        if key in override_by_key:
            if key not in placed_override_keys:
                out.append(override_by_key[key])
                placed_override_keys.add(key)
        else:
            out.append(spec)
    for key in extra_order:
        if key not in placed_override_keys:
            out.append(override_by_key[key])
            placed_override_keys.add(key)
    return out


class ChainedTopBusResolver(TopBusResolver):
    """Composes an optional default resolver with a project-specific resolver (`extend` mode)."""

    def __init__(
        self,
        default_resolver: TopBusResolver | None,
        project_resolver: TopBusResolver,
    ) -> None:
        if default_resolver is not None:
            if not isinstance(default_resolver, TopBusResolver):
                raise TypeError(
                    f"default_resolver must be TopBusResolver or None, got {type(default_resolver).__name__}."
                )
            if isinstance(default_resolver, TopBusResolverRegistry):
                raise TypeError("TopBusResolverRegistry cannot be used as default_resolver in ChainedTopBusResolver.")
        if not isinstance(project_resolver, TopBusResolver):
            raise TypeError(f"project_resolver must be TopBusResolver, got {type(project_resolver).__name__}.")
        if isinstance(project_resolver, TopBusResolverRegistry):
            raise TypeError("TopBusResolverRegistry cannot be used as project_resolver in ChainedTopBusResolver.")
        self.default_resolver = default_resolver
        self.project_resolver = project_resolver

    def prepare(self, *, work_dir: Path, project: str, block: str, fp_ver: str, **kwargs: Any) -> None:
        prep_kwargs: dict[str, Any] = {
            "work_dir": work_dir,
            "project": project,
            "block": block,
            "fp_ver": fp_ver,
            **kwargs,
        }
        if self.default_resolver is not None:
            call_with_supported_kwargs(self.default_resolver.prepare, **prep_kwargs)
        call_with_supported_kwargs(self.project_resolver.prepare, **prep_kwargs)

    def resolve(self, ctx: TopBusContext) -> list[TopBusSpec]:
        valid_insts = {m.inst_name for m in ctx.subblocks} | {TOP_IO_INST}
        default_specs: tuple[TopBusSpec, ...] = ()
        if self.default_resolver is not None:
            default_specs = tuple(normalize_top_bus_specs(self.default_resolver.resolve(ctx), valid_insts))
        if isinstance(self.project_resolver, ProjectTopBusResolver):
            combined = self.project_resolver.resolve_with_default(ctx, default_specs)
            return normalize_top_bus_specs(combined, valid_insts)
        extra_specs = normalize_top_bus_specs(self.project_resolver.resolve(ctx), valid_insts)
        return normalize_top_bus_specs(merge_top_bus_specs(default_specs, extra_specs), valid_insts)


@dataclass(frozen=True)
class RegisteredProjectTopBusResolver:
    """One explicitly registered per-project TOP bus resolver entry."""

    project: str
    resolver: TopBusResolver
    mode: TopBusProjectMode = "replace"


def _normalize_project_key(name: Any) -> tuple[str, str]:
    if not isinstance(name, str):
        raise TypeError(f"Project name must be str, got {type(name).__name__}.")
    cleaned = name.strip()
    if not cleaned or len(cleaned) > 200 or _CONTROL_CHAR_RE.search(cleaned) is not None:
        raise ValueError(f"Invalid project name for TOP bus resolver registration: {name!r}.")
    return cleaned, cleaned.casefold()


class TopBusResolverRegistry(TopBusResolver):
    """Explicit-registration dispatcher combining a company default resolver with optional per-project resolvers.

    No dynamic module discovery or plugin loading is performed; resolvers are registered explicitly in code
    from `vwp/integration/corporate_floorplan.py`.
    """

    def __init__(self, *, default: TopBusResolver | None = None) -> None:
        self._default: TopBusResolver | None = None
        self._projects: dict[str, RegisteredProjectTopBusResolver] = {}
        if default is not None:
            self.set_default(default)

    @property
    def default_resolver(self) -> TopBusResolver | None:
        return self._default

    def set_default(self, resolver: TopBusResolver | None) -> None:
        if resolver is None:
            self._default = None
            return
        if not isinstance(resolver, TopBusResolver):
            raise TypeError(f"default resolver must be TopBusResolver or None, got {type(resolver).__name__}.")
        if isinstance(resolver, TopBusResolverRegistry):
            raise TypeError("TopBusResolverRegistry cannot be registered as its own default resolver.")
        self._default = resolver

    def register_project(
        self,
        project: str | Iterable[str],
        resolver: TopBusResolver,
        *,
        mode: TopBusProjectMode = "replace",
    ) -> None:
        """Attach a project-specific resolver for one or more project names/aliases (case-insensitive).

        - `mode="replace"` (default): run only `resolver` for matching projects; skip `default_resolver`.
        - `mode="extend"`: run `default_resolver` first (when configured), then layer `resolver` on top.
        """
        if not isinstance(resolver, TopBusResolver):
            raise TypeError(f"project resolver must be TopBusResolver, got {type(resolver).__name__}.")
        if isinstance(resolver, TopBusResolverRegistry):
            raise TypeError("TopBusResolverRegistry cannot be registered as a per-project resolver.")
        if mode not in _VALID_PROJECT_MODES:
            raise ValueError(f"mode must be one of {sorted(_VALID_PROJECT_MODES)}, got {mode!r}.")

        if isinstance(project, str):
            raw_names: tuple[Any, ...] = (project,)
        elif isinstance(project, (bytes, bytearray)):
            raise TypeError("project must be str or an iterable of str, not bytes.")
        elif isinstance(project, Iterable):
            raw_names = tuple(project)
        else:
            raise TypeError(f"project must be str or an iterable of str, got {type(project).__name__}.")
        if not raw_names:
            raise ValueError("register_project() requires at least one project name.")

        staged: list[tuple[str, str]] = []
        batch_keys: set[str] = set()
        for raw_name in raw_names:
            cleaned, key = _normalize_project_key(raw_name)
            if key in batch_keys or key in self._projects:
                raise ValueError(f"TOP bus resolver already registered for project {cleaned!r}.")
            batch_keys.add(key)
            staged.append((cleaned, key))

        for cleaned, key in staged:
            self._projects[key] = RegisteredProjectTopBusResolver(project=cleaned, resolver=resolver, mode=mode)

    def registered_projects(self) -> tuple[str, ...]:
        """Return registered project display names in registration order."""
        return tuple(entry.project for entry in self._projects.values())

    def has_any_resolver(self) -> bool:
        """Return True if a default resolver or at least one per-project resolver is configured."""
        return self._default is not None or bool(self._projects)

    def for_project(self, project: str) -> TopBusResolver | None:
        """Select the effective resolver for `project` (`replace` / `extend` / `default`), or `None`."""
        key = str(project or "").strip().casefold()
        entry = self._projects.get(key) if key else None
        if entry is None:
            return self._default
        if entry.mode == "replace":
            return entry.resolver
        return ChainedTopBusResolver(self._default, entry.resolver)

    def describe_for_project(self, project: str) -> str:
        """Return a concise local diagnostic label describing which resolver(s) apply to `project`."""
        key = str(project or "").strip().casefold()
        entry = self._projects.get(key) if key else None
        if entry is None:
            if self._default is None:
                return "none"
            return f"default:{type(self._default).__name__}"
        if entry.mode == "replace":
            return f"project[{entry.project},replace]:{type(entry.resolver).__name__}"
        proj_tag = f"project[{entry.project},extend]:{type(entry.resolver).__name__}"
        if self._default is not None:
            return f"default:{type(self._default).__name__}+{proj_tag}"
        return proj_tag

    def prepare(self, *, work_dir: Path, project: str, block: str, fp_ver: str, **kwargs: Any) -> None:
        target = self.for_project(project)
        if target is not None:
            call_with_supported_kwargs(
                target.prepare,
                work_dir=work_dir,
                project=project,
                block=block,
                fp_ver=fp_ver,
                **kwargs,
            )

    def resolve(self, ctx: TopBusContext) -> Iterable[TopBusSpec]:
        target = self.for_project(ctx.project)
        if target is None:
            return ()
        return target.resolve(ctx)


def describe_top_bus_resolver(resolver: TopBusResolver | None, *, project: str | None = None) -> str:
    """Format a concise local stderr diagnostic label for a resolved `TopBusResolver`."""
    if resolver is None:
        return "none"
    if isinstance(resolver, TopBusResolverRegistry):
        return resolver.describe_for_project(project or "")
    if isinstance(resolver, ChainedTopBusResolver):
        proj_tag = f"project[extend]:{type(resolver.project_resolver).__name__}"
        if resolver.default_resolver is not None:
            return f"default:{type(resolver.default_resolver).__name__}+{proj_tag}"
        return proj_tag
    if isinstance(resolver, DefaultTopBusResolver):
        return f"default:{type(resolver).__name__}"
    if isinstance(resolver, ProjectTopBusResolver):
        return f"project[replace]:{type(resolver).__name__}"
    return type(resolver).__name__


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
