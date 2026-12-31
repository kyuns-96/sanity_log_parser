"""Strict schema sanitizers for Category A Floorplan Review actions (View/Navigation/Inspection)."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

from .catalog import (
    ALLOWED_CELL_KIND_FILTERS,
    ALLOWED_COLOR_CLEAR_SCOPES,
    ALLOWED_COLOR_FILL_STYLES,
    ALLOWED_COLOR_MANAGE_OPS,
    ALLOWED_COLOR_TARGETS,
    ALLOWED_COMPARE_LAYOUTS,
    ALLOWED_CTS_COLORS,
    ALLOWED_CTS_ROUTE_COLORS,
    ALLOWED_CTS_TABS,
    ALLOWED_DENSITY_MODES,
    ALLOWED_DRIVE_FOCUS_BUCKETS,
    ALLOWED_HEATMAP_CELL_SCOPES,
    ALLOWED_INSPECTOR_TABS,
    ALLOWED_LAYERS,
    ALLOWED_PMK_KINDS,
    ALLOWED_PT_ACTIONS,
    ALLOWED_STA_CAUSES,
    ALLOWED_STA_CHECK_FILTERS,
    ALLOWED_STA_HEATMAP_METRICS,
    ALLOWED_SCAN_ELEMENT_KINDS,
    ALLOWED_SCAN_TABS,
    ALLOWED_SPATIAL_SIDES,
    ALLOWED_TOOLS,
    ALLOWED_VT_FILTER_MODES,
    ALLOWED_VT_FOCUS_CLASSES,
    MAX_PATTERNS_PER_HIGHLIGHT,
)
from .lenient_json import (
    _clean_bbox,
    _clean_pane,
    _clean_str,
    _coerce_bool,
    _coerce_num,
    _is_finite_num,
)
from .weak_normalizer import (
    _CELL_TYPE_ALIASES,
    _KO_LAYOUT_MAP,
    _normalize_keys_dict,
)

ActionHandler = Callable[[dict[str, Any]], dict[str, Any] | None]

_SPATIAL_SIDE_MAP: dict[str, str] = {
    "left": "left", "l": "left", "w": "left", "west": "left", "왼쪽": "left", "좌": "left", "좌측": "left", "좌반": "left", "왼쪽절반": "left",
    "right": "right", "r": "right", "e": "right", "east": "right", "오른쪽": "right", "우": "right", "우측": "right", "우반": "right", "오른쪽절반": "right",
    "top": "top", "t": "top", "n": "top", "north": "top", "위": "top", "위쪽": "top", "상": "top", "상단": "top", "상반": "top",
    "bottom": "bottom", "b": "bottom", "s": "bottom", "south": "bottom", "아래": "bottom", "아래쪽": "bottom", "하": "bottom", "하단": "bottom", "하반": "bottom",
    "top_left": "top_left", "topleft": "top_left", "nw": "top_left", "좌상": "top_left", "좌상단": "top_left", "왼쪽위": "top_left",
    "top_right": "top_right", "topright": "top_right", "ne": "top_right", "우상": "top_right", "우상단": "top_right", "오른쪽위": "top_right",
    "bottom_left": "bottom_left", "bottomleft": "bottom_left", "sw": "bottom_left", "좌하": "bottom_left", "좌하단": "bottom_left", "왼쪽아래": "bottom_left",
    "bottom_right": "bottom_right", "bottomright": "bottom_right", "se": "bottom_right", "우하": "bottom_right", "우하단": "bottom_right", "오른쪽아래": "bottom_right",
}


def _init_action_out(raw: dict[str, Any]) -> dict[str, Any]:
    action_type = _clean_str(raw.get("type"), 64) or ""
    out: dict[str, Any] = {"type": action_type}
    pane = _clean_pane(raw.get("pane"))
    if pane is not None:
        out["pane"] = pane
    return out


def _sanitize_noop_out(raw: dict[str, Any]) -> dict[str, Any] | None:
    return _init_action_out(raw)


def _sanitize_enabled_only(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    bv = _coerce_bool(raw.get("enabled"))
    if bv is None:
        return None
    out["enabled"] = bv
    return out


def _sanitize_generic_fields(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for key, val in raw.items():
        if key in ("type", "pane"):
            continue
        if isinstance(val, (bool, type(None))):
            out[key] = val
        elif _is_finite_num(val):
            out[key] = val
        elif isinstance(val, str):
            out[key] = val[:2000]
        elif isinstance(val, list) and len(val) <= 60:
            cleaned_list = []
            for elem in val:
                if isinstance(elem, str):
                    cleaned_list.append(elem[:240])
                elif _is_finite_num(elem):
                    cleaned_list.append(elem)
            out[key] = cleaned_list
        elif isinstance(val, dict) and len(val) <= 16:
            cleaned_dict = {}
            for dk, dv in val.items():
                if isinstance(dk, str) and len(dk) <= 64:
                    if isinstance(dv, (bool, str)) or _is_finite_num(dv):
                        cleaned_dict[dk] = dv[:240] if isinstance(dv, str) else dv
            out[key] = cleaned_dict
    return out


def _sanitize_camera_pan_zoom(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for k in ("zoom", "panX", "panY"):
        v = _coerce_num(raw.get(k))
        if v is not None:
            out[k] = max(0.5, min(1_000_000.0, v)) if k == "zoom" else v
    return out if any(k in out for k in ("zoom", "panX", "panY")) else None


def _sanitize_camera_focus_point(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    xv = _coerce_num(raw.get("x"))
    yv = _coerce_num(raw.get("y"))
    if xv is None or yv is None:
        return None
    out["x"] = xv
    out["y"] = yv
    mz = _coerce_num(raw.get("minZoom"))
    if mz is not None:
        out["minZoom"] = max(0.5, min(1_000_000.0, mz))
    return out


def _sanitize_camera_focus_bbox(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    bbox = _clean_bbox(raw.get("bbox"))
    if bbox is None:
        return None
    out["bbox"] = bbox
    pr = _coerce_num(raw.get("paddingRatio"))
    if pr is not None:
        out["paddingRatio"] = max(0.0, min(1.0, pr))
    return out


def _sanitize_camera_focus_cell(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    cname = _clean_str(raw.get("name") or raw.get("query") or raw.get("cell") or raw.get("inst"), 240)
    xv = _coerce_num(raw.get("x"))
    yv = _coerce_num(raw.get("y"))
    if not cname and (xv is None or yv is None):
        return None
    if cname:
        out["name"] = cname
    if xv is not None and yv is not None:
        out["x"] = xv
        out["y"] = yv
    mz = _coerce_num(raw.get("minZoom"))
    if mz is not None:
        out["minZoom"] = max(0.5, min(1_000_000.0, mz))
    return out


def _sanitize_camera_focus_macro_or_module(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    action_type = out["type"]
    q = _clean_str(raw.get("query"), 240)
    if not q:
        return None
    out["query"] = q
    flag = "select" if action_type == "camera.focus_macro" else "highlight"
    bv = _coerce_bool(raw.get(flag))
    if bv is not None:
        out[flag] = bv
    return out


def _sanitize_view_set_layers(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    layers = raw.get("layers")
    if not isinstance(layers, dict):
        return None
    cleaned = {}
    for k, v in layers.items():
        if k in ALLOWED_LAYERS:
            bv = _coerce_bool(v)
            if bv is not None:
                cleaned[k] = bv
    if not cleaned:
        return None
    out["layers"] = cleaned
    return out


def _sanitize_view_set_color_by(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("colorBy") not in ("kind", "bist"):
        return None
    out["colorBy"] = raw["colorBy"]
    if isinstance(raw.get("bistGroup"), str):
        out["bistGroup"] = raw["bistGroup"].strip()[:160]
    return out


def _sanitize_heatmap_set(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    raw_mode = raw.get("mode")
    if isinstance(raw_mode, str):
        mode_norm = raw_mode.strip().lower().replace("-", "_").replace(" ", "_")
        mode_alias = {
            "combi_ff": "cell_kind_ratio",
            "ff_ratio": "cell_kind_ratio",
            "kind_ratio": "cell_kind_ratio",
            "combi_ff_map": "cell_kind_ratio",
            "combi_ff_ratio": "cell_kind_ratio",
            "ff_combi": "cell_kind_ratio",
        }.get(mode_norm, mode_norm)
    else:
        mode_alias = None
    if mode_alias not in ALLOWED_DENSITY_MODES:
        return None
    out["mode"] = mode_alias
    raw_scope = raw.get("cellScope") if raw.get("cellScope") is not None else raw.get("cell_scope")
    if isinstance(raw_scope, str) and raw_scope.strip():
        sc_norm = raw_scope.strip().lower().replace("-", "_").replace(" ", "")
        sc_alias = {
            "all": "all", "전체": "all",
            "comb": "comb", "combi": "comb", "combinational": "comb", "조합": "comb", "조합논리": "comb", "콤비": "comb",
            "ff": "ff", "f/f": "ff", "flipflop": "ff", "flip_flop": "ff", "flop": "ff", "dff": "ff", "플립플롭": "ff",
            "seq": "seq", "sequential": "seq", "ff_lat": "seq", "ff+lat": "seq", "순차": "seq",
            "lat": "lat", "latch": "lat", "래치": "lat",
            "clk": "clk", "clock": "clk", "cts": "clk", "클럭": "clk",
        }.get(sc_norm, sc_norm)
        if sc_alias in ALLOWED_HEATMAP_CELL_SCOPES:
            out["cellScope"] = sc_alias
    vt = _coerce_num(raw.get("vtMinLvtPct"))
    if vt is not None:
        out["vtMinLvtPct"] = max(0, min(100, round(vt)))
    vsl = _coerce_bool(raw.get("vtSplitLlp"))
    if vsl is not None:
        out["vtSplitLlp"] = vsl
    if raw.get("vtFocusClass") in ALLOWED_VT_FOCUS_CLASSES:
        out["vtFocusClass"] = raw["vtFocusClass"]
    if raw.get("vtFilterMode") in ALLOWED_VT_FILTER_MODES:
        out["vtFilterMode"] = raw["vtFilterMode"]
    vtp = _coerce_num(raw.get("vtTargetPct"))
    if vtp is not None:
        out["vtTargetPct"] = round(max(0.1, min(100.0, vtp)), 1)
    raw_drv_bucket = raw.get("driveFocusBucket")
    if isinstance(raw_drv_bucket, str):
        drv_alias_map = {
            "power": "all",
            "power_load": "all",
            "load": "all",
            "density": "all",
            "thermal": "all",
            "high": "d4_plus",
            "d4": "d4_plus",
            "d8": "d8_plus",
            "d16": "d8_plus",
            "ultra": "d8_plus",
            "avg": "mean",
            "mean_x": "mean",
            "average": "mean",
            "low": "sub1x",
            "sub_1x": "sub1x",
            "mid": "d1_d3",
            "cross": "lvt_x_drive",
            "stress": "lvt_x_drive",
            "lvt_drive": "lvt_x_drive",
            "timing_stress": "lvt_x_drive",
            "diff": "delta",
            "change": "delta",
        }
        norm_bucket = drv_alias_map.get(raw_drv_bucket.strip().lower(), raw_drv_bucket.strip().lower())
        if norm_bucket in ALLOWED_DRIVE_FOCUS_BUCKETS:
            out["driveFocusBucket"] = norm_bucket
    dmp = _coerce_num(raw.get("driveMinPct"))
    if dmp is not None:
        out["driveMinPct"] = max(0, min(100, round(dmp)))
    for bk in ("driveRelativeScale", "driveExcludeClock", "driveShowHotspots"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    rm = _coerce_num(raw.get("routingMinPct"))
    if rm is not None:
        out["routingMinPct"] = max(0, min(150, round(rm)))
    rl = raw.get("routingLayer")
    if isinstance(rl, int) and not isinstance(rl, bool):
        out["routingLayer"] = rl
    elif isinstance(rl, str) and rl.strip():
        out["routingLayer"] = rl.strip()[:48]
    return out


def _sanitize_heatmap_set_delta(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    bv = _coerce_bool(raw.get("enabled"))
    if bv is None:
        return None
    out["enabled"] = bv
    if _clean_str(raw.get("compareStep"), 64):
        out["compareStep"] = _clean_str(raw.get("compareStep"), 64)
    if _clean_str(raw.get("compareFpId"), 120):
        out["compareFpId"] = _clean_str(raw.get("compareFpId"), 120)
    return out


def _sanitize_heatmap_save_target_lvt(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    v = _coerce_num(raw.get("targetLvtPct"))
    if v is None:
        return None
    out["targetLvtPct"] = round(max(0.1, min(100.0, v)), 1)
    return out


def _sanitize_pins_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    ev = _coerce_bool(raw.get("enabled"))
    if ev is not None:
        out["enabled"] = ev
    if raw.get("colorMode") in ("layer", "direction"):
        out["colorMode"] = raw["colorMode"]
    return out if ("enabled" in out or "colorMode" in out) else None


def _sanitize_pmk_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    _pmk_alias = {
        "ls": "ls", "level_shifter": "ls", "levelshifter": "ls", "lvl_shft": "ls", "레벨시프터": "ls",
        "els": "els", "enable_level_shifter": "els", "iso_ls": "els",
        "iso": "iso", "isolation": "iso", "clamp": "iso", "아이솔레이션": "iso",
        "aon": "aon", "always_on": "aon", "alwayson": "aon", "상시전원": "aon",
        "ret": "ret", "retention": "ret", "rdff": "ret", "리텐션": "ret",
        "psw": "psw", "power_switch": "psw", "powerswitch": "psw", "mtcmos": "psw", "파워스위치": "psw",
        "other": "other", "기타": "other",
    }
    ev = _coerce_bool(raw.get("enabled"))
    if ev is not None:
        out["enabled"] = ev
    op = _coerce_num(raw.get("opacity"))
    if op is not None:
        out["opacity"] = round(max(0.15, min(1.0, op)), 2)
    tv = raw.get("types")
    if tv is None and raw.get("kind") is not None:
        tv = raw.get("kind")
    if isinstance(tv, str):
        norm = tv.strip().lower().replace("-", "_").replace(" ", "_")
        if norm in ("all", "전체"):
            out["types"] = "all"
        else:
            mapped = _pmk_alias.get(norm, norm)
            if mapped in ALLOWED_PMK_KINDS:
                out["types"] = [mapped]
    elif isinstance(tv, list):
        cleaned: list[str] = []
        for item in tv[:16]:
            norm = str(item or "").strip().lower().replace("-", "_").replace(" ", "_")
            mapped = _pmk_alias.get(norm, norm)
            if mapped in ALLOWED_PMK_KINDS and mapped not in cleaned:
                cleaned.append(mapped)
        out["types"] = cleaned
    return out if ("enabled" in out or "types" in out or "opacity" in out) else None


def _sanitize_routes_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for bk in ("enabled", "showVias", "showDiffContext", "forceViewport"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    if raw.get("mode") in ("viewport", "search", "diff"):
        out["mode"] = raw["mode"]
    op = _coerce_num(raw.get("opacity"))
    if op is not None:
        out["opacity"] = round(max(0.1, min(1.0, op)), 2)
    lv = raw.get("layers")
    if lv in ("all", "none"):
        out["layers"] = lv
    elif isinstance(lv, list):
        ls = [s for s in (_clean_str(x, 32) for x in lv[:24]) if s]
        out["layers"] = ls
    return out if len(out) > (2 if "pane" in out else 1) else None


def _sanitize_routes_search(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    q = _clean_str(raw.get("query") or raw.get("pattern") or raw.get("net"), 240)
    if not q:
        return None
    out["query"] = q
    if raw.get("kind") in ("prefix", "exact"):
        out["kind"] = raw["kind"]
    ev = _coerce_bool(raw.get("enable"))
    if ev is not None:
        out["enable"] = ev
    return out


def _sanitize_routes_focus_pin(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if _clean_str(raw.get("pinId"), 120):
        out["pinId"] = _clean_str(raw.get("pinId"), 120)
    if _clean_str(raw.get("pinName"), 240):
        out["pinName"] = _clean_str(raw.get("pinName"), 240)
    idx = _coerce_num(raw.get("index"))
    if idx is not None:
        out["index"] = max(0, int(idx))
    return out if any(k in out for k in ("pinId", "pinName", "index")) else None


def _sanitize_flyline_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for bk in ("enabled", "clear"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    bbm = _coerce_bool(raw.get("bundleByModule") if raw.get("bundleByModule") is not None else raw.get("bundle_by_module"))
    if bbm is not None:
        out["bundleByModule"] = bbm
    if raw.get("mode") in ("through_combi", "direct_1hop", "multi_hop"):
        out["mode"] = raw["mode"]
    if raw.get("direction") in ("both", "fanin", "fanout"):
        out["direction"] = raw["direction"]
    mfo = _coerce_num(raw.get("maxFanout") if raw.get("maxFanout") is not None else raw.get("max_fanout"))
    if mfo is not None:
        out["maxFanout"] = max(1, min(8192, int(round(mfo))))
    mdp = _coerce_num(raw.get("maxDepth") if raw.get("maxDepth") is not None else raw.get("max_depth"))
    if mdp is not None:
        out["maxDepth"] = max(1, min(32, int(round(mdp))))
    mdist = _coerce_num(raw.get("minDistanceUm") if raw.get("minDistanceUm") is not None else raw.get("min_distance_um"))
    if mdist is not None:
        out["minDistanceUm"] = max(0.0, float(mdist))
    if "targets" in raw:
        if raw["targets"] is None:
            out["targets"] = None
        elif isinstance(raw["targets"], list):
            ts = [s for s in (_clean_str(x, 512) for x in raw["targets"][:200]) if s]
            if ts:
                out["targets"] = ts
    return out if len(out) > (2 if "pane" in out else 1) else None


def _sanitize_schematic_open_split(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tgt = _clean_str(raw.get("target"), 500)
    if tgt:
        out["target"] = tgt
    if raw.get("direction") in ("both", "fanin", "fanout"):
        out["direction"] = raw["direction"]
    dep = _coerce_num(raw.get("depth"))
    if dep is not None and _is_finite_num(dep):
        out["depth"] = max(0, min(12, int(round(dep))))
    axis = _KO_LAYOUT_MAP.get(str(raw.get("axis") or "").strip().lower(), raw.get("axis"))
    if axis in ("row", "col"):
        out["axis"] = axis
    return out


def _sanitize_schematic_trace(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tgt = _clean_str(raw.get("target"), 500)
    if tgt:
        out["target"] = tgt
    if raw.get("direction") in ("both", "fanin", "fanout"):
        out["direction"] = raw["direction"]
    dep = _coerce_num(raw.get("depth"))
    if dep is not None and _is_finite_num(dep):
        out["depth"] = max(0, min(12, int(round(dep))))
    exp_id = _clean_str(raw.get("expandNodeId") or raw.get("expand_node_id"), 120)
    if exp_id:
        out["expandNodeId"] = exp_id
    exp_dir = raw.get("expandDirection") or raw.get("expand_direction")
    if exp_dir in ("both", "fanin", "fanout"):
        out["expandDirection"] = exp_dir
    pin_f = _clean_str(raw.get("pinFilter") or raw.get("pin_filter"), 120)
    if pin_f:
        out["pinFilter"] = pin_f
    for camel, snake in (
        ("collapseBuffers", "collapse_buffers"),
        ("foldModules", "fold_modules"),
        ("stopAtSeq", "stop_at_seq"),
        ("followSelection", "follow_selection"),
        ("autoZoom", "auto_zoom"),
        ("autoLoadRoutes", "auto_load_routes"),
        ("showPhysicalOverlay", "show_physical_overlay"),
    ):
        bv = _coerce_bool(raw.get(camel) if raw.get(camel) is not None else raw.get(snake))
        if bv is not None:
            out[camel] = bv
    sn = _clean_str(raw.get("selectNode") or raw.get("select_node"), 500)
    if sn:
        out["selectNode"] = sn
    snet = _clean_str(raw.get("selectNet") or raw.get("select_net"), 500)
    if snet:
        out["selectNet"] = snet
    clr = _coerce_bool(raw.get("clear"))
    if clr is not None:
        out["clear"] = clr
    return out


def _sanitize_cells_set_filter(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    k = _clean_str(raw.get("kind") or raw.get("cellType"), 24)
    k_norm = {
        "normal": "std",
        "all": "all", "전체": "all",
        "comb": "comb", "combi": "comb", "combinational": "comb", "조합": "comb", "콤비": "comb",
        "ff": "ff", "f/f": "ff", "flipflop": "ff", "flop": "ff", "플립플롭": "ff",
        "lat": "lat", "latch": "lat", "래치": "lat",
        "seq": "seq", "sequential": "seq", "순차": "seq",
        "clk": "clk", "clock": "clk", "cts": "clk", "클럭": "clk",
        "std": "std",
    }.get((k or "").lower())
    if k_norm not in ALLOWED_CELL_KIND_FILTERS:
        return None
    out["kind"] = k_norm
    return out


def _sanitize_cells_select(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    raw_scope = _clean_str(raw.get("scope"), 20)
    if raw_scope:
        sc_l = raw_scope.lower()
        if sc_l in ("cell", "cells", "std", "셀"):
            out["scope"] = "cell"
        elif sc_l in ("module", "modules", "hier", "hierarchy", "instance", "모듈", "계층"):
            out["scope"] = "module"
    if raw.get("mode") in ("replace", "add", "clear"):
        out["mode"] = raw["mode"]
    if isinstance(raw.get("names"), list):
        ns = [s for s in (_clean_str(n, 240) for n in raw["names"][:200]) if s]
        if ns:
            out["names"] = ns
    if isinstance(raw.get("modules"), list):
        ms = [s for s in (_clean_str(m, 240) for m in raw["modules"][:200]) if s]
        if ms:
            out["modules"] = ms
    elif isinstance(raw.get("modules"), str) and raw["modules"].strip():
        m_one = _clean_str(raw["modules"], 240)
        if m_one:
            out["modules"] = [m_one]
    raw_atm = raw.get("allTopModules")
    if raw_atm is None:
        raw_atm = raw.get("all_top_modules")
    atm = _coerce_bool(raw_atm)
    if atm is not None:
        out["allTopModules"] = atm
    if "scope" not in out and (out.get("modules") or out.get("allTopModules")):
        out["scope"] = "module"
    if _clean_str(raw.get("pattern"), 200):
        out["pattern"] = _clean_str(raw.get("pattern"), 200)
    ct_raw = _clean_str(raw.get("cellType"), 32)
    if ct_raw:
        ct = _CELL_TYPE_ALIASES.get(ct_raw.lower())
        if ct in ("all", "ff", "lat", "seq", "normal"):
            out["cellType"] = ct
    bbox = _clean_bbox(raw.get("bbox"))
    if bbox is not None:
        out["bbox"] = bbox
    lim = _coerce_num(raw.get("limit"))
    if lim is not None:
        out["limit"] = max(1, min(200, int(lim)))
    for bk in ("focus", "selectMode"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    return out


def _sanitize_color_apply(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    _fill_style_map = {
        "outline": "outline", "border": "outline", "stroke": "outline", "edge": "outline",
        "윤곽선": "outline", "윤곽선만": "outline", "윤곽만": "outline", "테두리": "outline", "테두리만": "outline", "외곽선": "outline", "외곽선만": "outline",
        "fill": "fill", "solid": "fill", "full": "fill", "inside": "fill",
        "전체": "fill", "채우기": "fill", "채움": "fill", "내부": "fill", "내부채우기": "fill", "셀전체": "fill",
    }
    _target_map = {
        "auto": "auto",
        "all": "all", "전체": "all", "모두": "all",
        "macro": "macro", "macros": "macro", "hard_macro": "macro", "hardmacro": "macro", "매크로": "macro", "하드매크로": "macro",
        "sram": "sram", "srams": "sram", "memory": "sram", "mem": "sram", "메모리": "sram",
        "ip": "macro", "hard_ip": "macro", "hardip": "macro", "하드ip": "macro",
        "non_sram": "non_sram", "nonsram": "non_sram", "비sram": "non_sram",
        "module": "module", "modules": "module", "hier": "module", "hierarchy": "module", "모듈": "module", "계층": "module",
        "all_modules": "all_modules", "allmodules": "all_modules", "top_modules": "all_modules", "전체모듈": "all_modules", "모듈전체": "all_modules",
        "cell": "cell", "cells": "cell", "std_cell": "std", "stdcell": "std", "normal": "std", "셀": "cell", "표준셀": "std",
        "ff": "ff", "flipflop": "ff", "flip_flop": "ff", "플립플롭": "ff",
        "lat": "lat", "latch": "lat", "래치": "lat",
        "seq": "seq", "sequential": "seq", "순차": "seq",
        "std": "std", "comb": "std", "combinational": "std",
        "selected": "selected", "selection": "selected", "선택": "selected", "선택셀": "selected", "선택모듈": "selected", "선택대상": "selected",
    }
    pats = raw.get("patterns")
    cleaned_pats: list[str] = []
    if isinstance(pats, list):
        cleaned_pats = [s for s in (_clean_str(p, 240) for p in pats[:MAX_PATTERNS_PER_HIGHLIGHT]) if s]
    elif isinstance(pats, str) and pats.strip():
        s = _clean_str(pats, 240)
        if s:
            cleaned_pats = [s]
    if cleaned_pats:
        out["patterns"] = cleaned_pats

    raw_target = _clean_str(raw.get("target") or raw.get("kind") or raw.get("cellType"), 40)
    if raw_target:
        mt = _target_map.get(raw_target.lower().replace("-", "_").replace(" ", ""))
        if mt in ALLOWED_COLOR_TARGETS:
            out["target"] = mt

    raw_side = _clean_str(raw.get("side") or raw.get("region") or raw.get("corner"), 40)
    if raw_side:
        ms = _SPATIAL_SIDE_MAP.get(raw_side.lower().replace("-", "_").replace(" ", ""))
        if ms in ALLOWED_SPATIAL_SIDES:
            out["side"] = ms

    bbox = _clean_bbox(raw.get("bbox"))
    if bbox is not None:
        out["bbox"] = bbox

    for sk in ("master", "bistGroup", "module"):
        sv = _clean_str(raw.get(sk), 200)
        if sv:
            out[sk] = sv

    if _clean_str(raw.get("color"), 32):
        out["color"] = _clean_str(raw.get("color"), 32)

    raw_fs = _clean_str(raw.get("fillStyle") or raw.get("style"), 32)
    if raw_fs:
        mfs = _fill_style_map.get(raw_fs.lower().replace("-", "_").replace(" ", ""))
        if mfs in ALLOWED_COLOR_FILL_STYLES:
            out["fillStyle"] = mfs

    gn = _clean_str(raw.get("groupName"), 80)
    if gn:
        out["groupName"] = gn

    for bk in ("distinctColors", "clearPrevious", "focusFirst"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv

    lim = _coerce_num(raw.get("limit"))
    if lim is not None:
        out["limit"] = max(1, min(200, int(lim)))

    has_selector = any(k in out for k in ("patterns", "side", "bbox", "master", "bistGroup", "module")) or (
        "target" in out and out["target"] != "auto"
    )
    if not has_selector:
        return None
    return out


def _sanitize_color_clear(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    raw_scope = _clean_str(raw.get("scope"), 32)
    if raw_scope:
        sc = raw_scope.lower().replace("-", "_").replace(" ", "")
        if sc in ALLOWED_COLOR_CLEAR_SCOPES:
            out["scope"] = sc
    col = _clean_str(raw.get("color"), 32)
    if col:
        out["color"] = col
    if out.get("scope") == "color" and "color" not in out:
        return None
    return out


def _sanitize_color_manage(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    _fill_style_map = {
        "outline": "outline", "border": "outline", "stroke": "outline",
        "윤곽선": "outline", "윤곽선만": "outline", "테두리": "outline", "테두리만": "outline", "외곽선만": "outline",
        "fill": "fill", "solid": "fill", "full": "fill",
        "전체": "fill", "채우기": "fill", "내부": "fill", "셀전체": "fill",
    }
    op = raw.get("operation")
    if op not in ALLOWED_COLOR_MANAGE_OPS:
        return None
    out["operation"] = op
    if op in ("rename", "recolor", "remove", "ungroup", "set_style"):
        tgt = _clean_str(raw.get("target") or raw.get("groupName") or raw.get("module"), 240)
        if tgt:
            out["target"] = tgt
        elif op != "set_style":
            return None
    if op == "rename":
        nn = _clean_str(raw.get("newName") or raw.get("title"), 80)
        if not nn:
            return None
        out["newName"] = nn
    if op in ("recolor", "select_color"):
        col = _clean_str(raw.get("color"), 32)
        if not col:
            return None
        out["color"] = col
    if op == "set_style":
        raw_fs = _clean_str(raw.get("fillStyle") or raw.get("style"), 32)
        mfs = _fill_style_map.get(raw_fs.lower().replace("-", "_").replace(" ", "")) if raw_fs else None
        if mfs not in ALLOWED_COLOR_FILL_STYLES:
            return None
        out["fillStyle"] = mfs
    fv = _coerce_bool(raw.get("focus"))
    if fv is not None:
        out["focus"] = fv
    return out


def _sanitize_cts_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for bk in (
        "enabled", "includeDerivedClocks", "showSinks", "showMacroSinks",
        "showBounds", "showClockCells", "showTrunkRoutes", "showLeafRoutes", "highlightNdrShield",
        "showLongestPathGenPoints", "showLongestPathSinks", "fitLongestPaths",
    ):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    if raw.get("clock") is None and "clock" in raw:
        out["clock"] = None
    elif _clean_str(raw.get("clock"), 160):
        out["clock"] = _clean_str(raw.get("clock"), 160)
    if raw.get("colorBy") in ALLOWED_CTS_COLORS:
        out["colorBy"] = raw["colorBy"]
    if raw.get("routeColorBy") in ALLOWED_CTS_ROUTE_COLORS:
        out["routeColorBy"] = raw["routeColorBy"]
    sb = _coerce_num(raw.get("subtreeBuckets"))
    if sb is not None and int(sb) in (8, 12, 20):
        out["subtreeBuckets"] = int(sb)
    if raw.get("selectedNodeId") is None and "selectedNodeId" in raw:
        out["selectedNodeId"] = None
    else:
        sn = _coerce_num(raw.get("selectedNodeId"))
        if sn is not None:
            out["selectedNodeId"] = max(0, int(sn))
    if isinstance(raw.get("longestPathClocks"), list):
        lpc = [s for s in (_clean_str(c, 160) for c in raw["longestPathClocks"][:16]) if s]
        out["longestPathClocks"] = lpc
    if raw.get("selectedDepth") is None and "selectedDepth" in raw:
        out["selectedDepth"] = None
    else:
        sd = _coerce_num(raw.get("selectedDepth"))
        if sd is not None:
            out["selectedDepth"] = max(0, min(64, int(sd)))
    for rk in ("latencyRangePs", "skewRangePs"):
        if rk in raw:
            rv = raw[rk]
            if rv is None:
                out[rk] = None
            elif isinstance(rv, list) and len(rv) == 2:
                n0, n1 = _coerce_num(rv[0]), _coerce_num(rv[1])
                if n0 is not None and n1 is not None:
                    out[rk] = [min(n0, n1), max(n0, n1)]
    if raw.get("boundName") is None and "boundName" in raw:
        out["boundName"] = None
    elif _clean_str(raw.get("boundName"), 160):
        out["boundName"] = _clean_str(raw.get("boundName"), 160)
    return out


def _sanitize_cts_focus_sink(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    mode = raw.get("mode")
    if mode not in ("worst_latency", "worst_skew", "oob", "index", "name"):
        return None
    out["mode"] = mode
    si = _coerce_num(raw.get("sinkIdx"))
    if si is not None:
        out["sinkIdx"] = max(0, int(si))
    elif mode == "index":
        return None
    pat = _clean_str(raw.get("pattern"), 200)
    if pat:
        out["pattern"] = pat
    elif mode == "name":
        return None
    if _clean_str(raw.get("clock"), 160):
        out["clock"] = _clean_str(raw.get("clock"), 160)
    mz = _coerce_num(raw.get("minZoom"))
    if mz is not None:
        out["minZoom"] = max(0.5, min(1_000_000.0, mz))
    return out


def _sanitize_cts_open_tab(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("tab") not in ALLOWED_CTS_TABS:
        return None
    out["tab"] = raw["tab"]
    return out


def _sanitize_cts_open_tree_split(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    axis = _KO_LAYOUT_MAP.get(str(raw.get("axis") or "").strip().lower(), raw.get("axis"))
    if axis in ("row", "col"):
        out["axis"] = axis
    if raw.get("graphMode") in ("hierarchy", "latency", "levels", "hist"):
        out["graphMode"] = raw["graphMode"]
    return out


def _sanitize_scan_set_state(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for bk in (
        "enabled",
        "showOcc",
        "showOccClusters",
        "showOccCtsLinks",
        "showChains",
        "showLongHops",
        "showCrossMacroOnly",
        "showDftElements",
    ):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    ek = raw.get("elementKind")
    if isinstance(ek, str) and ek.strip().lower() in ALLOWED_SCAN_ELEMENT_KINDS:
        out["elementKind"] = ek.strip().lower()
    if "partition" in raw:
        if raw.get("partition") is None:
            out["partition"] = None
        else:
            pv = _clean_str(raw.get("partition"), 160)
            if pv:
                out["partition"] = pv
    if "selectedChainIds" in raw:
        if raw.get("selectedChainIds") is None:
            out["selectedChainIds"] = None
        elif isinstance(raw.get("selectedChainIds"), list):
            cids: list[int] = []
            for item in raw["selectedChainIds"][:128]:
                iv = _coerce_num(item)
                if iv is not None and iv >= 0:
                    ci = int(iv)
                    if ci not in cids:
                        cids.append(ci)
            out["selectedChainIds"] = cids
    th = _coerce_num(raw.get("occClusterThresholdUm") if raw.get("occClusterThresholdUm") is not None else raw.get("thresholdUm"))
    if th is not None and _is_finite_num(th) and th > 0:
        out["occClusterThresholdUm"] = round(max(1.0, min(50_000.0, float(th))), 2)
    if raw.get("tab") in ALLOWED_SCAN_TABS:
        out["tab"] = raw["tab"]
    return out


def _sanitize_scan_focus_occ_cluster(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    cid = _coerce_num(raw.get("clusterId") if raw.get("clusterId") is not None else raw.get("cluster_id"))
    if cid is not None and _is_finite_num(cid):
        out["clusterId"] = max(-1, int(cid))
    occ_name = _clean_str(raw.get("occName") or raw.get("occ_name") or raw.get("name"), 200)
    if occ_name:
        out["occName"] = occ_name
    th = _coerce_num(raw.get("thresholdUm") if raw.get("thresholdUm") is not None else raw.get("occClusterThresholdUm"))
    if th is not None and _is_finite_num(th) and th > 0:
        out["thresholdUm"] = round(max(1.0, min(50_000.0, float(th))), 2)
    mz = _coerce_num(raw.get("minZoom"))
    if mz is not None and _is_finite_num(mz):
        out["minZoom"] = max(0.5, min(1_000_000.0, mz))
    return out


def _sanitize_scan_focus_chain(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    cid = _coerce_num(raw.get("chainId") if raw.get("chainId") is not None else raw.get("chain_id"))
    if cid is not None and _is_finite_num(cid) and cid >= 0:
        out["chainId"] = int(cid)
    cname = _clean_str(raw.get("chainName") or raw.get("chain_name") or raw.get("name"), 200)
    if cname:
        out["chainName"] = cname
    hidx = _coerce_num(raw.get("hopIndex") if raw.get("hopIndex") is not None else raw.get("hop_index"))
    if hidx is not None and _is_finite_num(hidx) and hidx >= 0:
        out["hopIndex"] = int(hidx)
    mode = raw.get("mode")
    if mode in ("chain", "worst_hop", "worst_cross_macro", "worst_detour"):
        out["mode"] = mode
    mz = _coerce_num(raw.get("minZoom"))
    if mz is not None and _is_finite_num(mz):
        out["minZoom"] = max(0.5, min(1_000_000.0, mz))
    if "chainId" not in out and "chainName" not in out and "mode" not in out:
        out["mode"] = "worst_cross_macro"
    return out


def _sanitize_scan_open_tab(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tab = raw.get("tab")
    if tab not in ALLOWED_SCAN_TABS:
        tab = "occ"
    out["tab"] = tab
    return out


def _sanitize_tabs_reorder(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    ti = _coerce_num(raw.get("toIndex"))
    if ti is None:
        return None
    out["toIndex"] = max(0, int(ti))
    if _clean_str(raw.get("tabId"), 120):
        out["tabId"] = _clean_str(raw.get("tabId"), 120)
    fi = _coerce_num(raw.get("fromIndex"))
    if fi is not None:
        out["fromIndex"] = max(0, int(fi))
    return out


def _sanitize_split_split(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    axis = _KO_LAYOUT_MAP.get(str(raw.get("axis") or "").strip().lower(), raw.get("axis"))
    if axis not in ("row", "col"):
        return None
    out["axis"] = axis
    sp = _clean_pane(raw.get("sourcePane"))
    if sp is not None:
        out["sourcePane"] = sp
    if _clean_str(raw.get("targetStep"), 48):
        out["targetStep"] = _clean_str(raw.get("targetStep"), 48)
    return out


def _sanitize_split_compare(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    raw_panes = raw.get("panes")
    if not isinstance(raw_panes, list) or not (2 <= len(raw_panes) <= 4):
        return None
    cleaned_panes: list[dict[str, Any]] = []
    for item in raw_panes[:4]:
        if not isinstance(item, dict):
            return None
        item = _normalize_keys_dict(item)
        p_out: dict[str, Any] = {}
        for sk, max_l in (("project", 120), ("block", 120), ("version", 120), ("step", 80), ("fpId", 120)):
            sv = _clean_str(item.get(sk), max_l)
            if sv:
                p_out[sk] = sv
        if item.get("densityMap") in ALLOWED_DENSITY_MODES:
            p_out["densityMap"] = item["densityMap"]
        vt = _coerce_num(item.get("vtMinLvtPct"))
        if vt is not None:
            p_out["vtMinLvtPct"] = max(0, min(100, round(vt)))
        rm = _coerce_num(item.get("routingMinPct"))
        if rm is not None:
            p_out["routingMinPct"] = max(0, min(150, round(rm)))
        rl = item.get("routingLayer")
        if isinstance(rl, int) and not isinstance(rl, bool):
            p_out["routingLayer"] = rl
        elif isinstance(rl, str) and rl.strip():
            p_out["routingLayer"] = rl.strip()[:48]
        ce = _coerce_bool(item.get("ctsEnabled"))
        if ce is not None:
            p_out["ctsEnabled"] = ce
        if item.get("ctsColorBy") in ALLOWED_CTS_COLORS:
            p_out["ctsColorBy"] = item["ctsColorBy"]
        if item.get("colorBy") in ("kind", "bist"):
            p_out["colorBy"] = item["colorBy"]
        cleaned_panes.append(p_out)
    if len(cleaned_panes) < 2:
        return None
    out["panes"] = cleaned_panes
    if raw.get("layout") in ALLOWED_COMPARE_LAYOUTS:
        out["layout"] = raw["layout"]
    cs = _coerce_bool(raw.get("cameraSync"))
    if cs is not None:
        out["cameraSync"] = cs
    return out


def _sanitize_split_focus(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    p = _clean_pane(raw.get("pane"))
    if p is None or p in ("all", "focused"):
        return None
    out["pane"] = p
    return out


def _sanitize_split_set_pane_view(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    vm = raw.get("viewMode")
    if isinstance(vm, str) and vm.strip().lower() in ("top_bus", "topbus", "top-bus"):
        vm = "top_bus"
    elif isinstance(vm, str) and vm.strip().lower() in ("schematic", "schematic_trace", "sch", "circuit"):
        vm = "schematic"
    if vm not in ("layout", "cts_tree", "schematic", "top_bus"):
        return None
    out["viewMode"] = vm
    return out


def _sanitize_split_set_ratio(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    r = _coerce_num(raw.get("ratio"))
    if r is None:
        return None
    out["ratio"] = round(max(0.2, min(0.8, r)), 3)
    if _clean_str(raw.get("branchId"), 120):
        out["branchId"] = _clean_str(raw.get("branchId"), 120)
    return out


def _sanitize_scope_select_workspace(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for sk in ("project", "block", "version"):
        sv = _clean_str(raw.get(sk), 120)
        if sv:
            out[sk] = sv
    return out if any(k in out for k in ("project", "block", "version")) else None


def _sanitize_scope_set_favorite(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    favorite = _coerce_bool(raw.get("favorite"))
    project = _clean_str(raw.get("project"), 160)
    block = _clean_str(raw.get("block"), 160)
    target = raw.get("target") or ("project" if project and not block else "block")
    if favorite is None or target not in {"project", "block"}:
        return None
    out["target"] = target
    out["favorite"] = favorite
    if project:
        out["project"] = project
    if block:
        out["block"] = block
    return out


def _sanitize_scope_set_top_block(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    clr = _coerce_bool(raw.get("clear"))
    raw_blk = raw.get("block")
    if clr is True or (raw_blk is None and "block" in raw):
        out["block"] = None
        out["clear"] = True
        return out
    blk = _clean_str(raw_blk or raw.get("blockId") or raw.get("topBlockId") or raw.get("topBlock"), 160)
    if not blk:
        return None
    out["block"] = blk
    return out


def _sanitize_ui_set_inspector_tab(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("tab") not in ALLOWED_INSPECTOR_TABS:
        return None
    out["tab"] = raw["tab"]
    return out


def _sanitize_ui_set_layout(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    sp = _coerce_bool(raw.get("stepProgression"))
    if sp is not None:
        out["stepProgression"] = sp
    if raw.get("inspectorWidth") in ("auto", "narrow", "wide"):
        out["inspectorWidth"] = raw["inspectorWidth"]
    if raw.get("reuseDialog") in ("close", "project", "presets", "viewer-presets", "json"):
        out["reuseDialog"] = raw["reuseDialog"]
    if raw.get("topReviewMode") in ("planner", "viewer"):
        out["topReviewMode"] = raw["topReviewMode"]
    if isinstance(raw.get("metricsUploadId"), str):
        out["metricsUploadId"] = raw["metricsUploadId"].strip()[:120]
    return out if len(out) > (2 if "pane" in out else 1) else None


def _sanitize_preset_save(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    nm = _clean_str(raw.get("name") or raw.get("title"), 120)
    if not nm:
        return None
    out["name"] = nm
    if raw.get("scope") in ("personal", "shared"):
        out["scope"] = raw["scope"]
    return out


def _sanitize_preset_delete(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tgt = _clean_str(raw.get("target") or raw.get("name") or raw.get("id"), 120)
    if not tgt:
        return None
    out["target"] = tgt
    return out


def _sanitize_ruler_set_options(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("subMode") in ("measure", "chop"):
        out["subMode"] = raw["subMode"]
    for bk in ("autoChop", "channelsOnly", "snapOn", "manhattan", "explode", "undo"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    ri = _coerce_num(raw.get("removeIndex"))
    if ri is not None:
        out["removeIndex"] = max(0, int(ri))
    return out if len(out) > (2 if "pane" in out else 1) else None


def _sanitize_util_probe_region(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    bbox = _clean_bbox(raw.get("bbox"))
    pts_raw = raw.get("points")
    pts: list[list[float]] | None = None
    if isinstance(pts_raw, list) and 3 <= len(pts_raw) <= 64:
        parsed_pts: list[list[float]] = []
        ok_pts = True
        for pt in pts_raw:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                px = _coerce_num(pt[0])
                py = _coerce_num(pt[1])
                if px is not None and py is not None:
                    parsed_pts.append([round(float(px), 2), round(float(py), 2)])
                    continue
            ok_pts = False
            break
        if ok_pts and len(parsed_pts) >= 3:
            pts = parsed_pts
    if bbox is None and pts is None:
        return None
    if bbox is not None:
        out["bbox"] = bbox
    if pts is not None:
        out["points"] = pts
    lbl = _clean_str(raw.get("label"), 80)
    if lbl:
        out["label"] = lbl
    foc = _coerce_bool(raw.get("focus"))
    if foc is not None:
        out["focus"] = foc
    clr = _coerce_bool(raw.get("clearPrevious"))
    if clr is not None:
        out["clearPrevious"] = clr
    return out


def _sanitize_util_edit_probe(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    op = raw.get("op")
    if op not in ("insert_vertex", "remove_vertex", "carve_corner", "reset_rect", "move_edge", "move_vertex"):
        return None
    out["op"] = op
    pid = _clean_str(raw.get("probeId"), 120)
    if pid:
        out["probeId"] = pid
    idx = _coerce_num(raw.get("index"))
    if idx is not None and 0 <= idx <= 500:
        out["index"] = int(round(idx))
    ei = _coerce_num(raw.get("edgeIndex"))
    if ei is not None and 0 <= ei <= 256:
        out["edgeIndex"] = int(round(ei))
    vi = _coerce_num(raw.get("vertexIndex"))
    if vi is not None and 0 <= vi <= 256:
        out["vertexIndex"] = int(round(vi))
    xv = _coerce_num(raw.get("x"))
    if xv is not None:
        out["x"] = round(float(xv), 2)
    yv = _coerce_num(raw.get("y"))
    if yv is not None:
        out["y"] = round(float(yv), 2)
    cv = _coerce_num(raw.get("coord"))
    if cv is not None:
        out["coord"] = round(float(cv), 2)
    corner_map = {
        "nw": "nw",
        "ne": "ne",
        "se": "se",
        "sw": "sw",
        "top_left": "nw",
        "top_right": "ne",
        "bottom_right": "se",
        "bottom_left": "sw",
    }
    corner = corner_map.get(str(raw.get("corner") or "").strip().lower())
    if corner:
        out["corner"] = corner
    frac = _coerce_num(raw.get("fraction"))
    if frac is not None:
        out["fraction"] = round(max(0.1, min(0.45, float(frac))), 3)
    if op == "insert_vertex" and "edgeIndex" not in out:
        return None
    if op == "remove_vertex" and "vertexIndex" not in out:
        return None
    if op == "carve_corner" and "corner" not in out:
        return None
    if op == "move_edge" and ("edgeIndex" not in out or "coord" not in out):
        return None
    if op == "move_vertex" and ("vertexIndex" not in out or "x" not in out or "y" not in out):
        return None
    return out


def _sanitize_util_clear_probes(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    pid = _clean_str(raw.get("probeId"), 120)
    if pid:
        out["probeId"] = pid
    idx = _coerce_num(raw.get("index"))
    if idx is not None and 0 <= idx <= 500:
        out["index"] = int(round(idx))
    return out


def _sanitize_util_inspect_instance(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    path_val = _clean_str(raw.get("path"), 240)
    if path_val:
        out["path"] = path_val
    en = _coerce_bool(raw.get("enabled"))
    if en is not None:
        out["enabled"] = en
    tm = raw.get("territoryMode")
    if tm in ("tight", "bbox"):
        out["territoryMode"] = tm
    mr = _coerce_num(raw.get("mergeRadiusUm"))
    if mr is not None:
        out["mergeRadiusUm"] = round(max(2.0, min(60.0, float(mr))), 2)
    os_pct = _coerce_num(raw.get("outlierMaxSharePct"))
    if os_pct is not None:
        out["outlierMaxSharePct"] = round(max(0.0, min(25.0, float(os_pct))), 2)
    oc = _coerce_num(raw.get("outlierMaxCells"))
    if oc is not None:
        out["outlierMaxCells"] = max(0, min(5000, int(round(oc))))
    inc = _coerce_bool(raw.get("includeOutliers"))
    if inc is not None:
        out["includeOutliers"] = inc
    st = _coerce_bool(raw.get("showTerritory"))
    if st is not None:
        out["showTerritory"] = st
    so = _coerce_bool(raw.get("showOutliers"))
    if so is not None:
        out["showOutliers"] = so
    fc = _coerce_num(raw.get("focusCluster"))
    if fc is not None and 1 <= fc <= 100:
        out["focusCluster"] = int(round(fc))
    return out


def _sanitize_pt_control(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    act = raw.get("action")
    if act not in ALLOWED_PT_ACTIONS:
        return None
    out["action"] = act
    if _clean_str(raw.get("pathId"), 120):
        out["pathId"] = _clean_str(raw.get("pathId"), 120)
    sw = _coerce_bool(raw.get("showWaypoints"))
    if sw is not None:
        out["showWaypoints"] = sw
    if act == "import_text":
        rt = _clean_str(raw.get("reportText"), 32000)
        if not rt:
            return None
        out["reportText"] = rt
        if raw.get("importMode") in ("replace", "append"):
            out["importMode"] = raw["importMode"]
        tu = raw.get("timeUnit")
        if isinstance(tu, str) and tu.strip().lower() in ("ps", "ns"):
            out["timeUnit"] = tu.strip().lower()
    si = _coerce_num(raw.get("stageIndex"))
    if si is not None:
        out["stageIndex"] = max(0, int(si))
    sc = _clean_str(raw.get("scenario"), 200)
    if sc:
        out["scenario"] = sc
    md = _clean_str(raw.get("mode"), 100)
    if md:
        out["mode"] = md
    ct = raw.get("checkType")
    if isinstance(ct, str) and ct in ALLOWED_STA_CHECK_FILTERS:
        out["checkType"] = ct
    cs = raw.get("cause")
    if isinstance(cs, str) and cs in ALLOWED_STA_CAUSES:
        out["cause"] = cs
    tn = _coerce_num(raw.get("topN"))
    if tn is not None:
        out["topN"] = max(5, min(200, int(tn)))
    hm = raw.get("heatmap")
    if isinstance(hm, str) and hm in ALLOWED_STA_HEATMAP_METRICS:
        out["heatmap"] = hm
    sb = _coerce_bool(raw.get("showBundles"))
    if sb is not None:
        out["showBundles"] = sb
    sck = _coerce_bool(raw.get("showClockPaths"))
    if sck is not None:
        out["showClockPaths"] = sck
    return out


def _sanitize_ppa_highlight_findings(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    raw_verdicts = raw.get("verdicts")
    if isinstance(raw_verdicts, list):
        allowed_v = {"unexpected", "needs_review", "expected", "minor"}
        cleaned = [str(v).strip() for v in raw_verdicts if str(v).strip() in allowed_v]
        if cleaned:
            out["verdicts"] = list(dict.fromkeys(cleaned))
    return out


def _sanitize_tool_set(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("tool") not in ALLOWED_TOOLS:
        return None
    out["tool"] = raw["tool"]
    return out


def _sanitize_capture_snapshot(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    cap = _clean_str(raw.get("caption"), 160)
    if cap:
        out["caption"] = cap
    if raw.get("bbox") is not None:
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is None:
            return None
        out["bbox"] = bbox
    ctc = _coerce_bool(raw.get("copyToClipboard"))
    if ctc is not None:
        out["copyToClipboard"] = ctc
    incl = _coerce_bool(raw.get("includeLegend"))
    if incl is not None:
        out["includeLegend"] = incl
    return out


def _sanitize_copy_share_link(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    title = _clean_str(raw.get("title"), 160)
    if title:
        out["title"] = title
    return out


VIEW_ACTION_HANDLERS: dict[str, ActionHandler] = {
    "camera.fit": _sanitize_generic_fields,
    "camera.pan_zoom": _sanitize_camera_pan_zoom,
    "camera.focus_point": _sanitize_camera_focus_point,
    "camera.focus_bbox": _sanitize_camera_focus_bbox,
    "camera.focus_cell": _sanitize_camera_focus_cell,
    "camera.focus_macro": _sanitize_camera_focus_macro_or_module,
    "camera.focus_module": _sanitize_camera_focus_macro_or_module,
    "viewport.set_fullscreen": _sanitize_enabled_only,
    "view.set_layers": _sanitize_view_set_layers,
    "view.set_color_by": _sanitize_view_set_color_by,
    "view.set_cell_style": _sanitize_generic_fields,
    "view.set_ahb_highlight": _sanitize_enabled_only,
    "heatmap.set": _sanitize_heatmap_set,
    "heatmap.set_delta": _sanitize_heatmap_set_delta,
    "heatmap.save_target_lvt": _sanitize_heatmap_save_target_lvt,
    "pins.set_state": _sanitize_pins_set_state,
    "pmk.set_state": _sanitize_pmk_set_state,
    "routes.set_state": _sanitize_routes_set_state,
    "routes.search": _sanitize_routes_search,
    "routes.focus_pin": _sanitize_routes_focus_pin,
    "flyline.set_state": _sanitize_flyline_set_state,
    "schematic.open_split": _sanitize_schematic_open_split,
    "schematic.trace": _sanitize_schematic_trace,
    "cells.set_filter": _sanitize_cells_set_filter,
    "cells.select": _sanitize_cells_select,
    "cells.clear_highlight": _sanitize_noop_out,
    "color.apply": _sanitize_color_apply,
    "color.clear": _sanitize_color_clear,
    "color.manage": _sanitize_color_manage,
    "cts.set_state": _sanitize_cts_set_state,
    "cts.focus_sink": _sanitize_cts_focus_sink,
    "cts.open_tab": _sanitize_cts_open_tab,
    "cts.open_tree_split": _sanitize_cts_open_tree_split,
    "scan.set_state": _sanitize_scan_set_state,
    "scan.focus_occ_cluster": _sanitize_scan_focus_occ_cluster,
    "scan.focus_chain": _sanitize_scan_focus_chain,
    "scan.open_tab": _sanitize_scan_open_tab,
    "tabs.create": _sanitize_generic_fields,
    "tabs.select": _sanitize_generic_fields,
    "tabs.rename": _sanitize_generic_fields,
    "tabs.close": _sanitize_generic_fields,
    "tabs.reorder": _sanitize_tabs_reorder,
    "split.split": _sanitize_split_split,
    "split.compare": _sanitize_split_compare,
    "split.focus": _sanitize_split_focus,
    "split.close": _sanitize_generic_fields,
    "split.unsplit_all": _sanitize_generic_fields,
    "split.swap": _sanitize_generic_fields,
    "split.set_camera_sync": _sanitize_enabled_only,
    "split.set_pane_view": _sanitize_split_set_pane_view,
    "split.set_ratio": _sanitize_split_set_ratio,
    "scope.switch_step": _sanitize_generic_fields,
    "scope.set_compare": _sanitize_generic_fields,
    "scope.select_workspace": _sanitize_scope_select_workspace,
    "scope.open_home": _sanitize_noop_out,
    "scope.set_favorite": _sanitize_scope_set_favorite,
    "scope.set_top_block": _sanitize_scope_set_top_block,
    "ui.set_inspector_tab": _sanitize_ui_set_inspector_tab,
    "ui.set_floating_panel": _sanitize_generic_fields,
    "ui.set_layout": _sanitize_ui_set_layout,
    "preset.apply": _sanitize_generic_fields,
    "preset.save": _sanitize_preset_save,
    "preset.delete": _sanitize_preset_delete,
    "ruler.measure": _sanitize_generic_fields,
    "ruler.clear": _sanitize_generic_fields,
    "ruler.set_options": _sanitize_ruler_set_options,
    "util.probe_region": _sanitize_util_probe_region,
    "util.edit_probe": _sanitize_util_edit_probe,
    "util.clear_probes": _sanitize_util_clear_probes,
    "util.inspect_instance": _sanitize_util_inspect_instance,
    "pt.control": _sanitize_pt_control,
    "ppa.highlight_findings": _sanitize_ppa_highlight_findings,
    "ppa.open_compare_split": _sanitize_noop_out,
    "tool.set": _sanitize_tool_set,
    "capture.snapshot": _sanitize_capture_snapshot,
    "view.copy_share_link": _sanitize_copy_share_link,
}
