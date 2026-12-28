"""Strict schema sanitizer for Floorplan Review actions (`_sanitize_action`)."""
from __future__ import annotations

from typing import Any

from .catalog import (
    ALLOWED_ACTION_TYPES,
    ALLOWED_ALIGN_EDGES,
    ALLOWED_AUTO_PLACE_EDGES,
    ALLOWED_AUTO_PLACE_FLYLINE_BASES,
    ALLOWED_AUTO_PLACE_FLYLINE_DIRECTIONS,
    ALLOWED_AUTO_PLACE_OPTIMIZE_FOR,
    ALLOWED_AUTO_PLACE_SCOPES,
    ALLOWED_AUTO_PLACE_STRATEGIES,
    ALLOWED_BLOCKAGE_KINDS,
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
    ALLOWED_INSPECTOR_TABS,
    ALLOWED_LAYERS,
    ALLOWED_MACRO_HIGHLIGHT_KINDS,
    ALLOWED_ORIENTS,
    ALLOWED_MERMAID_OPERATIONS,
    ALLOWED_OVERALL_VERDICTS,
    ALLOWED_PACK_CORNERS,
    ALLOWED_PACK_FLOWS,
    ALLOWED_PACK_SORTS,
    ALLOWED_PMK_KINDS,
    ALLOWED_PT_ACTIONS,
    ALLOWED_SCAN_ELEMENT_KINDS,
    ALLOWED_SCAN_TABS,
    ALLOWED_SPATIAL_SIDES,
    ALLOWED_TOOLS,
    ALLOWED_UNPLACE_SIDES,
    ALLOWED_VERDICTS,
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
    _KO_ALIGN_MAP,
    _KO_CORNER_MAP,
    _KO_LAYOUT_MAP,
    _normalize_keys_dict,
    _normalize_weak_action_dict,
)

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

_MACRO_KIND_MAP: dict[str, str] = {
    "all": "all", "전체": "all", "모두": "all",
    "sram": "sram", "srams": "sram", "memory": "sram", "mem": "sram", "메모리": "sram",
    "ip": "macro", "hard_ip": "macro", "hardip": "macro", "하드ip": "macro",
    "macro": "macro", "macros": "macro", "hard_macro": "macro", "hardmacro": "macro", "매크로": "macro", "하드매크로": "macro",
    "non_sram": "non_sram", "nonsram": "non_sram", "non-sram": "non_sram",
}


