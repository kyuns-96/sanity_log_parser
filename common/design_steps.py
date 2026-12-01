"""Canonical physical design PnR step catalog, normalization, and view-name scoping.

Shared neutral module with zero server-role imports (`vwp`, `vwp_bridge`, `oa`) so
VWP CLI, VWP-bridge ingest, Area/Power stage matching, and OA APIs share one step contract.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import inspect
import re
from typing import Any, Callable, Literal

DesignStep = Literal["syn", "place", "cts", "psyn", "route", "route_opt", "chip_finish"]

CANONICAL_DESIGN_STEPS: tuple[DesignStep, ...] = (
    "syn",
    "place",
    "cts",
    "psyn",
    "route",
    "route_opt",
    "chip_finish",
)


@dataclass(frozen=True)
class DesignStepSpec:
    key: DesignStep
    order: int
    label: str
    title_ko: str
    expects_cts: bool


DESIGN_STEP_SPECS: tuple[DesignStepSpec, ...] = (
    DesignStepSpec("syn", 0, "SYN", "물리 합성", False),
    DesignStepSpec("place", 1, "PLACE", "배치 (Place)", False),
    DesignStepSpec("cts", 2, "CTS", "클럭 트리 (CTS)", True),
    DesignStepSpec("psyn", 3, "PSYN", "Post-CTS 최적화 (PSYN)", True),
    DesignStepSpec("route", 4, "ROUTE", "라우팅 (Route)", True),
    DesignStepSpec("route_opt", 5, "ROUTE_OPT", "Post-Route 최적화", True),
    DesignStepSpec("chip_finish", 6, "CHIP_FINISH", "Chip Finish", True),
)

DESIGN_STEP_BY_KEY: dict[DesignStep, DesignStepSpec] = {spec.key: spec for spec in DESIGN_STEP_SPECS}
DESIGN_STEP_ORDER: dict[str, int] = {spec.key: spec.order for spec in DESIGN_STEP_SPECS}

_STEP_ALIASES: dict[str, DesignStep] = {
    "syn": "syn",
    "synth": "syn",
    "synthesis": "syn",
    "phys_syn": "syn",
    "physical_syn": "syn",
    "physical_synthesis": "syn",
    "compile": "syn",
    "compile_fusion": "syn",
    "dc": "syn",
    "dcg": "syn",
    "place": "place",
    "place_opt": "place",
    "placement": "place",
    "init_place": "place",
    "pre_cts": "place",
    "prects": "place",
    "cts": "cts",
    "clock_opt": "cts",
    "clock_tree": "cts",
    "ccopt": "cts",
    "clock": "cts",
    "psyn": "psyn",
    "psyn_opt": "psyn",
    "post_cts": "psyn",
    "postcts": "psyn",
    "post_cts_opt": "psyn",
    "clock_opt_final": "psyn",
    "route": "route",
    "route_auto": "route",
    "routing": "route",
    "detail_route": "route",
    "droute": "route",
    "route_opt": "route_opt",
    "routeopt": "route_opt",
    "post_route": "route_opt",
    "postroute": "route_opt",
    "post_route_opt": "route_opt",
    "ropt": "route_opt",
    "chip_finish": "chip_finish",
    "chipfinish": "chip_finish",
    "finish": "chip_finish",
    "signoff": "chip_finish",
    "final": "chip_finish",
}

_STEP_SEP_RE = re.compile(r"[\s\-/]+")


def normalize_design_step(raw: str) -> DesignStep:
    """Normalize a PnR step name or common EDA alias into one of the 7 canonical steps."""
    if not isinstance(raw, str):
        raise ValueError(f"Unsupported design step: {raw!r}. Expected one of {', '.join(CANONICAL_DESIGN_STEPS)}.")
    cleaned = _STEP_SEP_RE.sub("_", raw.strip().lower()).strip("_")
    resolved = _STEP_ALIASES.get(cleaned)
    if resolved is None:
        raise ValueError(
            f"Unsupported design step {raw!r}. Expected one of: {', '.join(CANONICAL_DESIGN_STEPS)}."
        )
    return resolved


def try_normalize_design_step(raw: str | None) -> DesignStep | None:
    """Return canonical DesignStep if `raw` matches a known step/alias, else None."""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = _STEP_SEP_RE.sub("_", raw.strip().lower()).strip("_")
    return _STEP_ALIASES.get(cleaned)


def design_stages_match(a: str | None, b: str | None) -> bool:
    """Compare two EDA design_stage labels using canonical 7-step equivalence when both resolve.

    When both labels normalize to one of the 7 canonical PnR steps (for example `clock_opt`
    and `cts`, or `post_route` and `route_opt`), equality is checked on the canonical step.
    Otherwise falls back to exact string equality so non-standard stages stay strictly distinct.
    """
    if a == b:
        return True
    if not isinstance(a, str) or not isinstance(b, str):
        return False
    ca = try_normalize_design_step(a)
    cb = try_normalize_design_step(b)
    if ca is not None and cb is not None:
        return ca == cb
    return False


def previous_design_step(step: str) -> DesignStep | None:
    """Return the immediately preceding canonical step, or None for `syn`."""
    canon = normalize_design_step(step)
    idx = DESIGN_STEP_ORDER[canon]
    return CANONICAL_DESIGN_STEPS[idx - 1] if idx > 0 else None


def next_design_step(step: str) -> DesignStep | None:
    """Return the immediately following canonical step, or None for `chip_finish`."""
    canon = normalize_design_step(step)
    idx = DESIGN_STEP_ORDER[canon]
    return CANONICAL_DESIGN_STEPS[idx + 1] if idx + 1 < len(CANONICAL_DESIGN_STEPS) else None


def format_version_label(
    *,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
) -> str:
    """Build a human-readable Design Atlas version label (`NET_VER · REV · LAYOUT · ECO`)."""
    parts = [p.strip() for p in (net_ver, revision, layout, eco_num) if isinstance(p, str) and p.strip()]
    return " · ".join(parts)


def format_version_step_label(
    *,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    step: str,
    max_len: int = 120,
) -> str:
    """Build a deterministic, printable <=120-char tag binding version identity and canonical step."""
    canon_step = normalize_design_step(step)
    parts = [p.strip() for p in (net_ver, revision, layout, eco_num) if isinstance(p, str) and p.strip()]
    base = "/".join(parts) if parts else "version"
    label = f"{base}@{canon_step}"
    if len(label) <= max_len:
        return label
    suffix = f"~{sha256(label.encode('utf-8')).hexdigest()[:8]}@{canon_step}"
    keep = max(1, max_len - len(suffix))
    return base[:keep] + suffix


def scoped_view_name(step: str | None, view_name: str) -> str:
    """Prefix `view_name` with `<step>:` so step artifacts never collide on legacy unique indexes."""
    raw = (view_name or "").strip()
    if not step:
        return raw
    canon = normalize_design_step(step)
    prefix = f"{canon}:"
    return raw if raw.startswith(prefix) else f"{prefix}{raw}"


def strip_step_view_prefix(step: str | None, view_name: str) -> str:
    """Strip the `<step>:` namespace prefix for clean UI display."""
    raw = (view_name or "").strip()
    if not step:
        return raw
    canon = try_normalize_design_step(step)
    if canon and raw.startswith(f"{canon}:"):
        return raw[len(canon) + 1:]
    return raw


def is_internal_pack_view_name(view_name: str) -> bool:
    """Return True if `view_name` belongs to an internal cell_pack or cts_pack artifact."""
    raw = (view_name or "").strip()
    if raw.startswith(("cell_pack:", "cts_pack:")):
        return True
    head, sep, rest = raw.partition(":")
    if sep and head in DESIGN_STEP_ORDER and rest.startswith(("cell_pack:", "cts_pack:")):
        return True
    return False


def is_vector_master_view_name(view_name: str, step: str | None = None) -> bool:
    """Return True if `view_name` is the vector master scene for the given step (or legacy)."""
    raw = (view_name or "").strip()
    if step:
        canon = try_normalize_design_step(step)
        if canon and raw == f"{canon}:vector_master":
            return True
    return raw == "vector_master"


def compute_scene_step_kpi(
    scene: dict[str, Any] | None,
    *,
    cell_pack: dict[str, Any] | None = None,
    cts_pack: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute lightweight per-step KPI summary stored on tracking records for fast progression views."""
    sc = scene if isinstance(scene, dict) else {}
    stats = sc.get("stats") if isinstance(sc.get("stats"), dict) else {}
    grid = sc.get("density_grid") if isinstance(sc.get("density_grid"), list) else []
    non_zero = [int(v) for v in grid if isinstance(v, (int, float)) and v > 0]
    density_peak = max(non_zero) if non_zero else 0
    density_mean = round(sum(non_zero) / len(non_zero), 1) if non_zero else 0.0
    density_hotspots = sum(1 for v in non_zero if v >= 85)

    kpi: dict[str, Any] = {
        "std_cell_count": int(stats.get("std_cell_count") or 0),
        "macro_count": int(stats.get("macro_count") or len(sc.get("macros") or [])),
        "sram_count": int(stats.get("sram_count") or 0),
        "ignored_cell_count": int(stats.get("ignored_cell_count") or 0),
        "die_area_um2": float(stats.get("die_area_um2") or 0.0),
        "density_peak_pct": density_peak,
        "density_mean_pct": density_mean,
        "density_hotspot_bins": density_hotspots,
        "has_cell_pack": bool(cell_pack),
        "has_cts_pack": bool(cts_pack),
    }
    if isinstance(cell_pack, dict):
        kpi["cell_pack_cell_count"] = int(cell_pack.get("cell_count") or 0)
        kpi["cell_pack_total_bytes"] = int(cell_pack.get("total_bytes") or 0)
    if isinstance(cts_pack, dict):
        kpi["cts_clock_count"] = int(cts_pack.get("clock_count") or 0)
        kpi["cts_node_count"] = int(cts_pack.get("node_count") or 0)
        kpi["cts_sink_count"] = int(cts_pack.get("sink_count") or 0)
        kpi["cts_max_depth"] = int(cts_pack.get("max_depth") or 0)
        kpi["cts_worst_skew_ps"] = cts_pack.get("global_worst_skew_ps")
        kpi["cts_out_of_bound_sinks"] = int(cts_pack.get("out_of_bound_sinks") or 0)
        kpi["cts_routing_mode"] = cts_pack.get("routing_mode")
    return kpi


def call_with_supported_kwargs(fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
    """Invoke `fn` passing only the keyword arguments its signature accepts (or all if `**kwargs`)."""
    sig = inspect.signature(fn)
    params = sig.parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return fn(*args, **kwargs)
    filtered = {k: v for k, v in kwargs.items() if k in params}
    return fn(*args, **filtered)


__all__ = [
    "CANONICAL_DESIGN_STEPS",
    "DESIGN_STEP_BY_KEY",
    "DESIGN_STEP_ORDER",
    "DESIGN_STEP_SPECS",
    "DesignStep",
    "DesignStepSpec",
    "call_with_supported_kwargs",
    "compute_scene_step_kpi",
    "format_version_label",
    "format_version_step_label",
    "is_internal_pack_view_name",
    "is_vector_master_view_name",
    "next_design_step",
    "normalize_design_step",
    "previous_design_step",
    "scoped_view_name",
    "strip_step_view_prefix",
    "try_normalize_design_step",
]
