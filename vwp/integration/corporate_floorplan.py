"""Corporate VWP adapter points for Floorplan Hard Macro & Std-cell classification, CTS extraction, Via layer resolution, and BIST mapping.

Internal VWP AI allowed scope (`INTERNAL_AI_GUIDE.md` §3.18):
- Implement `create_macro_classifier()` returning a `FloorplanMacroClassifier` subclass (and helper modules
  under `vwp/integration/company_floorplan/`) for company-specific Hard Macro master naming, non-standard LEF
  classes, exact Hard Macro instance lists, and internal instance attributes (`power_domain`, `macro_family`, etc.).
- Implement `create_cell_classifier()` returning a `FloorplanCellClassifier` subclass to classify non-macro
  DEF/LEF cells, exclude filler / decap / tap / endcap / antenna / tie / spare / physical-only cells from
  `density_grid`, `module_regions`, `std_cell_count/area`, and `DAFPCELL` cell packs, and optionally tag
  PMK (Power Management Kit) std-cell masters via `CellClassification(..., pmk_kind="ls"|"els"|"iso"|"aon"|"ret"|"psw"|"other")`
  for on-demand Floorplan low-power review (`DAFPPMK1` pack; PMK cells remain included in normal std-cell totals).
- Implement `create_cts_extractor()` returning a `FloorplanCtsExtractor` subclass to extract anonymized CTS
  clock tree topology, sink-pin latency/skew/depth, Floorplan bounds, and FULL clock routing from corporate
  Synopsys ICC2/Fusion Compiler and/or Cadence Innovus (CCOpt) run directories.
- Implement `create_via_layer_resolver()` returning a `ViaLayerResolver` subclass (e.g. selecting a per-PDK
  rule module under `vwp/integration/company_floorplan/via_rules_<pdk>.py`) to resolve PDK-specific DEF/LEF
  via masters into `(from_layer, to_layer, orientation)` or stacked layer-pair lists.
- Implement `create_top_bus_resolver()` returning a `TopBusResolver` subclass that lists the authoritative TOP
  inter-block / TOP-IO buses (`TopBusSpec`: bus name, protocol, master->slave instances, pin names, bit width)
  from company interconnect specs or DEF net connectivity (`TopBusContext.iter_nets()`). The shared core places
  the buses on block edges; without a resolver no TOP buses are produced.
- Implement `create_block_bus_resolver()` returning a `BlockBusInstanceResolver` subclass that lists the
  authoritative sub-block internal bus instances (`BlockBusSpec`: hierarchy path, optional bus_name, protocol,
  role, pins, related_srams) for checklist #4 (Async Bridge / AHB Bus Access). Without a resolver no automatic
  bus instance highlights are produced.
- Implement `create_scan_resolver()` returning a `FloorplanScanResolver` subclass that identifies corporate
  DFT/Scan controllers & elements (`ScanElementSpec`: OCC, EDT decompressor/compactor, WBR, Lockup, SIB, PSE)
  and optionally discovers standalone `.scandef` files in the local VWP run directory. Without a resolver,
  standard DEF `SCANCHAINS` (`--scan-def` or inline DEF) and `--scan-map` still work.
- Implement `extract_bist_groups(...)` to map extracted SRAM instances to `{bist_group, controller}`.
- Read ONLY local files in the VWP run directory; NEVER write to a DB or upload raw DEF/LEF/netlists.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from common.floorplan.block_bus_resolver import BlockBusInstanceResolver
from common.floorplan.classifier import FloorplanCellClassifier, FloorplanMacroClassifier
from common.floorplan.cts_extractor import FloorplanCtsExtractor
from common.floorplan.scan_resolver import FloorplanScanResolver
from common.floorplan.top_bus_resolver import TopBusResolver
from common.floorplan.via_resolver import ViaLayerResolver


class CorporateBistNotConfigured(RuntimeError):
    """Raised when --use-corporate-bist is requested before wiring the internal BIST extractor."""


class CorporateClassifierNotConfigured(RuntimeError):
    """Raised when --use-corporate-classifier is requested before wiring a FloorplanMacroClassifier."""


class CorporateCellClassifierNotConfigured(RuntimeError):
    """Raised when --use-corporate-cell-classifier is requested before wiring a FloorplanCellClassifier."""


class CorporateCtsExtractorNotConfigured(RuntimeError):
    """Raised when --use-corporate-cts-extractor is requested before wiring a FloorplanCtsExtractor."""


class CorporateViaResolverNotConfigured(RuntimeError):
    """Raised when --use-corporate-via-resolver is requested before wiring a ViaLayerResolver."""


class CorporateTopBusResolverNotConfigured(RuntimeError):
    """Raised when --use-corporate-top-bus-resolver is requested before wiring a TopBusResolver."""


class CorporateBlockBusResolverNotConfigured(RuntimeError):
    """Raised when --use-corporate-block-bus-resolver is requested before wiring a BlockBusInstanceResolver."""


class CorporateScanResolverNotConfigured(RuntimeError):
    """Raised when --use-corporate-scan-resolver is requested before wiring a FloorplanScanResolver."""


def create_macro_classifier() -> FloorplanMacroClassifier | None:
    """Return a corporate `FloorplanMacroClassifier` instance, or `None` to use built-in LEF/master classification."""
    return None


def create_cell_classifier() -> FloorplanCellClassifier | None:
    """Return a corporate `FloorplanCellClassifier` instance, or `None` to use built-in filler/physical-cell filtering."""
    return None


def create_cts_extractor() -> FloorplanCtsExtractor | None:
    """Return a corporate `FloorplanCtsExtractor` (ICC2/Fusion Compiler & Innovus), or `None` to use built-in DEF/+--cts-dump."""
    return None


def create_via_layer_resolver() -> ViaLayerResolver | None:
    """Return a corporate `ViaLayerResolver` (e.g. `company_floorplan/via_rules_<pdk>.py`), or `None` for built-in fallback."""
    return None


def create_top_bus_resolver() -> TopBusResolver | None:
    """Return a corporate `TopBusResolver` (TOP bus connectivity), or `None`: TOP scenes then carry no bus links."""
    return None


def create_block_bus_resolver() -> BlockBusInstanceResolver | None:
    """Return a corporate `BlockBusInstanceResolver` (sub-block bus instances), or `None`: scenes then carry none."""
    return None


def create_scan_resolver() -> FloorplanScanResolver | None:
    """Return a corporate `FloorplanScanResolver` (OCC/EDT/WBR/Lockup + Scan DEF discovery), or `None`."""
    return None


def extract_bist_groups(
    sram_instances: list[dict[str, Any]],
    *,
    work_dir: Path,
    project: str,
    block: str,
    fp_ver: str,
    design_stage: str | None = None,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
) -> dict[str, dict[str, str | None] | str]:
    """Return instance-to-BIST-group assignments for extracted SRAM/Memory macros."""
    raise CorporateBistNotConfigured(
        "Corporate BIST extractor is not configured yet. Implement vwp/integration/corporate_floorplan.py "
        "or pass --bist-map <json|csv>."
    )