def _sanitize_action(raw: Any) -> dict[str, Any] | None:
    """Validate and normalize a single Review action against the strict Floorplan allowlist."""
    norm = _normalize_weak_action_dict(raw, "review")
    if norm is None:
        return None
    action_type = _clean_str(norm.get("type"), 64)
    if not action_type or action_type not in ALLOWED_ACTION_TYPES:
        return None

    raw = norm
    out: dict[str, Any] = {"type": action_type}
    pane = _clean_pane(raw.get("pane"))
    if pane is not None:
        out["pane"] = pane

    if action_type == "camera.pan_zoom":
        for k in ("zoom", "panX", "panY"):
            v = _coerce_num(raw.get(k))
            if v is not None:
                out[k] = max(0.5, min(1_000_000.0, v)) if k == "zoom" else v
        return out if any(k in out for k in ("zoom", "panX", "panY")) else None

    if action_type == "camera.focus_point":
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

    if action_type == "camera.focus_bbox":
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is None:
            return None
        out["bbox"] = bbox
        pr = _coerce_num(raw.get("paddingRatio"))
        if pr is not None:
            out["paddingRatio"] = max(0.0, min(1.0, pr))
        return out

    if action_type == "camera.focus_cell":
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

    if action_type in {"camera.focus_macro", "camera.focus_module"}:
        q = _clean_str(raw.get("query"), 240)
        if not q:
            return None
        out["query"] = q
        flag = "select" if action_type == "camera.focus_macro" else "highlight"
        bv = _coerce_bool(raw.get(flag))
        if bv is not None:
            out[flag] = bv
        return out

    if action_type in {"viewport.set_fullscreen", "view.set_ahb_highlight", "split.set_camera_sync", "bound.toggle_violations"}:
        bv = _coerce_bool(raw.get("enabled"))
        if bv is None:
            return None
        out["enabled"] = bv
        return out

    if action_type == "view.set_layers":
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

    if action_type == "view.set_color_by":
        if raw.get("colorBy") not in ("kind", "bist"):
            return None
        out["colorBy"] = raw["colorBy"]
        if isinstance(raw.get("bistGroup"), str):
            out["bistGroup"] = raw["bistGroup"].strip()[:160]
        return out

    if action_type == "heatmap.set":
        if raw.get("mode") not in ALLOWED_DENSITY_MODES:
            return None
        out["mode"] = raw["mode"]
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

    if action_type == "heatmap.save_target_lvt":
        v = _coerce_num(raw.get("targetLvtPct"))
        if v is None:
            return None
        out["targetLvtPct"] = round(max(0.1, min(100.0, v)), 1)
        return out

    if action_type == "pins.set_state":
        ev = _coerce_bool(raw.get("enabled"))
        if ev is not None:
            out["enabled"] = ev
        if raw.get("colorMode") in ("layer", "direction"):
            out["colorMode"] = raw["colorMode"]
        return out if ("enabled" in out or "colorMode" in out) else None

    if action_type == "pmk.set_state":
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

    if action_type == "routes.set_state":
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

    if action_type == "routes.search":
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

    if action_type == "routes.focus_pin":
        if _clean_str(raw.get("pinId"), 120):
            out["pinId"] = _clean_str(raw.get("pinId"), 120)
        if _clean_str(raw.get("pinName"), 240):
            out["pinName"] = _clean_str(raw.get("pinName"), 240)
        idx = _coerce_num(raw.get("index"))
        if idx is not None:
            out["index"] = max(0, int(idx))
        return out if any(k in out for k in ("pinId", "pinName", "index")) else None

    if action_type == "flyline.set_state":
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

    if action_type == "schematic.open_split":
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

    if action_type == "schematic.trace":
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

    if action_type == "cells.set_filter":
        k = _clean_str(raw.get("kind") or raw.get("cellType"), 24)
        k_norm = {"normal": "std", "all": "all", "ff": "ff", "lat": "lat", "seq": "seq", "std": "std"}.get((k or "").lower())
        if k_norm not in ALLOWED_CELL_KIND_FILTERS:
            return None
        out["kind"] = k_norm
        return out

    if action_type == "cells.select":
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

    if action_type == "cells.clear_highlight":
        return out

    if action_type == "color.apply":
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

    if action_type == "color.clear":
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

    if action_type == "color.manage":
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

    if action_type == "heatmap.set_delta":
        bv = _coerce_bool(raw.get("enabled"))
        if bv is None:
            return None
        out["enabled"] = bv
        if _clean_str(raw.get("compareStep"), 64):
            out["compareStep"] = _clean_str(raw.get("compareStep"), 64)
        if _clean_str(raw.get("compareFpId"), 120):
            out["compareFpId"] = _clean_str(raw.get("compareFpId"), 120)
        return out

    if action_type == "cts.set_state":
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

    if action_type == "cts.focus_sink":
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

    if action_type == "cts.open_tab":
        if raw.get("tab") not in ALLOWED_CTS_TABS:
            return None
        out["tab"] = raw["tab"]
        return out

    if action_type == "cts.open_tree_split":
        axis = _KO_LAYOUT_MAP.get(str(raw.get("axis") or "").strip().lower(), raw.get("axis"))
        if axis in ("row", "col"):
            out["axis"] = axis
        if raw.get("graphMode") in ("hierarchy", "latency", "levels", "hist"):
            out["graphMode"] = raw["graphMode"]
        return out

    if action_type == "scan.set_state":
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

    if action_type == "scan.focus_occ_cluster":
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

    if action_type == "scan.focus_chain":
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

    if action_type == "scan.open_tab":
        tab = raw.get("tab")
        if tab not in ALLOWED_SCAN_TABS:
            tab = "occ"
        out["tab"] = tab
        return out

    if action_type == "tabs.reorder":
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

    if action_type == "split.set_pane_view":
        vm = raw.get("viewMode")
        if isinstance(vm, str) and vm.strip().lower() in ("top_bus", "topbus", "top-bus"):
            vm = "top_bus"
        elif isinstance(vm, str) and vm.strip().lower() in ("schematic", "schematic_trace", "sch", "circuit"):
            vm = "schematic"
        if vm not in ("layout", "cts_tree", "schematic", "top_bus"):
            return None
        out["viewMode"] = vm
        return out

    if action_type == "split.set_ratio":
        r = _coerce_num(raw.get("ratio"))
        if r is None:
            return None
        out["ratio"] = round(max(0.2, min(0.8, r)), 3)
        if _clean_str(raw.get("branchId"), 120):
            out["branchId"] = _clean_str(raw.get("branchId"), 120)
        return out

    if action_type == "scope.select_workspace":
        for sk in ("project", "block", "version"):
            sv = _clean_str(raw.get(sk), 120)
            if sv:
                out[sk] = sv
        return out if any(k in out for k in ("project", "block", "version")) else None

    if action_type == "scope.set_top_block":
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

    if action_type == "ui.set_layout":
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

    if action_type == "preset.save":
        nm = _clean_str(raw.get("name") or raw.get("title"), 120)
        if not nm:
            return None
        out["name"] = nm
        if raw.get("scope") in ("personal", "shared"):
            out["scope"] = raw["scope"]
        return out

    if action_type == "preset.delete":
        tgt = _clean_str(raw.get("target") or raw.get("name") or raw.get("id"), 120)
        if not tgt:
            return None
        out["target"] = tgt
        return out

    if action_type == "ruler.set_options":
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

    if action_type == "pt.control":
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
        si = _coerce_num(raw.get("stageIndex"))
        if si is not None:
            out["stageIndex"] = max(0, int(si))
        return out

    if action_type == "ppa.highlight_findings":
        raw_verdicts = raw.get("verdicts")
        if isinstance(raw_verdicts, list):
            allowed_v = {"unexpected", "needs_review", "expected", "minor"}
            cleaned = [str(v).strip() for v in raw_verdicts if str(v).strip() in allowed_v]
            if cleaned:
                out["verdicts"] = list(dict.fromkeys(cleaned))
        return out

    if action_type == "ppa.open_compare_split":
        return out

    if action_type == "split.split":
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

    if action_type == "split.compare":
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

    if action_type == "split.focus":
        p = _clean_pane(raw.get("pane"))
        if p is None or p in ("all", "focused"):
            return None
        out["pane"] = p
        return out

    if action_type == "ui.set_inspector_tab":
        if raw.get("tab") not in ALLOWED_INSPECTOR_TABS:
            return None
        out["tab"] = raw["tab"]
        return out

    if action_type == "util.probe_region":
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

    if action_type == "util.edit_probe":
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

    if action_type == "util.clear_probes":
        pid = _clean_str(raw.get("probeId"), 120)
        if pid:
            out["probeId"] = pid
        idx = _coerce_num(raw.get("index"))
        if idx is not None and 0 <= idx <= 500:
            out["index"] = int(round(idx))
        return out

    if action_type == "util.inspect_instance":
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

    if action_type == "tool.set":
        if raw.get("tool") not in ALLOWED_TOOLS:
            return None
        out["tool"] = raw["tool"]
        return out

    if action_type == "capture.snapshot":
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

    if action_type == "bound.add_box":
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is None:
            return None
        out["bbox"] = bbox
        if _clean_str(raw.get("name"), 80):
            out["name"] = _clean_str(raw.get("name"), 80)
        if raw.get("boundType") in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
            out["boundType"] = raw["boundType"]
        if raw.get("sourceTool") in ("fusion_compiler", "innovus"):
            out["sourceTool"] = raw["sourceTool"]
        if isinstance(raw.get("memberPatterns"), list):
            pats = [s for s in (_clean_str(p, 240) for p in raw["memberPatterns"][:20]) if s]
            if pats:
                out["memberPatterns"] = pats
        ffo = _coerce_bool(raw.get("ffOnly"))
        if ffo is not None:
            out["ffOnly"] = ffo
        return out

    if action_type == "bound.update":
        nid = _clean_str(raw.get("nameOrId") or raw.get("target"), 120)
        if not nid:
            return None
        out["nameOrId"] = nid
        if _clean_str(raw.get("name"), 80):
            out["name"] = _clean_str(raw.get("name"), 80)
        if raw.get("boundType") in ("fence", "guide", "soft", "exclusive", "movebound", "region"):
            out["boundType"] = raw["boundType"]
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        ffo = _coerce_bool(raw.get("ffOnly"))
        if ffo is not None:
            out["ffOnly"] = ffo
        if isinstance(raw.get("memberPatterns"), list):
            out["memberPatterns"] = [s for s in (_clean_str(p, 240) for p in raw["memberPatterns"][:20]) if s]
        if _clean_str(raw.get("color"), 32):
            out["color"] = _clean_str(raw.get("color"), 32)
        if isinstance(raw.get("note"), str):
            out["note"] = raw["note"][:500]
        return out

    if action_type == "bound.set_options":
        for bk in ("drawMode", "drawFfOnly"):
            bv = _coerce_bool(raw.get(bk))
            if bv is not None:
                out[bk] = bv
        if raw.get("preferredTool") in ("fusion_compiler", "innovus"):
            out["preferredTool"] = raw["preferredTool"]
        return out if len(out) > (2 if "pane" in out else 1) else None

    if action_type == "blockage.add":
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is None:
            return None
        out["bbox"] = bbox
        if _clean_str(raw.get("name"), 80):
            out["name"] = _clean_str(raw.get("name"), 80)
        kind_raw = str(raw.get("kind") or "").strip().lower()
        kind_map = {
            "hard": "blockage", "hard_blockage": "blockage", "blockage": "blockage",
            "soft": "soft_blockage", "soft_blockage": "soft_blockage",
            "partial": "partial_blockage", "partial_blockage": "partial_blockage",
        }
        mk = kind_map.get(kind_raw)
        if mk in ALLOWED_BLOCKAGE_KINDS:
            out["kind"] = mk
        mdp = _coerce_num(raw.get("maxDensityPct"))
        if mdp is not None:
            out["maxDensityPct"] = max(1, min(99, round(mdp)))
        if isinstance(raw.get("note"), str):
            out["note"] = raw["note"][:500]
        return out

    if action_type == "blockage.update":
        tgt = _clean_str(raw.get("target") or raw.get("nameOrId") or raw.get("id"), 120)
        if not tgt:
            return None
        out["target"] = tgt
        if _clean_str(raw.get("name"), 80):
            out["name"] = _clean_str(raw.get("name"), 80)
        kind_raw = str(raw.get("kind") or "").strip().lower()
        kind_map = {
            "hard": "blockage", "hard_blockage": "blockage", "blockage": "blockage",
            "soft": "soft_blockage", "soft_blockage": "soft_blockage",
            "partial": "partial_blockage", "partial_blockage": "partial_blockage",
        }
        mk = kind_map.get(kind_raw)
        if mk in ALLOWED_BLOCKAGE_KINDS:
            out["kind"] = mk
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        mdp = _coerce_num(raw.get("maxDensityPct"))
        if mdp is not None:
            out["maxDensityPct"] = max(1, min(99, round(mdp)))
        if isinstance(raw.get("note"), str):
            out["note"] = raw["note"][:500]
        return out

    if action_type in {"blockage.remove", "blockage.restore", "blockage.focus"}:
        kind_map = {
            "hard": "blockage", "hard_blockage": "blockage", "blockage": "blockage",
            "soft": "soft_blockage", "soft_blockage": "soft_blockage",
            "partial": "partial_blockage", "partial_blockage": "partial_blockage",
        }
        blk_kind = None
        if action_type in {"blockage.remove", "blockage.restore"}:
            k_raw = str(raw.get("kind") or "").strip().lower()
            if k_raw in kind_map:
                blk_kind = kind_map[k_raw]
        tgt = _clean_str(raw.get("target") or raw.get("nameOrId") or raw.get("name") or raw.get("id"), 120)
        if action_type in {"blockage.remove", "blockage.restore"}:
            if not tgt and blk_kind:
                tgt = "all"
            if tgt and tgt.strip().lower() in {"all", "*", "전체", "모두", "전부", "everything"}:
                tgt = "all"
        if not tgt:
            return None
        out["target"] = tgt
        if blk_kind:
            out["kind"] = blk_kind
        if action_type == "blockage.focus":
            sv = _coerce_bool(raw.get("select"))
            if sv is not None:
                out["select"] = sv
        return out

    if action_type == "blockage.set_draw_mode":
        if raw.get("kind") is None:
            out["kind"] = None
            return out
        kind_raw = str(raw.get("kind") or "").strip().lower()
        kind_map = {
            "hard": "blockage", "hard_blockage": "blockage", "blockage": "blockage",
            "soft": "soft_blockage", "soft_blockage": "soft_blockage",
            "partial": "partial_blockage", "partial_blockage": "partial_blockage",
            "off": None, "none": None,
        }
        if kind_raw not in kind_map:
            return None
        out["kind"] = kind_map[kind_raw]
        return out

    if action_type == "bound.add_from_tcl":
        tcl = _clean_str(raw.get("tcl"), 16000)
        if not tcl:
            return None
        out["tcl"] = tcl
        if raw.get("tool") in ("auto", "fusion_compiler", "innovus"):
            out["tool"] = raw["tool"]
        return out

    if action_type == "sandbox.swap":
        for tk in ("targetsA", "targetsB"):
            tv = raw.get(tk)
            if isinstance(tv, list):
                cleaned = [s for s in (_clean_str(x, 240) for x in tv[:60]) if s]
                if cleaned:
                    out[tk] = cleaned
            elif isinstance(tv, str) and tv.strip():
                s = _clean_str(tv, 240)
                if s:
                    out[tk] = [s]
        for sk in ("sideA", "sideB"):
            sv = _clean_str(raw.get(sk), 40)
            if sv:
                mapped = _SPATIAL_SIDE_MAP.get(sv.lower().replace("-", "_").replace(" ", ""))
                if mapped in ALLOWED_SPATIAL_SIDES:
                    out[sk] = mapped
        kv = _clean_str(raw.get("kind"), 32)
        if kv:
            mapped_k = _MACRO_KIND_MAP.get(kv.lower().replace(" ", ""))
            if mapped_k in ALLOWED_MACRO_HIGHLIGHT_KINDS:
                out["kind"] = mapped_k
        mv = _coerce_bool(raw.get("mirror"))
        if mv is not None:
            out["mirror"] = mv
        has_a = bool(out.get("targetsA") or out.get("sideA"))
        has_b = bool(out.get("targetsB") or out.get("sideB"))
        if not has_a or not has_b:
            return None
        if not out.get("targetsA") and not out.get("targetsB") and out.get("sideA") == out.get("sideB"):
            return None
        return out

    if action_type == "sandbox.align":
        if raw.get("edge") not in ALLOWED_ALIGN_EDGES:
            return None
        out["edge"] = raw["edge"]
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        return out

    if action_type == "sandbox.pack_grid":
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        if raw.get("kind") in ("all", "sram", "non_sram"):
            out["kind"] = raw["kind"]
        if raw.get("corner") in ALLOWED_PACK_CORNERS:
            out["corner"] = raw["corner"]
        if raw.get("flow") in ALLOWED_PACK_FLOWS:
            out["flow"] = raw["flow"]
        for nk in ("gapUm", "gapXUm", "gapYUm", "obstacleGapUm", "marginUm"):
            nv = _coerce_num(raw.get(nk))
            if nv is not None:
                out[nk] = max(0.0, min(2000.0, nv))
        tiers_val: int | None = None
        tv = _coerce_num(raw.get("tiers"))
        if tv is not None:
            tiers_val = max(1, min(12, int(tv)))
            out["tiers"] = tiers_val
        mtv = _coerce_num(raw.get("maxTiers"))
        if mtv is not None:
            mt = max(1, min(12, int(mtv)))
            out["maxTiers"] = max(tiers_val, mt) if tiers_val is not None else mt
        if raw.get("sortBy") in ALLOWED_PACK_SORTS:
            out["sortBy"] = raw["sortBy"]
        rh = _coerce_bool(raw.get("respectHalo"))
        if rh is not None:
            out["respectHalo"] = rh
        return out

    if action_type == "sandbox.unplace":
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        kind_raw = _clean_str(raw.get("kind"), 24)
        if kind_raw:
            mk = _MACRO_KIND_MAP.get(kind_raw.lower().replace("-", "_").replace(" ", ""))
            if mk in ("all", "sram", "non_sram", "macro"):
                out["kind"] = mk
        side_raw = str(raw.get("side") or "").strip().lower()
        if side_raw in ALLOWED_UNPLACE_SIDES:
            out["side"] = side_raw
        gv = _coerce_num(raw.get("gapUm"))
        if gv is not None:
            out["gapUm"] = max(0.0, min(500.0, gv))
        il = _coerce_bool(raw.get("includeLocked"))
        if il is not None:
            out["includeLocked"] = il
        return out

    if action_type == "sandbox.auto_place":
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        scope_raw = str(raw.get("scope") or "").strip().lower()
        if scope_raw in ALLOWED_AUTO_PLACE_SCOPES:
            out["scope"] = scope_raw
        kind_raw = _clean_str(raw.get("kind"), 24)
        if kind_raw:
            mk = _MACRO_KIND_MAP.get(kind_raw.lower().replace("-", "_").replace(" ", ""))
            if mk in ("all", "sram", "non_sram", "macro"):
                out["kind"] = mk
        strat_raw = str(raw.get("strategy") or "").strip().lower()
        if strat_raw in ALLOWED_AUTO_PLACE_STRATEGIES:
            out["strategy"] = strat_raw
        if isinstance(raw.get("edges"), list):
            edges_clean: list[str] = []
            for e in raw["edges"]:
                es = str(e or "").strip().lower()
                if es in ALLOWED_AUTO_PLACE_EDGES and es not in edges_clean:
                    edges_clean.append(es)
            if edges_clean:
                out["edges"] = edges_clean
        if isinstance(raw.get("zonePlan"), list):
            zp_clean: list[dict[str, Any]] = []
            for item in raw["zonePlan"][:24]:
                if not isinstance(item, dict):
                    continue
                tgt = _clean_str(item.get("target"), 240)
                edg = str(item.get("edge") or "").strip().lower()
                if not tgt or edg not in ALLOWED_AUTO_PLACE_EDGES:
                    continue
                z_entry: dict[str, Any] = {"target": tgt, "edge": edg}
                pv = _coerce_num(item.get("priority"))
                if pv is not None:
                    z_entry["priority"] = max(-10, min(100, int(pv)))
                zp_clean.append(z_entry)
            if zp_clean:
                out["zonePlan"] = zp_clean
        for nk in ("channelGapUm", "pinChannelUm", "pairGapUm", "edgeMarginUm"):
            nv = _coerce_num(raw.get(nk))
            if nv is not None:
                out[nk] = max(0.0, min(500.0, nv))
        rh = _coerce_bool(raw.get("respectHalo"))
        if rh is not None:
            out["respectHalo"] = rh
        ac = _coerce_bool(raw.get("avoidCongestion"))
        if ac is not None:
            out["avoidCongestion"] = ac
        opt_raw = str(raw.get("optimizeFor") or "").strip().lower()
        if opt_raw in ALLOWED_AUTO_PLACE_OPTIMIZE_FOR:
            out["optimizeFor"] = opt_raw
        fly_raw = raw.get("flyline")
        if isinstance(fly_raw, dict):
            fly_dir = str(fly_raw.get("direction") or "").strip().lower()
            fly_basis = str(fly_raw.get("basis") or "").strip().lower()
            fly: dict[str, Any] = {
                "direction": fly_dir if fly_dir in ALLOWED_AUTO_PLACE_FLYLINE_DIRECTIONS else "fanin",
                "pins": "all" if fly_raw.get("pins") == "all" else "data",
                "basis": fly_basis if fly_basis in ALLOWED_AUTO_PLACE_FLYLINE_BASES else "netlist",
            }
            if isinstance(fly_raw.get("dataPins"), list):
                dps = [s for s in (_clean_str(t, 64) for t in fly_raw["dataPins"][:24]) if s]
                if dps:
                    fly["dataPins"] = dps
            out["flyline"] = fly
        stack_v = _coerce_num(raw.get("maxStack"))
        if stack_v is not None:
            out["maxStack"] = max(1, min(6, int(stack_v)))
        cand_v = _coerce_num(raw.get("candidates"))
        if cand_v is not None:
            out["candidates"] = max(1, min(12, int(cand_v)))
        return out

    if action_type == "sandbox.orient":
        if raw.get("op") not in ("flip_x", "flip_y", "rotate_90", "rotate_cw", "rotate_180", "set"):
            return None
        out["op"] = raw["op"]
        if raw.get("orient") in ALLOWED_ORIENTS:
            out["orient"] = raw["orient"]
        elif out["op"] == "set":
            return None
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        return out

    if action_type == "sandbox.set_halo":
        if isinstance(raw.get("targets"), list):
            ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
            if ts:
                out["targets"] = ts
        rv = _coerce_bool(raw.get("reset"))
        if rv is not None:
            out["reset"] = rv
        hu = raw.get("haloUm")
        if isinstance(hu, list) and len(hu) == 4:
            nums = [_coerce_num(x) for x in hu]
            if all(n is not None for n in nums):
                out["haloUm"] = [round(max(0.0, min(500.0, float(n))), 2) for n in nums]  # type: ignore[arg-type]
        else:
            hn = _coerce_num(hu)
            if hn is not None:
                out["haloUm"] = round(max(0.0, min(500.0, hn)), 2)
        return out if ("reset" in out or "haloUm" in out) else None

    if action_type == "sandbox.set_snap":
        ev = _coerce_bool(raw.get("enabled"))
        if ev is not None:
            out["enabled"] = ev
        gu = _coerce_num(raw.get("gridUm"))
        if gu is not None and int(gu) in (0, 1, 5, 10):
            out["gridUm"] = int(gu)
        oc = _coerce_bool(raw.get("onlyChangedTcl"))
        if oc is not None:
            out["onlyChangedTcl"] = oc
        return out if any(k in out for k in ("enabled", "gridUm", "onlyChangedTcl")) else None

    if action_type == "sandbox.history":
        if raw.get("direction") not in ("undo", "redo"):
            return None
        out["direction"] = raw["direction"]
        return out

    if action_type == "sandbox.export_tcl":
        fmt = str(raw.get("format") or "").strip().lower()
        if fmt not in ("innovus", "icc2", "csv"):
            return None
        out["format"] = fmt
        oc = _coerce_bool(raw.get("onlyChanged"))
        if oc is not None:
            out["onlyChanged"] = oc
        cs = _coerce_bool(raw.get("cleanSlate"))
        if cs is not None:
            out["cleanSlate"] = cs
        return out

    if action_type == "auto_place.run":
        mode_raw = str(raw.get("mode") or "").strip().lower()
        if mode_raw in ("top_partition", "macro_place", "clean_slate_re_floorplan"):
            out["mode"] = mode_raw
        for bk in ("ignoreExistingCells", "pdnSnap", "enableGwtw", "applyBest"):
            bv = _coerce_bool(raw.get(bk))
            if bv is not None:
                out[bk] = bv
        tu = _coerce_num(raw.get("targetUtil"))
        if tu is not None:
            out["targetUtil"] = max(0.2, min(0.95, tu))
        hu = _coerce_num(raw.get("haloUm"))
        if hu is not None:
            out["haloUm"] = max(0.0, min(30.0, hu))
        cu = _coerce_num(raw.get("channelUm"))
        if cu is not None:
            out["channelUm"] = max(2.0, min(200.0, cu))
        return out

    if action_type == "auto_place.select_candidate":
        cid = _clean_str(raw.get("candidateId"), 120)
        idx = _coerce_num(raw.get("index"))
        ap = _coerce_bool(raw.get("apply"))
        if not cid and idx is None:
            return None
        if cid:
            out["candidateId"] = cid
        if idx is not None:
            out["index"] = max(1, int(idx))
        if ap is not None:
            out["apply"] = ap
        return out

    if action_type == "auto_place.toggle_drc_overlay":
        en = _coerce_bool(raw.get("enabled"))
        od = _coerce_bool(raw.get("openDock"))
        if en is not None:
            out["enabled"] = en
        if od is not None:
            out["openDock"] = od
        return out

    if action_type == "auto_place.save_decision":
        title = _clean_str(raw.get("title"), 200)
        if not title:
            return None
        out["title"] = title
        if isinstance(raw.get("approvalReason"), str):
            out["approvalReason"] = raw["approvalReason"][:4000]
        if isinstance(raw.get("applicabilityConditions"), str):
            out["applicabilityConditions"] = raw["applicabilityConditions"][:2000]
        ce = _coerce_bool(raw.get("isCorpusEnabled"))
        if ce is not None:
            out["isCorpusEnabled"] = ce
        return out

    if action_type == "review.select_step":
        si = _coerce_num(raw.get("stepIndex"))
        if si is not None:
            out["stepIndex"] = max(1, int(si))
        if _clean_str(raw.get("itemId"), 80):
            out["itemId"] = _clean_str(raw.get("itemId"), 80)
        if _clean_str(raw.get("itemQuery"), 160):
            out["itemQuery"] = _clean_str(raw.get("itemQuery"), 160)
        sv = _coerce_bool(raw.get("summary"))
        if sv is not None:
            out["summary"] = sv
        ov = _coerce_bool(raw.get("openView"))
        if ov is not None:
            out["openView"] = ov
        return out if any(k in out for k in ("stepIndex", "itemId", "itemQuery", "summary")) else None

    if action_type in {
        "checklist.open_view",
        "checklist.add_view",
        "checklist.rename_view",
        "checklist.remove_view",
        "checklist.reset_view",
    }:
        if action_type == "checklist.rename_view":
            cap = _clean_str(raw.get("caption"), 120)
            if not cap:
                return None
            out["caption"] = cap
        elif action_type == "checklist.add_view" and _clean_str(raw.get("caption"), 120):
            out["caption"] = _clean_str(raw.get("caption"), 120)
        si = _coerce_num(raw.get("stepIndex"))
        if si is not None:
            out["stepIndex"] = max(1, int(si))
        if _clean_str(raw.get("itemId"), 80):
            out["itemId"] = _clean_str(raw.get("itemId"), 80)
        if _clean_str(raw.get("itemQuery"), 160):
            out["itemQuery"] = _clean_str(raw.get("itemQuery"), 160)
        if action_type != "checklist.add_view":
            vi = _coerce_num(raw.get("viewIndex"))
            if vi is not None:
                out["viewIndex"] = max(1, int(vi))
            if _clean_str(raw.get("viewId"), 80):
                out["viewId"] = _clean_str(raw.get("viewId"), 80)
        if action_type in {"checklist.open_view", "checklist.remove_view"} and _clean_str(raw.get("viewCaption"), 160):
            out["viewCaption"] = _clean_str(raw.get("viewCaption"), 160)
        return out

    if action_type == "checklist.add_custom_view":
        if _clean_str(raw.get("caption"), 120):
            out["caption"] = _clean_str(raw.get("caption"), 120)
        return out

    if action_type in {"checklist.open_custom_view", "checklist.remove_custom_view"}:
        vi = _coerce_num(raw.get("viewIndex"))
        if vi is not None:
            out["viewIndex"] = max(1, int(vi))
        if _clean_str(raw.get("viewId"), 80):
            out["viewId"] = _clean_str(raw.get("viewId"), 80)
        if _clean_str(raw.get("caption"), 160):
            out["caption"] = _clean_str(raw.get("caption"), 160)
        return out

    if action_type == "checklist.rename_custom_view":
        cap = _clean_str(raw.get("caption"), 120)
        if not cap:
            return None
        out["caption"] = cap
        vi = _coerce_num(raw.get("viewIndex"))
        if vi is not None:
            out["viewIndex"] = max(1, int(vi))
        if _clean_str(raw.get("viewId"), 80):
            out["viewId"] = _clean_str(raw.get("viewId"), 80)
        if _clean_str(raw.get("targetCaption"), 160):
            out["targetCaption"] = _clean_str(raw.get("targetCaption"), 160)
        return out

    if action_type == "review.set_verdict":
        if raw.get("verdict") not in ALLOWED_VERDICTS:
            return None
        out["verdict"] = raw["verdict"]
        if _clean_str(raw.get("itemId"), 80):
            out["itemId"] = _clean_str(raw.get("itemId"), 80)
        si = _coerce_num(raw.get("stepIndex"))
        if si is not None:
            out["stepIndex"] = max(1, int(si))
        if isinstance(raw.get("comment"), str):
            out["comment"] = raw["comment"][:2000]
        iie = _coerce_bool(raw.get("includeInExport"))
        if iie is not None:
            out["includeInExport"] = iie
        return out

    if action_type == "checklist.save_template":
        op = raw.get("operation")
        if op not in ("add_item", "toggle_item", "reset_defaults"):
            return None
        out["operation"] = op
        if op == "add_item":
            t = _clean_str(raw.get("title"), 120)
            if not t:
                return None
            out["title"] = t
            if _clean_str(raw.get("category"), 80):
                out["category"] = _clean_str(raw.get("category"), 80)
        if op == "toggle_item":
            iid = _clean_str(raw.get("itemId") or raw.get("target"), 120)
            if not iid:
                return None
            out["itemId"] = iid
            av = _coerce_bool(raw.get("active"))
            if av is not None:
                out["active"] = av
        return out

    if action_type == "review.manage_pin":
        op = raw.get("operation")
        if op not in ("focus", "edit", "resolve", "reopen", "remove"):
            return None
        tgt = raw.get("target")
        if isinstance(tgt, int) and not isinstance(tgt, bool) and tgt >= 1:
            out["target"] = tgt
        elif _clean_str(tgt, 120):
            out["target"] = _clean_str(tgt, 120)
        else:
            return None
        out["operation"] = op
        if _clean_str(raw.get("title"), 120):
            out["title"] = _clean_str(raw.get("title"), 120)
        if isinstance(raw.get("comment"), str):
            out["comment"] = raw["comment"][:1000]
        if raw.get("severity") in ("PASS", "WARN", "ACTION"):
            out["severity"] = raw["severity"]
        return out

    if action_type == "ahb.manage":
        op = raw.get("operation")
        if op not in ("auto_detect", "add", "remove", "clear"):
            return None
        out["operation"] = op
        if op in ("add", "remove"):
            ms = raw.get("macros") or raw.get("targets")
            if isinstance(ms, str) and ms.strip():
                ms = [ms.strip()]
            if not isinstance(ms, list):
                return None
            cleaned_ms = [s for s in (_clean_str(x, 240) for x in ms[:100]) if s]
            if not cleaned_ms:
                return None
            out["macros"] = cleaned_ms
        return out

    if action_type == "datapath.manage":
        op = raw.get("operation")
        if op not in ("add", "remove", "clear"):
            return None
        out["operation"] = op
        if op == "add":
            pts_raw = raw.get("points")
            if not isinstance(pts_raw, list) or len(pts_raw) < 2:
                return None
            pts: list[list[float]] = []
            for pt in pts_raw[:20]:
                if isinstance(pt, list) and len(pt) == 2:
                    px, py = _coerce_num(pt[0]), _coerce_num(pt[1])
                    if px is not None and py is not None:
                        pts.append([px, py])
            if len(pts) < 2:
                return None
            out["points"] = pts
            if _clean_str(raw.get("label") or raw.get("name"), 120):
                out["label"] = _clean_str(raw.get("label") or raw.get("name"), 120)
            if _clean_str(raw.get("color"), 32):
                out["color"] = _clean_str(raw.get("color"), 32)
        elif op == "remove":
            if _clean_str(raw.get("id"), 120):
                out["id"] = _clean_str(raw.get("id"), 120)
            if _clean_str(raw.get("label") or raw.get("name"), 120):
                out["label"] = _clean_str(raw.get("label") or raw.get("name"), 120)
            if "id" not in out and "label" not in out:
                return None
        return out

    if action_type == "datapath.import_mermaid":
        op = raw.get("operation") if isinstance(raw.get("operation"), str) else "apply"
        if op not in ALLOWED_MERMAID_OPERATIONS:
            return None
        out["operation"] = op
        if op == "apply":
            mmd = raw.get("mermaid")
            if not isinstance(mmd, str) or not mmd.strip():
                return None
            out["mermaid"] = mmd[:24000]
            cp = _coerce_bool(raw.get("clearPrevious"))
            if cp is not None:
                out["clearPrevious"] = cp
            sc = _coerce_bool(raw.get("showControlEdges"))
            if sc is not None:
                out["showControlEdges"] = sc
        elif op == "clear":
            cp = _coerce_bool(raw.get("clearPrevious"))
            if cp is not None:
                out["clearPrevious"] = cp
        elif op == "remap_node":
            nid = _clean_str(raw.get("nodeId"), 120)
            pat = _clean_str(raw.get("pattern"), 240)
            if not nid or not pat:
                return None
            out["nodeId"] = nid
            out["pattern"] = pat
        elif op == "confirm_guess":
            nid = _clean_str(raw.get("nodeId"), 120)
            if nid:
                out["nodeId"] = nid
        elif op == "set_link":
            src, dst = _clean_str(raw.get("fromNode"), 120), _clean_str(raw.get("toNode"), 120)
            bits = _coerce_num(raw.get("bits"))
            if not src or not dst or bits is None:
                return None
            out.update(fromNode=src, toNode=dst, bits=max(0, min(65536, round(bits))))
        elif op == "toggle_control":
            sc = _coerce_bool(raw.get("showControlEdges"))
            if sc is None:
                return None
            out["showControlEdges"] = sc
        return out

    if action_type == "review.set_summary":
        if raw.get("overallVerdict") in ALLOWED_OVERALL_VERDICTS:
            out["overallVerdict"] = raw["overallVerdict"]
        if isinstance(raw.get("summaryNote"), str):
            out["summaryNote"] = raw["summaryNote"][:3000]
        return out if ("overallVerdict" in out or "summaryNote" in out) else None

    if action_type == "proposal.save":
        title = _clean_str(raw.get("title"), 120)
        if not title:
            return None
        out["title"] = title
        if isinstance(raw.get("note"), str):
            out["note"] = raw["note"][:1000]
        return out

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
