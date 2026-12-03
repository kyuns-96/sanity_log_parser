"""Canonical physical PnR & post-chip_finish ECO stage ordering, normalization, and naming helpers.

Shared neutral module with zero server-role imports (`vwp`, `vwp_bridge`, `oa`) so
VWP CLI, VWP-bridge ingest, Area/Power stage matching, and OA APIs share one unified
`eco_num` progression contract:
  syn -> place -> cts -> psyn -> route -> route_opt -> chip_finish -> eco00..eco99 (+ custom eco_num)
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
    key: str
    order: int
    label: str
    title_ko: str
    expects_cts: bool
    is_eco: bool = False


DESIGN_STEP_SPECS: tuple[DesignStepSpec, ...] = (
    DesignStepSpec("syn", 0, "SYN", "물리 합성", False, False),
    DesignStepSpec("place", 1, "PLACE", "배치 (Place)", False, False),
    DesignStepSpec("cts", 2, "CTS", "클럭 트리 (CTS)", True, False),
    DesignStepSpec("psyn", 3, "PSYN", "Post-CTS 최적화 (PSYN)", True, False),
    DesignStepSpec("route", 4, "ROUTE", "라우팅 (Route)", True, False),
    DesignStepSpec("route_opt", 5, "ROUTE_OPT", "Post-Route 최적화", True, False),
    DesignStepSpec("chip_finish", 6, "CHIP_FINISH", "Chip Finish", True, False),
)

DESIGN_STEP_BY_KEY: dict[str, DesignStepSpec] = {spec.key: spec for spec in DESIGN_STEP_SPECS}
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
_ECO_NUM_RE = re.compile(r"^eco[_\-]?(\d{1,3})$", re.IGNORECASE)


def parse_eco_stage_number(raw: str | None) -> int | None:
    """Return numeric ECO index (e.g. `eco01` / `ECO_1` -> 1) when `raw` matches `ecoNN`."""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = _STEP_SEP_RE.sub("_", raw.strip()).strip("_")
    m = _ECO_NUM_RE.match(cleaned)
    return int(m.group(1)) if m else None


def normalize_design_step(raw: str) -> str:
    """Normalize a PnR stage (`syn`..`chip_finish`) or ECO stage (`eco00`..`eco99`) into canonical form."""
    if not isinstance(raw, str):
        raise ValueError(
            f"Unsupported stage/eco_num: {raw!r}. Expected one of {', '.join(CANONICAL_DESIGN_STEPS)} or eco00..eco99."
        )
    resolved = try_normalize_design_step(raw)
    if resolved is None:
        raise ValueError(
            f"Unsupported stage/eco_num {raw!r}. Expected one of: {', '.join(CANONICAL_DESIGN_STEPS)} or eco00..eco99."
        )
    return resolved


def try_normalize_design_step(raw: str | None) -> str | None:
    """Return canonical stage key if `raw` matches a known PnR step/alias or `eco00..eco99`, else None."""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = _STEP_SEP_RE.sub("_", raw.strip().lower()).strip("_")
    if cleaned in _STEP_ALIASES:
        return _STEP_ALIASES[cleaned]
    eco_idx = parse_eco_stage_number(cleaned)
    if eco_idx is not None:
        return f"eco{eco_idx:02d}"
    return None


def normalize_eco_stage(raw: str | None) -> str | None:
    """Normalize `eco_num` for ordering/display while preserving arbitrary company `eco_num` strings."""
    if not raw or not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None
    canon = try_normalize_design_step(trimmed)
    return canon if canon is not None else trimmed


def design_step_order(raw: str | None) -> tuple[int, str]:
    """Deterministic progression sort key: syn(0)..chip_finish(6) < eco00(100)..eco99(199) < custom(500) < none(999)."""
    if not raw or not isinstance(raw, str) or not raw.strip():
        return (999, "")
    canon = try_normalize_design_step(raw)
    if canon is not None:
        if canon in DESIGN_STEP_ORDER:
            return (DESIGN_STEP_ORDER[canon], canon)
        eco_idx = parse_eco_stage_number(canon)
        if eco_idx is not None:
            return (100 + eco_idx, canon)
    cleaned = raw.strip()
    return (500, cleaned.lower())


def design_step_spec(raw: str | None) -> DesignStepSpec | None:
    """Return display metadata for a canonical PnR step, `eco00..eco99`, or custom `eco_num`."""
    stage = normalize_eco_stage(raw)
    if not stage:
        return None
    if stage in DESIGN_STEP_BY_KEY:
        return DESIGN_STEP_BY_KEY[stage]
    eco_idx = parse_eco_stage_number(stage)
    if eco_idx is not None:
        code = f"{eco_idx:02d}"
        return DesignStepSpec(
            key=f"eco{code}",
            order=100 + eco_idx,
            label=f"ECO{code}",
            title_ko=f"ECO {code}",
            expects_cts=True,
            is_eco=True,
        )
    return DesignStepSpec(
        key=stage,
        order=500,
        label=stage.upper(),
        title_ko=f"ECO ({stage})",
        expects_cts=True,
        is_eco=True,
    )


def catalog_series_key(
    *,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
) -> tuple[str, str, str] | None:
    """Group key for snapshots belonging to the same `(net_ver, revision, layout)` progression series."""
    nv = (net_ver or "").strip()
    rv = (revision or "").strip()
    ly = (layout or "").strip().upper()
    if not nv and not rv:
        return None
    return (nv, rv, ly)


def design_stages_match(a: str | None, b: str | None) -> bool:
    """Compare two EDA design_stage/eco labels using canonical PnR/ECO equivalence when both resolve.

    When both labels normalize to a canonical PnR step (`clock_opt` == `cts`) or ECO stage
    (`ECO_01` == `eco01`), equality is checked on the canonical key. Otherwise falls back to
    exact string equality so non-standard stages stay strictly distinct.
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


