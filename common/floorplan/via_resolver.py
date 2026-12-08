"""Abstract corporate PDK via-master -> metal-layer-pair (+ optional orientation) resolver contract.

Why this abstraction exists:
- Via master naming conventions vary widely across foundries and process nodes (e.g. single-cut vs bar vias,
  orientation suffixes, multi-cut/stacked vias) and DEF files often omit LEF-defined via masters from their
  `VIAS` header section.
- Relying on DEF `NEW <layer>` context alone can misclassify a large fraction of via layer pairs when routed
  segments are ordered non-sequentially or at pin-landing / stacked transitions.
- Keeping PDK-specific naming rules out of the shared public core lets internal VWP teams add per-PDK rule
  modules under `vwp/integration/company_floorplan/` (e.g. `via_rules_<pdk>.py`) and select them from
  `vwp/integration/corporate_floorplan.py:create_via_layer_resolver()` without editing protected common code.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class ViaLayerResolution:
    """Resolved metal-layer pair, optional orientation tag, and optional cut tag for a single via cut."""

    from_layer: str
    to_layer: str
    orientation: str | None = None
    cut: str | None = None


ViaLayerTuple = tuple[str, str] | tuple[str, str, str | None] | tuple[str, str, str | None, str | None]
ViaLayerEntry = ViaLayerResolution | ViaLayerTuple
ViaResolutionResult = ViaLayerEntry | Sequence[ViaLayerEntry] | None


def _normalize_tag(tag: str | None) -> str | None:
    if tag is None:
        return None
    cleaned = str(tag).strip().upper().replace(":", "_").replace("@", "_")
    return cleaned or None


def _normalize_orientation(orientation: str | None) -> str | None:
    return _normalize_tag(orientation)


def _coerce_single_entry(item: Any) -> ViaLayerResolution | None:
    if isinstance(item, ViaLayerResolution):
        fl = item.from_layer.strip()
        tl = item.to_layer.strip()
        if not fl or not tl or fl == tl:
            return None
        return ViaLayerResolution(fl, tl, _normalize_tag(item.orientation), _normalize_tag(item.cut))
    if isinstance(item, tuple) and len(item) in (2, 3, 4) and isinstance(item[0], str) and isinstance(item[1], str):
        fl = item[0].strip()
        tl = item[1].strip()
        if not fl or not tl or fl == tl:
            return None
        orient = item[2] if len(item) >= 3 else None
        if orient is not None and not isinstance(orient, str):
            raise TypeError(f"ViaLayerResolver orientation must be str or None, got {type(orient).__name__}.")
        cut = item[3] if len(item) == 4 else None
        if cut is not None and not isinstance(cut, str):
            raise TypeError(f"ViaLayerResolver cut must be str or None, got {type(cut).__name__}.")
        return ViaLayerResolution(fl, tl, _normalize_tag(orient), _normalize_tag(cut))
    raise TypeError(
        "ViaLayerResolver.resolve() must return None, (from_layer, to_layer[, orientation[, cut]]), "
        "ViaLayerResolution, or a sequence of those entries."
    )


def normalize_via_resolution(raw: ViaResolutionResult) -> tuple[ViaLayerResolution, ...] | None:
    """Normalize a `ViaLayerResolver.resolve()` return value into a non-empty tuple of `ViaLayerResolution` or `None`."""
    if raw is None:
        return None
    if isinstance(raw, ViaLayerResolution):
        entry = _coerce_single_entry(raw)
        return (entry,) if entry is not None else None
    if isinstance(raw, tuple) and len(raw) in (2, 3, 4) and isinstance(raw[0], str) and isinstance(raw[1], str):
        entry = _coerce_single_entry(raw)
        return (entry,) if entry is not None else None
    if isinstance(raw, (str, bytes)):
        raise TypeError("ViaLayerResolver.resolve() cannot return a bare string or bytes.")
    if isinstance(raw, Sequence):
        if not raw:
            return None
        entries: list[ViaLayerResolution] = []
        for item in raw:
            entry = _coerce_single_entry(item)
            if entry is not None:
                entries.append(entry)
        return tuple(entries) if entries else None
    raise TypeError(
        f"Unsupported ViaLayerResolver.resolve() return type: {type(raw).__name__}."
    )


class ViaLayerResolver(ABC):
    """Abstract corporate PDK via-master resolver plugged into `vwp/integration/corporate_floorplan.py`."""

    def prepare(
        self,
        *,
        work_dir: Path,
        project: str,
        block: str,
        fp_ver: str,
        scope_kind: str = "subblock",
        lef_macros: dict[str, dict[str, Any]] | None = None,
        design_stage: str | None = None,
        net_ver: str | None = None,
        revision: str | None = None,
        layout: str | None = None,
        eco_num: str | None = None,
    ) -> None:
        """Optional one-time hook called before DEF `NETS` extraction (read-only local inspection only)."""
        return None

    @abstractmethod
    def resolve(self, via_name: str) -> ViaResolutionResult:
        """Resolve a DEF/LEF `via_name` into metal layer pair(s), optional orientation, and optional cut tag.

        Return one of:
        - `(from_layer, to_layer)`, `(from_layer, to_layer, orientation)`,
          `(from_layer, to_layer, orientation, cut)`, or `ViaLayerResolution(...)`
        - A stacked list/sequence of the above entries, e.g. `[("M1", "M2", "VH", "1CUT"), ("M2", "M3", "HV", "2CUT")]`
        - `None` to fall back to DEF `VIAS` -> context (`next_layer_idx`) -> built-in name hint -> `cur_layer`

        Note: The extractor memoizes `resolve(via_name)` per unique via master name.
        """
