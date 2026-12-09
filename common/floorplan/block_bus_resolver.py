"""Abstract corporate sub-block bus instance resolver contract (VWP local only).

Why this abstraction exists:
- Which internal hierarchy modules / instances inside a sub-block belong to an Async Bridge, AHB/AXI bus
  interface, or bus crossbar depends on company naming conventions, RTL interconnect tables, or local DEF
  net connectivity from block boundary bus pins. Regex heuristics in the UI matched unrelated modules
  (`csr`, `apb`, `async`, `bus`, ...), so the UI no longer guesses.
- Internal VWP AI implements a `BlockBusInstanceResolver` subclass under `vwp/integration/company_floorplan/`
  and returns it from `vwp/integration/corporate_floorplan.py:create_block_bus_resolver()`.
- The resolver only emits authoritative `BlockBusSpec` items (hierarchy path + optional bus_name/protocol/role/
  related_srams). The shared core validates the specs and emits anonymized `BlockBusInstance` records
  (`source="corporate"`) into `FloorplanScene.bus_instances`. Without a resolver no bus instances are produced.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any

from .models import (
    BlockBusInstance,
    BlockBusRole,
    FloorplanScene,
    MacroBox,
    ModuleRegionSummary,
    PinMarker,
    TopBusProtocol,
)

MAX_BLOCK_BUS_INSTANCES = 200
MAX_BLOCK_BUS_PINS = 24
MAX_RELATED_SRAMS = 64

_VALID_PROTOCOLS: frozenset[str] = frozenset({"AHB", "AXI", "APB", "CLK", "IRQ", "DATA", "CTRL", "OTHER"})
_VALID_ROLES: frozenset[str] = frozenset(
    {"async_bridge", "ahb_bridge", "bus_if", "bus_master", "bus_slave", "xbar", "other"}
)
_ID_SAFE_RE = re.compile(r"[^A-Za-z0-9_]")


class BlockBusSpecError(ValueError):
    """Raised when a `BlockBusInstanceResolver` returns a spec that violates the contract."""


@dataclass(frozen=True)
class BlockBusSpec:
    """One authoritative bus-related module/instance inside a sub-block."""

    hier_path: str
    bus_name: str = ""
    protocol: TopBusProtocol = "OTHER"
    role: BlockBusRole = "async_bridge"
    label: str = ""
    pins: tuple[str, ...] = ()
    related_srams: tuple[str, ...] = ()
    note: str = ""


@dataclass(frozen=True)
class BlockBusContext:
    """Read-only inputs handed to `BlockBusInstanceResolver.resolve()`.

    - `macros`: parsed Hard Macro / SRAM instances in the sub-block DEF.
    - `pins`: sub-block boundary DEF PINs.
    - `module_regions`: aggregated top-level module regions parsed from the DEF.
    - `lef_macros`: parsed LEF info keyed by master.
    - `iter_nets()`: streams sub-block DEF `NETS` as `(net_name, ((inst, pin), ...))`. Block boundary PIN
      connections use `TOP_IO_INST` as inst; std-cell connections are included so pin-to-bridge/SRAM paths
      can be traced locally without exporting raw nets.
    """

    work_dir: Path
    project: str
    block: str
    fp_ver: str
    def_path: Path
    macros: tuple[MacroBox, ...]
    pins: tuple[PinMarker, ...]
    module_regions: tuple[ModuleRegionSummary, ...]
    lef_macros: dict[str, dict[str, Any]]
    iter_nets: Callable[[], Iterator[tuple[str, tuple[tuple[str, str], ...]]]]
    design_stage: str | None = None
    net_ver: str | None = None
    revision: str | None = None
    layout: str | None = None
    eco_num: str | None = None


class BlockBusInstanceResolver(ABC):
    """Abstract corporate sub-block bus instance resolver. Reads local VWP files only; never exports raw DEF/LEF."""

    def prepare(self, *, work_dir: Path, project: str, block: str, fp_ver: str, **_: Any) -> None:
        """Optional one-time preparation (e.g. load company interconnect/bridge spec)."""

    @abstractmethod
    def resolve(self, ctx: BlockBusContext) -> Iterable[BlockBusSpec]:
        """Return the authoritative bus-related module/instance list for this sub-block."""


def normalize_block_bus_specs(
    raw: Iterable[Any],
    *,
    valid_macros: set[str],
    valid_module_roots: set[str] | None = None,
) -> list[BlockBusSpec]:
    """Validate resolver output. Contract violations raise `BlockBusSpecError` instead of being dropped silently."""
    if raw is None:
        return []
    if isinstance(raw, (str, bytes)):
        raise BlockBusSpecError("BlockBusInstanceResolver.resolve() must return an iterable of BlockBusSpec.")
    out: list[BlockBusSpec] = []
    seen_paths: set[str] = set()
    for idx, spec in enumerate(raw):
        if not isinstance(spec, BlockBusSpec):
            raise BlockBusSpecError(f"spec[{idx}] must be BlockBusSpec, got {type(spec).__name__}.")
        hier_path = str(spec.hier_path or "").strip().strip("/")
        if not hier_path:
            raise BlockBusSpecError(f"spec[{idx}].hier_path is empty.")
        if len(hier_path) > 512 or any(ch.isspace() for ch in hier_path):
            raise BlockBusSpecError(f"spec[{idx}].hier_path is invalid (whitespace or > 512 chars).")
        if spec.protocol not in _VALID_PROTOCOLS:
            raise BlockBusSpecError(f"spec[{idx}].protocol must be one of {sorted(_VALID_PROTOCOLS)}.")
        if spec.role not in _VALID_ROLES:
            raise BlockBusSpecError(f"spec[{idx}].role must be one of {sorted(_VALID_ROLES)}.")
        is_macro = hier_path in valid_macros
        if not is_macro and valid_module_roots:
            root_seg = hier_path.split("/", 1)[0]
            if root_seg not in valid_module_roots and hier_path not in valid_module_roots:
                raise BlockBusSpecError(
                    f"spec[{idx}].hier_path '{hier_path}' does not match any parsed macro or module root in this block."
                )
        pins = tuple(dict.fromkeys(str(p).strip() for p in (spec.pins or ()) if str(p).strip()))[:MAX_BLOCK_BUS_PINS]
        related_srams: list[str] = []
        seen_srams: set[str] = set()
        for raw_sram in spec.related_srams or ():
            sname = str(raw_sram or "").strip()
            if not sname or sname in seen_srams:
                continue
            if valid_macros and sname not in valid_macros:
                raise BlockBusSpecError(
                    f"spec[{idx}].related_srams entry '{sname}' is not a parsed macro/SRAM instance in this block."
                )
            seen_srams.add(sname)
            related_srams.append(sname)
            if len(related_srams) >= MAX_RELATED_SRAMS:
                break
        if hier_path in seen_paths:
            continue
        seen_paths.add(hier_path)
        out.append(
            BlockBusSpec(
                hier_path=hier_path,
                bus_name=str(spec.bus_name or "").strip()[:200],
                protocol=spec.protocol,
                role=spec.role,
                label=str(spec.label or "").strip()[:160],
                pins=pins,
                related_srams=tuple(related_srams),
                note=str(spec.note or "").strip()[:400],
            )
        )
        if len(out) > MAX_BLOCK_BUS_INSTANCES:
            raise BlockBusSpecError(
                f"BlockBusInstanceResolver returned more than {MAX_BLOCK_BUS_INSTANCES} bus instances."
            )
    return out


def build_block_bus_instances(
    resolver: BlockBusInstanceResolver,
    *,
    scene: FloorplanScene,
    def_path: Path,
    lef_macros: dict[str, dict[str, Any]],
    work_dir: Path,
    project: str,
    block: str,
    fp_ver: str,
    iter_nets: Callable[[], Iterator[tuple[str, tuple[tuple[str, str], ...]]]],
    design_stage: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
) -> list[BlockBusInstance]:
    """Run a corporate `BlockBusInstanceResolver`, validate specs, and emit `BlockBusInstance` records."""
    valid_macros = {m.inst_name for m in scene.macros}
    valid_module_roots: set[str] = set()
    for mr in scene.module_regions:
        hp = (mr.hier_path or "").strip().strip("/")
        if hp:
            valid_module_roots.add(hp)
            valid_module_roots.add(hp.split("/", 1)[0])

    ctx = BlockBusContext(
        work_dir=work_dir,
        project=project,
        block=block,
        fp_ver=fp_ver,
        def_path=def_path,
        macros=tuple(scene.macros),
        pins=tuple(scene.pins),
        module_regions=tuple(scene.module_regions),
        lef_macros=lef_macros,
        iter_nets=iter_nets,
        design_stage=design_stage,
        net_ver=net_ver,
        revision=revision,
        layout=layout,
        eco_num=eco_num,
    )
    specs = normalize_block_bus_specs(
        resolver.resolve(ctx),
        valid_macros=valid_macros,
        valid_module_roots=valid_module_roots or None,
    )

    items: list[BlockBusInstance] = []
    for idx, spec in enumerate(specs, start=1):
        slug = _ID_SAFE_RE.sub("_", spec.hier_path).strip("_")[:48] or "inst"
        items.append(
            BlockBusInstance(
                id=f"corp_bi_{idx}_{slug}"[:120],
                hier_path=spec.hier_path,
                is_macro=spec.hier_path in valid_macros,
                label=spec.label,
                bus_name=spec.bus_name,
                protocol=spec.protocol,
                role=spec.role,
                pins=list(spec.pins),
                related_srams=list(spec.related_srams),
                source="corporate",
                note=spec.note,
            )
        )
    return items
