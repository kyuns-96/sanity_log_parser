"""Abstract corporate Floorplan Scan/DFT resolver contract (VWP local only).

Why this abstraction exists:
- Naming conventions for OCC (On-Chip Clocking) controllers, EDT decompressor/compactor logic,
  IEEE 1500 Core Wrapper (WBR) registers, Lockup latches, IJTAG SIBs, and Pipelined Scan Enable
  (PSE) cells — as well as where standalone `.scandef` files live inside a PnR run directory —
  are company/methodology-specific.
- Internal VWP AI implements a `FloorplanScanResolver` subclass under
  `vwp/integration/company_floorplan/` and returns it from
  `vwp/integration/corporate_floorplan.py:create_scan_resolver()`.
- The resolver runs strictly locally in VWP and emits validated `ScanElementSpec` entries
  plus optional local Scan DEF paths. Raw DEF/Scan DEF/LEF text and library master names are
  NEVER exported to OA.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any, Literal

from .models import MacroBox, ModuleRegionSummary, PinMarker

ScanElementKind = Literal[
    "occ",
    "edt_decomp",
    "edt_comp",
    "edt",
    "wbr",
    "lockup",
    "sib",
    "pse",
    "other",
]
ScanSourceTool = Literal["def", "tessent", "dftmax", "fc", "innovus", "mixed"]

VALID_SCAN_ELEMENT_KINDS: frozenset[str] = frozenset({
    "occ",
    "edt_decomp",
    "edt_comp",
    "edt",
    "wbr",
    "lockup",
    "sib",
    "pse",
    "other",
})
VALID_SCAN_SOURCE_TOOLS: frozenset[str] = frozenset({
    "def",
    "tessent",
    "dftmax",
    "fc",
    "innovus",
    "mixed",
})

MAX_SCAN_ELEMENT_SPECS = 4096
MAX_SCAN_RELATED_PINS = 32


class ScanSpecError(ValueError):
    """Raised when a `FloorplanScanResolver` or `--scan-map` emits an invalid spec."""


@dataclass(frozen=True)
class ScanElementSpec:
    """One authoritative Scan/DFT controller or element inside a block.

    `hier_path` may match either a hierarchy module prefix (e.g. `u_dft/u_occ_cpu` whose
    child cells are aggregated into one bbox/centroid) or an exact leaf instance path
    (e.g. `u_dft/u_lockup_0`).
    """

    kind: ScanElementKind
    hier_path: str
    name: str = ""
    clock_domain: str = ""
    related_pins: tuple[str, ...] = ()
    note: str = ""


@dataclass(frozen=True)
class ScanResolverResult:
    """Structured output returned by `FloorplanScanResolver.resolve()`."""

    elements: tuple[ScanElementSpec, ...] = ()
    scan_def_paths: tuple[Path, ...] = ()
    source_tool: ScanSourceTool = "def"


@dataclass(frozen=True)
class ScanContext:
    """Read-only local VWP inputs handed to `FloorplanScanResolver`.

    - `iter_components()` streams `(inst_name, master, x_um, y_um)` locally from the DEF
      so the resolver can inspect company naming or cell masters without re-parsing.
    """

    work_dir: Path
    project: str
    block: str
    fp_ver: str
    def_path: Path
    scan_def_paths: tuple[Path, ...]
    macros: tuple[MacroBox, ...]
    pins: tuple[PinMarker, ...]
    module_regions: tuple[ModuleRegionSummary, ...]
    lef_macros: dict[str, dict[str, Any]]
    iter_components: Callable[[], Iterator[tuple[str, str, float, float]]]
    design_stage: str | None = None
    net_ver: str | None = None
    revision: str | None = None
    layout: str | None = None
    eco_num: str | None = None


class FloorplanScanResolver(ABC):
    """Abstract corporate Scan/DFT resolver. Reads local VWP files only; never exports raw DEF/LEF."""

    def prepare(self, *, work_dir: Path, project: str, block: str, fp_ver: str, **_: Any) -> None:
        """Optional one-time preparation (e.g. load company DFT spec or OCC/EDT map)."""

    def discover_scan_defs(self, ctx: ScanContext) -> Iterable[Path]:
        """Optional local Scan DEF discovery hook when `--scan-def` is not passed on the CLI."""
        return ()

    @abstractmethod
    def resolve(self, ctx: ScanContext) -> ScanResolverResult | Iterable[ScanElementSpec]:
        """Return authoritative Scan/DFT elements (and optionally Scan DEF paths) for this block."""


def normalize_scan_specs(
    raw: ScanResolverResult | Iterable[Any] | None,
) -> tuple[list[ScanElementSpec], list[Path], ScanSourceTool]:
    """Validate and normalize resolver output or `--scan-map` specs."""
    if raw is None:
        return [], [], "def"
    scan_defs: list[Path] = []
    source_tool: ScanSourceTool = "def"
    if isinstance(raw, ScanResolverResult):
        items: Iterable[Any] = raw.elements
        for p in raw.scan_def_paths or ():
            if isinstance(p, (str, Path)) and str(p).strip():
                scan_defs.append(Path(p))
        st = str(raw.source_tool or "def").strip().lower()
        if st not in VALID_SCAN_SOURCE_TOOLS:
            raise ScanSpecError(f"ScanResolverResult.source_tool must be one of {sorted(VALID_SCAN_SOURCE_TOOLS)}.")
        source_tool = st  # type: ignore[assignment]
    elif isinstance(raw, (str, bytes)):
        raise ScanSpecError("FloorplanScanResolver.resolve() must return ScanResolverResult or iterable of ScanElementSpec.")
    else:
        items = raw

    out: list[ScanElementSpec] = []
    seen_keys: set[tuple[str, str]] = set()
    for idx, spec in enumerate(items):
        if not isinstance(spec, ScanElementSpec):
            raise ScanSpecError(f"spec[{idx}] must be ScanElementSpec, got {type(spec).__name__}.")
        kind = str(spec.kind or "").strip().lower()
        if kind not in VALID_SCAN_ELEMENT_KINDS:
            raise ScanSpecError(f"spec[{idx}].kind must be one of {sorted(VALID_SCAN_ELEMENT_KINDS)}.")
        hier_path = str(spec.hier_path or "").strip().strip("/")
        if not hier_path or len(hier_path) > 512 or any(ch.isspace() for ch in hier_path):
            raise ScanSpecError(f"spec[{idx}].hier_path is empty or invalid.")
        key = (kind, hier_path)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        name = str(spec.name or "").strip()[:160]
        if not name:
            name = hier_path.rsplit("/", 1)[-1][:160]
        clock_domain = str(spec.clock_domain or "").strip()[:128]
        pins = tuple(
            dict.fromkeys(str(p).strip()[:160] for p in (spec.related_pins or ()) if str(p).strip())
        )[:MAX_SCAN_RELATED_PINS]
        note = str(spec.note or "").strip()[:300]
        out.append(
            ScanElementSpec(
                kind=kind,  # type: ignore[arg-type]
                hier_path=hier_path,
                name=name,
                clock_domain=clock_domain,
                related_pins=pins,
                note=note,
            )
        )
        if len(out) >= MAX_SCAN_ELEMENT_SPECS:
            break
    return out, scan_defs, source_tool


def load_scan_map_file(path: Path) -> tuple[list[ScanElementSpec], list[Path], ScanSourceTool]:
    """Load an explicit JSON `--scan-map` file for CLI / synthetic / scripted VWP runs.

    Accepted JSON format:
      {
        "source_tool": "tessent",
        "scan_defs": ["path/to/block.scandef"],
        "elements": [
          {"kind": "occ", "hier_path": "u_dft/u_occ_0", "name": "OCC_0", "clock_domain": "CLK_MAIN"}
        ]
      }
    Or directly a JSON array of element objects.
    """
    payload = json.loads(path.read_text("utf-8"))
    source_tool: ScanSourceTool = "def"
    scan_defs: list[Path] = []
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, dict):
        st = str(payload.get("source_tool") or "def").strip().lower()
        if st in VALID_SCAN_SOURCE_TOOLS:
            source_tool = st  # type: ignore[assignment]
        for raw_p in payload.get("scan_defs") or ():
            if isinstance(raw_p, str) and raw_p.strip():
                p = Path(raw_p.strip())
                if not p.is_absolute():
                    p = (path.parent / p).resolve()
                scan_defs.append(p)
        raw_items = payload.get("elements") or []
        if not isinstance(raw_items, list):
            raise ScanSpecError("JSON --scan-map 'elements' must be a list.")
    else:
        raise ScanSpecError("JSON --scan-map must be an object or array of element objects.")

    specs: list[ScanElementSpec] = []
    for idx, row in enumerate(raw_items):
        if not isinstance(row, dict):
            raise ScanSpecError(f"scan-map element[{idx}] must be an object.")
        raw_pins = row.get("related_pins") or row.get("pins") or ()
        if isinstance(raw_pins, str):
            raw_pins = [raw_pins]
        specs.append(
            ScanElementSpec(
                kind=str(row.get("kind") or "other").strip().lower(),  # type: ignore[arg-type]
                hier_path=str(row.get("hier_path") or row.get("path") or row.get("inst_name") or "").strip(),
                name=str(row.get("name") or row.get("label") or "").strip(),
                clock_domain=str(row.get("clock_domain") or row.get("clock") or "").strip(),
                related_pins=tuple(str(x).strip() for x in raw_pins if str(x).strip()),
                note=str(row.get("note") or "").strip(),
            )
        )
    norm_specs, _, _ = normalize_scan_specs(ScanResolverResult(elements=tuple(specs), source_tool=source_tool))
    return norm_specs, scan_defs, source_tool