def previous_design_step(step: str) -> str | None:
    """Return the immediately preceding canonical stage (`eco01` -> `eco00` -> `chip_finish` -> ... -> `syn`)."""
    canon = try_normalize_design_step(step)
    if canon is None:
        return None
    if canon in DESIGN_STEP_ORDER:
        idx = DESIGN_STEP_ORDER[canon]
        return CANONICAL_DESIGN_STEPS[idx - 1] if idx > 0 else None
    eco_idx = parse_eco_stage_number(canon)
    if eco_idx is not None:
        if eco_idx == 0:
            return "chip_finish"
        return f"eco{eco_idx - 1:02d}"
    return None


def next_design_step(step: str) -> str | None:
    """Return the immediately following canonical stage (`chip_finish` -> `eco00`, `eco00` -> `eco01`)."""
    canon = try_normalize_design_step(step)
    if canon is None:
        return None
    if canon in DESIGN_STEP_ORDER:
        idx = DESIGN_STEP_ORDER[canon]
        return CANONICAL_DESIGN_STEPS[idx + 1] if idx + 1 < len(CANONICAL_DESIGN_STEPS) else "eco00"
    eco_idx = parse_eco_stage_number(canon)
    if eco_idx is not None and eco_idx < 99:
        return f"eco{eco_idx + 1:02d}"
    return None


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


def format_catalog_fp_ver(
    *,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    max_len: int = 120,
) -> str:
    """Build a deterministic, printable <=120-char tag for a unified catalog version (`NET_VER/REV/LAYOUT/ECO`)."""
    parts = [p.strip() for p in (net_ver, revision, layout, eco_num) if isinstance(p, str) and p.strip()]
    label = "/".join(parts) if parts else "version"
    if len(label) <= max_len:
        return label
    suffix = f"~{sha256(label.encode('utf-8')).hexdigest()[:8]}"
    keep = max(1, max_len - len(suffix))
    return label[:keep] + suffix


def format_version_step_label(
    *,
    net_ver: str | None = None,
    revision: str | None = None,
    layout: str | None = None,
    eco_num: str | None = None,
    step: str | None = None,
    max_len: int = 120,
) -> str:
    """Build a deterministic <=120-char tag; omits `@step` when `step` is absent or matches `eco_num`."""
    if not step or not step.strip():
        return format_catalog_fp_ver(
            net_ver=net_ver, revision=revision, layout=layout, eco_num=eco_num, max_len=max_len,
        )
    stage = normalize_eco_stage(step)
    eco_stage = normalize_eco_stage(eco_num)
    if not stage or (eco_stage and design_stages_match(stage, eco_stage)):
        return format_catalog_fp_ver(
            net_ver=net_ver, revision=revision, layout=layout, eco_num=eco_num, max_len=max_len,
        )
    parts = [p.strip() for p in (net_ver, revision, layout, eco_num) if isinstance(p, str) and p.strip()]
    base = "/".join(parts) if parts else "version"
    label = f"{base}@{stage}"
    if len(label) <= max_len:
        return label
    suffix = f"~{sha256(label.encode('utf-8')).hexdigest()[:8]}@{stage}"
    keep = max(1, max_len - len(suffix))
    return base[:keep] + suffix


def scoped_view_name(step: str | None, view_name: str) -> str:
    """Prefix `view_name` with `<step>:` when a legacy step namespace is explicitly requested."""
    raw = (view_name or "").strip()
    if not step:
        return raw
    stage = normalize_eco_stage(step)
    if not stage:
        return raw
    prefix = f"{stage}:"
    return raw if raw.startswith(prefix) else f"{prefix}{raw}"


def strip_step_view_prefix(step: str | None, view_name: str) -> str:
    """Strip any legacy `<step>:` namespace prefix for clean UI display."""
    raw = (view_name or "").strip()
    if not step:
        return raw
    for candidate in (step.strip(), normalize_eco_stage(step)):
        if candidate and raw.startswith(f"{candidate}:"):
            return raw[len(candidate) + 1:]
    return raw


def is_internal_pack_view_name(view_name: str) -> bool:
    """Return True if `view_name` belongs to an internal cell_pack, cell_name_pack, cts_pack, or routing_pack artifact."""
    raw = (view_name or "").strip()
    if raw.startswith(("cell_pack:", "cell_name_pack:", "cts_pack:", "routing_pack:")):
        return True
    head, sep, rest = raw.partition(":")
    if sep and head and rest.startswith(("cell_pack:", "cell_name_pack:", "cts_pack:", "routing_pack:")):
        return True
    return False


def is_vector_master_view_name(view_name: str, step: str | None = None) -> bool:
    """Return True if `view_name` is the vector master scene (plain or legacy `<step>:vector_master`)."""
    raw = (view_name or "").strip()
    if raw == "vector_master":
        return True
    if step:
        for candidate in (step.strip(), normalize_eco_stage(step)):
            if candidate and raw == f"{candidate}:vector_master":
                return True
    return raw.endswith(":vector_master")


def compute_scene_step_kpi(
    scene: dict[str, Any] | None,
    *,
    cell_pack: dict[str, Any] | None = None,
    cts_pack: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute lightweight per-stage KPI summary stored on tracking records for fast progression views."""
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
    "catalog_series_key",
    "compute_scene_step_kpi",
    "design_stages_match",
    "design_step_order",
    "design_step_spec",
    "format_catalog_fp_ver",
    "format_version_label",
    "format_version_step_label",
    "is_internal_pack_view_name",
    "is_vector_master_view_name",
    "next_design_step",
    "normalize_design_step",
    "normalize_eco_stage",
    "parse_eco_stage_number",
    "previous_design_step",
    "scoped_view_name",
    "strip_step_view_prefix",
    "try_normalize_design_step",
]
