"""TOP action sanitizer, query sanitizer, capability guards, and envelope validation."""
from __future__ import annotations

import json
from typing import Any, Literal

from common.sanity_common import ReviewError

from .catalog import (
    ALLOWED_ALIGN_EDGES,
    ALLOWED_BLOCKAGE_KINDS,
    ALLOWED_MODES,
    ALLOWED_ORIENTS,
    ALLOWED_PMK_KINDS,
    ALLOWED_QUERY_TYPES,
    ALLOWED_SCAN_ELEMENT_KINDS,
    ALLOWED_SPATIAL_SIDES,
    ALLOWED_TOP_ACTION_TYPES,
    ALLOWED_TOP_AUTOFIT_AXES,
    ALLOWED_TOP_CORNERS,
    ALLOWED_TOP_DRAWING_OPS,
    ALLOWED_TOP_DRAWING_ROLES,
    ALLOWED_TOP_INSPECTOR_TABS,
    ALLOWED_TOP_LAYERS,
    ALLOWED_TOP_PROTOCOLS,
    ALLOWED_TOP_QUERY_TYPES,
    ALLOWED_TOP_SELECT_FILTERS,
    ALLOWED_TOP_TOOLS,
    ALLOWED_TOP_VISIO_APPLY_MODES,
    ALLOWED_TOP_VISIO_ORIENTATIONS,
    ALLOWED_TOP_VISIO_PAGE_SIZES,
    ALLOWED_TOP_VISIO_SCALE_MODES,
    ALLOWED_UNSUPPORTED_REASONS,
    MAX_ACTIONS_PER_PLAN,
    MAX_HOPS,
    MAX_QUERIES_PER_PLAN,
    MAX_QUERY_LIMIT,
)
from .lenient_json import (
    _clean_bbox,
    _clean_pane,
    _clean_str,
    _coerce_bool,
    _coerce_num,
    _is_finite_num,
)
from .sanitize_review import _sanitize_action
from .weak_normalizer import (
    _CELL_TYPE_ALIASES,
    _KO_ALIGN_MAP,
    _KO_AUTOFIT_AXIS_MAP,
    _KO_CORNER_MAP,
    _NET_TYPE_ALIASES,
    _PIN_DIR_ALIASES,
    _PIN_SCOPE_ALIASES,
    _PIN_SIDE_ALIASES,
    _TOP_ACTION_ALIASES,
    _normalize_keys_dict,
    _normalize_weak_action_dict,
    _normalize_weak_model_envelope,
    _normalize_weak_query_dict,
)

def _sanitize_top_action(raw: Any) -> dict[str, Any] | None:
    """Validate and normalize a single TOP Planning action against the 24-action allowlist."""
    norm = _normalize_weak_action_dict(raw, "top_planner")
    if norm is None:
        return None
    action_type = _clean_str(norm.get("type"), 64)
    if not action_type or action_type not in ALLOWED_TOP_ACTION_TYPES:
        return None
    raw = norm
    out: dict[str, Any] = {"type": action_type}

    if action_type in {"top.select_block", "top.remove_block", "top.switch_to_blackbox"}:
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        return out

    if action_type == "top.select_blocks":
        filt = _clean_str(raw.get("filter"), 32)
        if filt in ("ip_macro", "ip"):
            filt = "macro"
        if filt and filt in ALLOWED_TOP_SELECT_FILTERS:
            out["filter"] = filt
        raw_targets = raw.get("targets")
        if isinstance(raw_targets, list):
            targets = [t for t in (_clean_str(x, 160) for x in raw_targets[:64]) if t]
            if targets:
                out["targets"] = targets
        if "filter" not in out and "targets" not in out:
            return None
        return out

    if action_type == "top.focus_point":
        xv, yv = _coerce_num(raw.get("x")), _coerce_num(raw.get("y"))
        if xv is None or yv is None:
            return None
        out["x"] = xv
        out["y"] = yv
        return out

    if action_type == "top.set_view":
        tool = _clean_str(raw.get("tool"), 24)
        if tool and tool in ALLOWED_TOP_TOOLS:
            out["tool"] = tool
        raw_layers = raw.get("layers")
        if isinstance(raw_layers, dict):
            clean_layers: dict[str, bool] = {}
            for lk, lv in raw_layers.items():
                if isinstance(lk, str) and lk in ALLOWED_TOP_LAYERS:
                    bv = _coerce_bool(lv)
                    if bv is not None:
                        clean_layers[lk] = bv
            if clean_layers:
                out["layers"] = clean_layers
        snap_en = _coerce_bool(raw.get("snapEnabled"))
        if snap_en is not None:
            out["snapEnabled"] = snap_en
        snap_grid = _coerce_num(raw.get("snapGridUm"))
        if snap_grid is not None:
            out["snapGridUm"] = max(0, min(200, round(snap_grid)))
        fit_v = _coerce_bool(raw.get("fit"))
        if fit_v is not None:
            out["fit"] = fit_v
        fs_v = _coerce_bool(raw.get("fullscreen"))
        if fs_v is not None:
            out["fullscreen"] = fs_v
        if len(out) <= 1:
            return None
        return out

    if action_type == "top.measure":
        op = _clean_str(raw.get("op"), 16)
        if op == "clear":
            out["op"] = "clear"
            return out
        if op == "add":
            x1 = _coerce_num(raw.get("x1"))
            y1 = _coerce_num(raw.get("y1"))
            x2 = _coerce_num(raw.get("x2"))
            y2 = _coerce_num(raw.get("y2"))
            if None in (x1, y1, x2, y2):
                return None
            out.update({"op": "add", "x1": x1, "y1": y1, "x2": x2, "y2": y2})
            return out
        return None

    if action_type == "top.set_protocol_filter":
        proto = str(raw.get("protocol") or "").strip().upper()
        if proto not in ALLOWED_TOP_PROTOCOLS:
            return None
        out["protocol"] = proto
        return out

    if action_type == "top.set_focus_connected":
        bv = _coerce_bool(raw.get("enabled"))
        if bv is None:
            return None
        out["enabled"] = bv
        return out

    if action_type == "top.set_inspector_tab":
        tab = _clean_str(raw.get("tab"), 32)
        if tab == "plans":
            tab = "summary"
        if tab not in ALLOWED_TOP_INSPECTOR_TABS:
            return None
        out["tab"] = tab
        return out

    if action_type == "top.select_saved_plan":
        pid = _clean_str(raw.get("planId"), 120)
        ptitle = _clean_str(raw.get("planTitle"), 160)
        if not pid and not ptitle:
            return None
        if pid:
            out["planId"] = pid
        if ptitle:
            out["planTitle"] = ptitle
        return out

    if action_type == "top.export_visio":
        ps = str(raw.get("pageSize") or "").strip().upper()
        if ps in ALLOWED_TOP_VISIO_PAGE_SIZES:
            out["pageSize"] = ps
        ori = str(raw.get("orientation") or "").strip().lower()
        if ori in ALLOWED_TOP_VISIO_ORIENTATIONS:
            out["orientation"] = ori
        sm = str(raw.get("scaleMode") or "").strip().lower()
        if sm in ALLOWED_TOP_VISIO_SCALE_MODES:
            out["scaleMode"] = sm
        for bk in (
            "openDialog",
            "includeBuses",
            "includeInternalMacros",
            "includeHalo",
            "includeTopPins",
            "includeKpiBox",
            "leafNamesOnly",
        ):
            bv = _coerce_bool(raw.get(bk))
            if bv is not None:
                out[bk] = bv
        return out

    if action_type == "top.open_visio_import":
        am = str(raw.get("applyMode") or "").strip().lower()
        if am in ALLOWED_TOP_VISIO_APPLY_MODES:
            out["applyMode"] = am
        return out

    if action_type == "top.copy_share_link":
        title = _clean_str(raw.get("title"), 160)
        if title:
            out["title"] = title
        return out

    if action_type == "top.drawing":
        op = str(raw.get("op") or "").strip()
        if op not in ALLOWED_TOP_DRAWING_OPS:
            return None
        out["op"] = op
        look = _clean_str(raw.get("look"), 80)
        pattern = _clean_str(raw.get("pattern"), 160)
        if op in {"assign", "size"}:
            if look:
                out["look"] = look
            if pattern:
                out["pattern"] = pattern
        if op == "assign":
            role = str(raw.get("role") or "").strip()
            if role not in ALLOWED_TOP_DRAWING_ROLES or not (look or pattern):
                return None
            out["role"] = role
        elif op == "size":
            for key in ("widthUm", "heightUm"):
                um = _coerce_num(raw.get(key))
                if um is not None and um > 0:
                    out[key] = min(1_000_000.0, um)
            if "widthUm" not in out and "heightUm" not in out:
                return None
        elif op == "move_die":
            shift = {key: _coerce_num(raw.get(key)) for key in ("dxUm", "dyUm")}
            if all(v is None for v in shift.values()):
                return None
            out.update({key: v or 0.0 for key, v in shift.items()})
        elif op == "page":
            page = _coerce_num(raw.get("page"))
            if page is None:
                return None
            out["page"] = max(1, int(page))
        elif op == "apply":
            keep = _coerce_bool(raw.get("keepBlocks"))
            if keep is not None:
                out["keepBlocks"] = keep
        return out

    if action_type == "top.auto_partition":
        tsc = _coerce_num(raw.get("targetSubblockCount"))
        if tsc is not None:
            out["targetSubblockCount"] = max(2, min(16, int(tsc)))
        tu = _coerce_num(raw.get("targetUtil"))
        if tu is not None:
            out["targetUtil"] = max(0.2, min(0.95, tu))
        cu = _coerce_num(raw.get("channelUm"))
        if cu is not None:
            out["channelUm"] = max(2.0, min(200.0, cu))
        wb = _coerce_num(raw.get("wispBeta"))
        if wb is not None:
            out["wispBeta"] = max(0.0, min(1.0, wb))
        ab = _coerce_bool(raw.get("applyBest"))
        if ab is not None:
            out["applyBest"] = ab
        return out

    if action_type == "top.select_partition_candidate":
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

    if action_type == "top.set_die":
        w = _coerce_num(raw.get("widthUm"))
        h = _coerce_num(raw.get("heightUm"))
        u = _coerce_num(raw.get("targetUtilPct"))
        title = _clean_str(raw.get("title"), 120)
        if w is not None:
            out["widthUm"] = max(200.0, min(100000.0, w))
        if h is not None:
            out["heightUm"] = max(200.0, min(100000.0, h))
        if u is not None:
            out["targetUtilPct"] = max(10.0, min(98.0, u))
        if title:
            out["title"] = title
        return out if len(out) > 1 else None

    if action_type == "top.create_blank_plan":
        w = _coerce_num(raw.get("widthUm"))
        h = _coerce_num(raw.get("heightUm"))
        if w is None or h is None:
            return None
        out["widthUm"] = max(200.0, min(100000.0, w))
        out["heightUm"] = max(200.0, min(100000.0, h))
        pop = _coerce_bool(raw.get("populate"))
        if pop is not None:
            out["populate"] = pop
        return out

    if action_type == "top.reset_from_base_def":
        return out

    if action_type == "top.add_blackbox":
        inst = _clean_str(raw.get("inst"), 160)
        w = _coerce_num(raw.get("widthUm"))
        h = _coerce_num(raw.get("heightUm"))
        if not inst or w is None or h is None:
            return None
        out["inst"] = inst
        out["widthUm"] = max(40.0, min(50000.0, w))
        out["heightUm"] = max(40.0, min(50000.0, h))
        for nk in ("llx", "lly", "stdAreaUm2", "macroAreaUm2"):
            nv = _coerce_num(raw.get(nk))
            if nv is not None:
                out[nk] = nv
        tu = _coerce_num(raw.get("targetUtilPct"))
        if tu is not None:
            out["targetUtilPct"] = max(10.0, min(98.0, tu))
        master = _clean_str(raw.get("master"), 120)
        if master:
            out["master"] = master
        raw_kind = raw.get("kind")
        if raw_kind == "ip":
            raw_kind = "macro"
        if raw_kind in ("subblock", "macro"):
            out["kind"] = raw_kind
        return out

    if action_type == "top.move_block":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        for nk in ("llx", "lly", "dx", "dy"):
            nv = _coerce_num(raw.get(nk))
            if nv is not None:
                out[nk] = nv
        return out if any(k in out for k in ("llx", "lly", "dx", "dy")) else None

    if action_type == "top.resize_block":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        for nk, lo, hi in (("widthUm", 40.0, 50000.0), ("heightUm", 40.0, 50000.0), ("scaleX", 0.1, 10.0), ("scaleY", 0.1, 10.0)):
            nv = _coerce_num(raw.get(nk))
            if nv is not None:
                out[nk] = max(lo, min(hi, nv))
        return out if len(out) > 2 else None

    if action_type == "top.autofit_block":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        tu = _coerce_num(raw.get("targetUtilPct"))
        if tu is not None:
            out["targetUtilPct"] = max(10.0, min(98.0, tu))
        if raw.get("axis") in ALLOWED_TOP_AUTOFIT_AXES:
            out["axis"] = raw["axis"]
        return out

    if action_type == "top.orient_block":
        inst = _clean_str(raw.get("inst"), 160)
        op = raw.get("op")
        if not inst or op not in ("flip_x", "flip_y", "rotate_90", "rotate_cw", "rotate_180", "set"):
            return None
        out["inst"] = inst
        out["op"] = op
        if raw.get("orient") in ALLOWED_ORIENTS:
            out["orient"] = raw["orient"]
        elif op == "set":
            return None
        return out

    if action_type == "top.toggle_lock":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        lv = _coerce_bool(raw.get("locked"))
        if lv is not None:
            out["locked"] = lv
        return out

    if action_type == "top.carve_l_notch":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        rtr = _coerce_bool(raw.get("resetToRect"))
        if rtr is not None:
            out["resetToRect"] = rtr
        if raw.get("corner") in ALLOWED_TOP_CORNERS:
            out["corner"] = raw["corner"]
        frac = _coerce_num(raw.get("fraction"))
        if frac is not None:
            out["fraction"] = max(0.14, min(0.48, frac))
        if not out.get("resetToRect") and "corner" not in out:
            out["corner"] = "ne"
        return out

    if action_type == "top.swap_real_db":
        inst = _clean_str(raw.get("inst"), 160)
        if not inst:
            return None
        out["inst"] = inst
        for sk, max_l in (("blockName", 120), ("fpVersionId", 120), ("fpVer", 120)):
            sv = _clean_str(raw.get(sk), max_l)
            if sv:
                out[sk] = sv
        return out

    if action_type == "top.add_bus_link":
        src = _clean_str(raw.get("srcInst"), 160)
        dst = _clean_str(raw.get("dstInst"), 160)
        bname = _clean_str(raw.get("busName"), 120)
        if not src or not dst or not bname:
            return None
        out["srcInst"] = src
        out["dstInst"] = dst
        out["busName"] = bname
        proto = str(raw.get("protocol") or "").strip().upper()
        if proto in ALLOWED_TOP_PROTOCOLS and proto != "ALL":
            out["protocol"] = proto
        bw = _coerce_num(raw.get("bitWidth"))
        if bw is not None:
            out["bitWidth"] = max(1, min(4096, int(bw)))
        return out

    if action_type == "top.align_blocks":
        edge = raw.get("edge")
        targets = raw.get("targets")
        if edge not in ALLOWED_ALIGN_EDGES:
            return None
        if isinstance(targets, list):
            ts = [s for s in (_clean_str(t, 160) for t in targets[:30]) if s]
            if len(ts) == 1 and ts[0].lower() in ("*", "all", "전체"):
                out["targets"] = ["*"]
            elif len(ts) >= 2:
                out["targets"] = ts
            else:
                return None
        else:
            out["targets"] = ["*"]
        out["edge"] = edge
        return out

    if action_type == "top.stack_blocks":
        axis = str(raw.get("axis") or "").strip().lower()
        if axis in ("가로", "row", "horizontal"):
            axis = "x"
        elif axis in ("세로", "col", "vertical"):
            axis = "y"
        targets = raw.get("targets")
        if axis not in ("x", "y"):
            return None
        if isinstance(targets, list):
            ts = [s for s in (_clean_str(t, 160) for t in targets[:30]) if s]
            if len(ts) == 1 and ts[0].lower() in ("*", "all", "전체"):
                out["targets"] = ["*"]
            elif len(ts) >= 2:
                out["targets"] = ts
            else:
                return None
        else:
            out["targets"] = ["*"]
        out["axis"] = axis
        gap = _coerce_num(raw.get("gapUm"))
        if gap is not None:
            out["gapUm"] = max(0.0, min(500.0, gap))
        return out

    if action_type == "top.save_plan":
        title = _clean_str(raw.get("title"), 120)
        if title:
            out["title"] = title
        if isinstance(raw.get("note"), str):
            out["note"] = raw["note"][:1000]
        return out

    if action_type == "top.delete_plan":
        pid = _clean_str(raw.get("planId"), 120)
        ptitle = _clean_str(raw.get("planTitle"), 160)
        if pid:
            out["planId"] = pid
        if ptitle:
            out["planTitle"] = ptitle
        return out

    return None


def _sanitize_query(raw: Any, workspace_mode: str = "review") -> dict[str, Any] | None:
    norm = _normalize_weak_query_dict(raw, workspace_mode)
    if norm is None:
        return None
    raw = norm
    qtype = _clean_str(raw.get("type"), 64)
    if workspace_mode == "top_planner":
        if not qtype or qtype not in ALLOWED_TOP_QUERY_TYPES:
            return None
        out: dict[str, Any] = {"type": qtype}
        if qtype == "query.top_blocks":
            if _clean_str(raw.get("pattern"), 160):
                out["pattern"] = _clean_str(raw.get("pattern"), 160)
            oi = _coerce_bool(raw.get("onlyIssues"))
            if oi is not None:
                out["onlyIssues"] = oi
        elif qtype == "query.top_buses":
            proto = str(raw.get("protocol") or "").strip().upper()
            if proto in ALLOWED_TOP_PROTOCOLS:
                out["protocol"] = proto
            if _clean_str(raw.get("inst"), 160):
                out["inst"] = _clean_str(raw.get("inst"), 160)
            od = _coerce_bool(raw.get("onlyDetour"))
            if od is not None:
                out["onlyDetour"] = od
        elif qtype == "query.top_catalog":
            if _clean_str(raw.get("pattern"), 160):
                out["pattern"] = _clean_str(raw.get("pattern"), 160)
        elif qtype == "query.top_partition_candidates":
            pass
        return out

    if not qtype or qtype not in ALLOWED_QUERY_TYPES:
        return None
    out = {"type": qtype}
    pane = _clean_pane(raw.get("pane"))
    if pane is not None:
        out["pane"] = pane
    lim = _coerce_num(raw.get("limit"))
    if lim is not None:
        out["limit"] = max(1, min(MAX_QUERY_LIMIT, int(lim)))
    _spatial_side_map = {
        "left": "left", "l": "left", "w": "left", "west": "left", "왼쪽": "left", "좌": "left", "좌측": "left", "좌반": "left",
        "right": "right", "r": "right", "e": "right", "east": "right", "오른쪽": "right", "우": "right", "우측": "right", "우반": "right",
        "top": "top", "t": "top", "n": "top", "north": "top", "위": "top", "위쪽": "top", "상": "top", "상단": "top",
        "bottom": "bottom", "b": "bottom", "s": "bottom", "south": "bottom", "아래": "bottom", "아래쪽": "bottom", "하": "bottom", "하단": "bottom",
        "top_left": "top_left", "topleft": "top_left", "nw": "top_left", "좌상": "top_left", "좌상단": "top_left", "왼쪽위": "top_left",
        "top_right": "top_right", "topright": "top_right", "ne": "top_right", "우상": "top_right", "우상단": "top_right", "오른쪽위": "top_right",
        "bottom_left": "bottom_left", "bottomleft": "bottom_left", "sw": "bottom_left", "좌하": "bottom_left", "좌하단": "bottom_left", "왼쪽아래": "bottom_left",
        "bottom_right": "bottom_right", "bottomright": "bottom_right", "se": "bottom_right", "우하": "bottom_right", "우하단": "bottom_right", "오른쪽아래": "bottom_right",
    }
    if qtype == "get_cells":
        if _clean_str(raw.get("pattern"), 200):
            out["pattern"] = _clean_str(raw.get("pattern"), 200)
        ct_raw = _clean_str(raw.get("cellType"), 40)
        if ct_raw:
            ct = _CELL_TYPE_ALIASES.get(ct_raw.lower())
            if ct:
                out["cellType"] = ct
        if _clean_str(raw.get("module"), 240):
            out["module"] = _clean_str(raw.get("module"), 240)
        side_raw = _clean_str(raw.get("side") or raw.get("region"), 40)
        if side_raw:
            ms = _spatial_side_map.get(side_raw.lower().replace("-", "_").replace(" ", ""))
            if ms in ALLOWED_SPATIAL_SIDES:
                out["side"] = ms
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        near_raw = raw.get("near")
        if isinstance(near_raw, list) and len(near_raw) == 2:
            nx, ny = _coerce_num(near_raw[0]), _coerce_num(near_raw[1])
            if nx is not None and ny is not None:
                out["near"] = [nx, ny]
        rad = _coerce_num(raw.get("radiusUm"))
        if rad is not None and rad > 0:
            out["radiusUm"] = max(1.0, min(5000.0, rad))
        for sk in ("master", "bistGroup"):
            sv = _clean_str(raw.get(sk), 200)
            if sv:
                out[sk] = sv
        return out
    if qtype == "get_nets":
        if _clean_str(raw.get("pattern"), 200):
            out["pattern"] = _clean_str(raw.get("pattern"), 200)
        nt_raw = _clean_str(raw.get("netType"), 40)
        if nt_raw:
            nt = _NET_TYPE_ALIASES.get(nt_raw.lower())
            if nt:
                out["netType"] = nt
        if _clean_str(raw.get("layer"), 48):
            out["layer"] = _clean_str(raw.get("layer"), 48)
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        return out
    if qtype == "get_pins":
        if _clean_str(raw.get("pattern"), 200):
            out["pattern"] = _clean_str(raw.get("pattern"), 200)
        if _clean_str(raw.get("cell"), 240):
            out["cell"] = _clean_str(raw.get("cell"), 240)
        ps_raw = _clean_str(raw.get("pinScope"), 40)
        if ps_raw:
            ps = _PIN_SCOPE_ALIASES.get(ps_raw.lower())
            if ps:
                out["pinScope"] = ps
        dir_raw = _clean_str(raw.get("direction"), 40)
        if dir_raw:
            dv = _PIN_DIR_ALIASES.get(dir_raw.lower())
            if dv:
                out["direction"] = dv
        side_raw = _clean_str(raw.get("side"), 40)
        if side_raw:
            sv = _PIN_SIDE_ALIASES.get(side_raw.lower())
            if sv:
                out["side"] = sv
        if _clean_str(raw.get("layer"), 48):
            out["layer"] = _clean_str(raw.get("layer"), 48)
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        return out
    if qtype == "query.hotspots":
        if raw.get("mode") not in ("cell_fc", "vt_ratio", "drive_strength", "routing_density", "density_delta"):
            return None
        out["mode"] = raw["mode"]
        tn = _coerce_num(raw.get("topN"))
        if tn is not None:
            out["topN"] = max(1, min(12, int(tn)))
        tp = _coerce_num(raw.get("thresholdPct"))
        if tp is not None:
            out["thresholdPct"] = max(0.0, min(150.0, tp))
        rl = raw.get("routingLayer")
        if isinstance(rl, int) and not isinstance(rl, bool):
            out["routingLayer"] = rl
        elif isinstance(rl, str) and rl.strip():
            out["routingLayer"] = rl.strip()[:48]
        sb = raw.get("sortBy") if raw.get("sortBy") is not None else raw.get("sort_by")
        if isinstance(sb, str) and sb.strip().lower() in ("impact", "power", "ratio"):
            out["sortBy"] = sb.strip().lower()
        return out
    if qtype == "query.region_utilization":
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        pts_raw = raw.get("points")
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
                out["points"] = parsed_pts
        pid = _clean_str(raw.get("probeId"), 120)
        if pid:
            out["probeId"] = pid
        bn = _clean_str(raw.get("boundName"), 160)
        if bn:
            out["boundName"] = bn
        tn = _coerce_num(raw.get("topN"))
        if tn is not None:
            out["topN"] = max(0, min(20, int(round(tn))))
        return out
    if qtype == "query.instance_utilization":
        pv = _clean_str(raw.get("path"), 240)
        if pv:
            out["path"] = pv
        pat = _clean_str(raw.get("pattern"), 160)
        if pat:
            out["pattern"] = pat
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
        return out
    if qtype == "query.cell_composition":
        pat = _clean_str(raw.get("pattern"), 200)
        if pat:
            out["pattern"] = pat
        sb = raw.get("sortBy") if raw.get("sortBy") is not None else raw.get("sort_by")
        if isinstance(sb, str) and sb.strip().lower() in ("ff_area", "ff_area_pct", "comb_area", "total_area", "ff_count"):
            out["sortBy"] = sb.strip().lower()
        md = _coerce_num(raw.get("maxDepth") if raw.get("maxDepth") is not None else raw.get("max_depth"))
        if md is not None:
            out["maxDepth"] = max(0, min(64, int(md)))
        return out
    if qtype == "query.blockages":
        inc_d = _coerce_bool(raw.get("includeDeleted"))
        if inc_d is not None:
            out["includeDeleted"] = inc_d
        if raw.get("kind") in ALLOWED_BLOCKAGE_KINDS:
            out["kind"] = raw["kind"]
        return out
    if qtype == "query.cts_details":
        if raw.get("section") in ("summary", "longest_paths", "bounds", "skew_groups"):
            out["section"] = raw["section"]
        return out
    if qtype == "query.scan_summary":
        return out
    if qtype == "query.scan_occ_clusters":
        th = _coerce_num(raw.get("thresholdUm") if raw.get("thresholdUm") is not None else raw.get("threshold_um"))
        if th is not None and _is_finite_num(th) and th > 0:
            out["thresholdUm"] = round(max(1.0, min(50_000.0, float(th))), 2)
        oc = _coerce_bool(raw.get("onlyClustered") if raw.get("onlyClustered") is not None else raw.get("only_clustered"))
        if oc is not None:
            out["onlyClustered"] = oc
        return out
    if qtype == "query.scan_chains":
        pv = _clean_str(raw.get("partition"), 160)
        if pv:
            out["partition"] = pv
        pat = _clean_str(raw.get("pattern"), 200)
        if pat:
            out["pattern"] = pat
        if raw.get("sortBy") in ("wl_desc", "detour_desc", "cross_macro_desc", "long_hops_desc", "bits_desc", "bits_asc"):
            out["sortBy"] = raw["sortBy"]
        cmo = _coerce_bool(raw.get("crossMacroOnly") if raw.get("crossMacroOnly") is not None else raw.get("cross_macro_only"))
        if cmo is not None:
            out["crossMacroOnly"] = cmo
        md = _coerce_num(raw.get("minDetour") if raw.get("minDetour") is not None else raw.get("min_detour"))
        if md is not None and _is_finite_num(md) and md >= 1.0:
            out["minDetour"] = round(float(md), 2)
        ilh = _coerce_bool(raw.get("includeLongHops") if raw.get("includeLongHops") is not None else raw.get("include_long_hops"))
        if ilh is not None:
            out["includeLongHops"] = ilh
        return out
    if qtype == "query.scan_elements":
        ek = raw.get("kind")
        if isinstance(ek, str) and ek.strip().lower() in ALLOWED_SCAN_ELEMENT_KINDS:
            out["kind"] = ek.strip().lower()
        pat = _clean_str(raw.get("pattern"), 200)
        if pat:
            out["pattern"] = pat
        if raw.get("sortBy") in ("pin_dist_desc", "cts_dist_desc", "intra_span_desc", "nnd_asc", "name"):
            out["sortBy"] = raw["sortBy"]
        imc = _coerce_bool(raw.get("inMacroChannelOnly") if raw.get("inMacroChannelOnly") is not None else raw.get("in_macro_channel_only"))
        if imc is not None:
            out["inMacroChannelOnly"] = imc
        return out
    if qtype == "query.pmk":
        _pmk_alias = {
            "ls": "ls", "level_shifter": "ls", "levelshifter": "ls", "레벨시프터": "ls",
            "els": "els", "enable_level_shifter": "els",
            "iso": "iso", "isolation": "iso", "clamp": "iso", "아이솔레이션": "iso",
            "aon": "aon", "always_on": "aon", "alwayson": "aon", "상시전원": "aon",
            "ret": "ret", "retention": "ret", "rdff": "ret", "리텐션": "ret",
            "psw": "psw", "power_switch": "psw", "powerswitch": "psw", "mtcmos": "psw", "파워스위치": "psw",
            "other": "other", "기타": "other",
        }
        tv = raw.get("types")
        if tv is None and raw.get("kind") is not None:
            tv = raw.get("kind")
        if isinstance(tv, str):
            norm = tv.strip().lower().replace("-", "_").replace(" ", "_")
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
            if cleaned:
                out["types"] = cleaned
        pat = _clean_str(raw.get("pattern"), 160)
        if pat:
            out["pattern"] = pat
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
        return out
    if qtype == "query.net_routes_diff":
        if raw.get("statusFilter") in ("all", "added", "modified", "removed"):
            out["statusFilter"] = raw["statusFilter"]
        if _clean_str(raw.get("pattern"), 200):
            out["pattern"] = _clean_str(raw.get("pattern"), 200)
        return out
    if qtype == "query.net_route_info":
        net_name = _clean_str(raw.get("netName") or raw.get("net_name") or raw.get("net"), 2048)
        if net_name:
            out["netName"] = net_name
        x_um = _coerce_num(raw.get("xUm") if raw.get("xUm") is not None else (raw.get("x_um") if raw.get("x_um") is not None else raw.get("x")))
        y_um = _coerce_num(raw.get("yUm") if raw.get("yUm") is not None else (raw.get("y_um") if raw.get("y_um") is not None else raw.get("y")))
        if x_um is not None and y_um is not None and _is_finite_num(x_um) and _is_finite_num(y_um):
            out["xUm"] = x_um
            out["yUm"] = y_um
        if "netName" not in out and ("xUm" not in out or "yUm" not in out):
            return None
        r_um = _coerce_num(raw.get("radiusUm") if raw.get("radiusUm") is not None else (raw.get("radius_um") if raw.get("radius_um") is not None else raw.get("radius")))
        if r_um is not None and _is_finite_num(r_um) and r_um > 0:
            out["radiusUm"] = min(50.0, float(r_um))
        raw_layers = raw.get("layers")
        if isinstance(raw_layers, list):
            cleaned_layers = [s for s in (_clean_str(item, 40) for item in raw_layers[:64]) if s]
            if cleaned_layers:
                out["layers"] = cleaned_layers
        return out
    if qtype == "query.flylines":
        raw_targets = raw.get("targets")
        if isinstance(raw_targets, list):
            ts = [s for s in (_clean_str(item, 512) for item in raw_targets[:200]) if s]
            if ts:
                out["targets"] = ts
        if raw.get("mode") in ("through_combi", "direct_1hop", "multi_hop"):
            out["mode"] = raw["mode"]
        if raw.get("direction") in ("both", "fanin", "fanout"):
            out["direction"] = raw["direction"]
        mfo = _coerce_num(raw.get("maxFanout") if raw.get("maxFanout") is not None else raw.get("max_fanout"))
        if mfo is not None and _is_finite_num(mfo):
            out["maxFanout"] = max(1, min(8192, int(round(mfo))))
        mdp = _coerce_num(raw.get("maxDepth") if raw.get("maxDepth") is not None else raw.get("max_depth"))
        if mdp is not None and _is_finite_num(mdp):
            out["maxDepth"] = max(1, min(32, int(round(mdp))))
        bbm = _coerce_bool(raw.get("bundleByModule") if raw.get("bundleByModule") is not None else raw.get("bundle_by_module"))
        if bbm is not None:
            out["bundleByModule"] = bbm
        mdist = _coerce_num(raw.get("minDistanceUm") if raw.get("minDistanceUm") is not None else raw.get("min_distance_um"))
        if mdist is not None and _is_finite_num(mdist):
            out["minDistanceUm"] = max(0.0, float(mdist))
        return out
    if qtype == "query.schematic_cone":
        tgt = _clean_str(raw.get("target"), 500)
        if tgt:
            out["target"] = tgt
        if raw.get("direction") in ("both", "fanin", "fanout"):
            out["direction"] = raw["direction"]
        dep = _coerce_num(raw.get("depth"))
        if dep is not None and _is_finite_num(dep):
            out["depth"] = max(0, min(12, int(round(dep))))
        cb = _coerce_bool(raw.get("collapseBuffers") if raw.get("collapseBuffers") is not None else raw.get("collapse_buffers"))
        if cb is not None:
            out["collapseBuffers"] = cb
        sas = _coerce_bool(raw.get("stopAtSeq") if raw.get("stopAtSeq") is not None else raw.get("stop_at_seq"))
        if sas is not None:
            out["stopAtSeq"] = sas
        return out
    if qtype == "query.route_matched_pins":
        dir_raw = _clean_str(raw.get("direction"), 40)
        if dir_raw:
            dv = _PIN_DIR_ALIASES.get(dir_raw.lower())
            if dv:
                out["direction"] = dv
        return out
    if qtype == "query.pt_paths":
        return out
    if qtype == "query.ppa_deltas":
        if _clean_str(raw.get("pattern"), 160):
            out["pattern"] = _clean_str(raw.get("pattern"), 160)
        if raw.get("metric") in ("power", "area"):
            out["metric"] = raw["metric"]
        return out
    if qtype == "query.ppa_triage":
        if raw.get("verdict") in ("all", "unexpected", "needs_review", "expected", "minor"):
            out["verdict"] = raw["verdict"]
        return out
    if qtype == "query.ppa_tracking":
        return out
    if qtype == "query.review_items":
        if raw.get("section") in ("all", "pins", "ahb", "datapaths", "verdicts", "blockages"):
            out["section"] = raw["section"]
        return out
    if qtype == "query.datapath_flow":
        ie = _coerce_bool(raw.get("includeEdges"))
        if ie is not None:
            out["includeEdges"] = ie
        od = _coerce_bool(raw.get("onlyDetours"))
        if od is not None:
            out["onlyDetours"] = od
        return out
    if qtype == "query.workspace_catalog":
        if raw.get("section") in ("all", "projects", "presets", "uploads"):
            out["section"] = raw["section"]
        return out
    for sk in ("pattern", "master", "kind", "bistGroup", "parentPath", "clock", "status", "sortBy", "itemQuery"):
        sv = _clean_str(raw.get(sk), 200)
        if sv:
            out[sk] = sv
    if qtype == "query.macros":
        if isinstance(out.get("kind"), str) and out["kind"].lower().replace("-", "_").replace(" ", "") in ("ip", "hard_ip", "hardip"):
            out["kind"] = "macro"
        side_raw = _clean_str(raw.get("side") or raw.get("region"), 40)
        if side_raw:
            ms = _spatial_side_map.get(side_raw.lower().replace("-", "_").replace(" ", ""))
            if ms in ALLOWED_SPATIAL_SIDES:
                out["side"] = ms
        bbox = _clean_bbox(raw.get("bbox"))
        if bbox is not None:
            out["bbox"] = bbox
    if qtype == "query.auto_place_golden_pool":
        pf = _clean_str(raw.get("projectFilter") or raw.get("project_filter"), 120)
        if pf:
            out["projectFilter"] = pf
        return out
    md = _coerce_num(raw.get("maxDepth"))
    if md is not None:
        out["maxDepth"] = max(1, min(64, int(md)))
    return out


def _sanitize_clarification(raw: Any, fallback_reply: str, workspace_mode: str = "review") -> dict[str, Any]:
    obj = raw if isinstance(raw, dict) else {}
    question = _clean_str(obj.get("question"), 400) or fallback_reply or "세부 대상을 선택해 주세요."
    reason = obj.get("reason")
    if reason not in ("ambiguous_target", "missing_parameter", "confirm_scope"):
        reason = "ambiguous_target"
    options = []
    raw_opts = obj.get("options") if isinstance(obj.get("options"), list) else []
    for item in raw_opts[:6]:
        if isinstance(item, str) and item.strip():
            options.append({"label": item.strip()[:120], "value": item.strip()[:400]})
            continue
        if not isinstance(item, dict):
            continue
        label = _clean_str(item.get("label"), 120)
        val = _clean_str(item.get("value"), 400) or label
        if not label or not val:
            continue
        opt: dict[str, Any] = {"label": label, "value": val}
        if "action" in item:
            act = _sanitize_top_action(item["action"]) if workspace_mode == "top_planner" else _sanitize_action(item["action"])
            if act is not None:
                opt["action"] = act
        options.append(opt)
    return {
        "question": question,
        "reason": reason,
        "options": options,
        "allow_free_text": bool(obj.get("allow_free_text", True)),
    }


def _sanitize_unsupported(raw: Any, fallback_reply: str) -> dict[str, Any]:
    obj = raw if isinstance(raw, dict) else {}
    reason_code = obj.get("reason_code")
    if reason_code not in ALLOWED_UNSUPPORTED_REASONS:
        reason_code = "capability_not_supported"
    missing = _clean_str(obj.get("missing_requirement"), 400) or fallback_reply or "현재 뷰어에서 지원하지 않는 작업입니다."
    alternatives = []
    raw_alts = obj.get("alternatives") if isinstance(obj.get("alternatives"), list) else []
    for item in raw_alts[:4]:
        if not isinstance(item, dict):
            continue
        label = _clean_str(item.get("label"), 120)
        prompt = _clean_str(item.get("prompt"), 400)
        if label and prompt:
            alternatives.append({"label": label, "prompt": prompt})
    return {
        "reason_code": reason_code,
        "missing_requirement": missing,
        "alternatives": alternatives,
    }


def _apply_capability_guard(plan: dict[str, Any], context_digest: dict[str, Any]) -> dict[str, Any]:
    """Deterministically block hallucinated Review actions that lack loaded packs or write permission."""
    if plan.get("mode") != "execute" or not plan.get("actions"):
        return plan
    avail = context_digest.get("available_data") if isinstance(context_digest.get("available_data"), dict) else {}
    scope = context_digest.get("scope") if isinstance(context_digest.get("scope"), dict) else {}
    workspace = context_digest.get("workspace") if isinstance(context_digest.get("workspace"), dict) else {}

    has_cts = avail.get("has_cts_pack")
    has_scan = avail.get("has_scan_pack")
    has_routing = avail.get("has_routing_pack")
    has_pins = avail.get("has_pin_pack")
    has_pmk = avail.get("has_pmk_pack")
    has_net_routes = avail.get("has_net_route_pack")
    has_connectivity = avail.get("has_connectivity_pack")
    has_compare = avail.get("has_compare_scene")
    can_write = scope.get("can_write")
    siblings = workspace.get("sibling_steps") if isinstance(workspace.get("sibling_steps"), list) else []

    for act in plan["actions"]:
        atype = act.get("type")
        if has_cts is False and atype in {"cts.focus_sink", "cts.open_tab", "cts.open_tree_split"}:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 CTS 팩(DAFPCTS1)이 로드되지 않아 CTS 분석을 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "CTS 팩(DAFPCTS1)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                        {"label": "모듈 전체 색칠", "prompt": "모듈 전체 색칠해줘"},
                    ],
                },
            }
        if has_cts is False and atype == "cts.set_state" and act.get("enabled") is not False:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 CTS 팩(DAFPCTS1)이 없어 CTS 오버레이를 켤 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "CTS 팩(DAFPCTS1)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                    ],
                },
            }
        if has_scan is False and atype in {"scan.focus_occ_cluster", "scan.focus_chain", "scan.open_tab"}:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 Scan 팩(DAFPSCAN)이 로드되지 않아 Scan/OCC 분석을 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "Scan 팩(DAFPSCAN)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                    ],
                },
            }
        if has_scan is False and atype == "scan.set_state" and act.get("enabled") is not False:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 Scan 팩(DAFPSCAN)이 없어 Scan 오버레이를 켤 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "Scan 팩(DAFPSCAN)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                    ],
                },
            }
        if has_routing is False and atype == "heatmap.set" and act.get("mode") == "routing_density":
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 Routing 팩(DAFPRTG1)이 없어 Routing Congestion 히트맵을 표시할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "Routing 팩(DAFPRTG1)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                        {"label": "LVT 40%+ 히트맵 보기", "prompt": "LVT 히트맵 켜고 40% 이상만 보여줘"},
                    ],
                },
            }
        if has_pins is False and atype == "pins.set_state" and act.get("enabled") is not False:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 물리 핀 팩(DAFPPIN1)이 없어 물리 핀 오버레이를 켤 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "물리 핀 팩(DAFPPIN1)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "IO Pin 레이어 켜기", "prompt": "IO 핀 레이어 켜줘"},
                    ],
                },
            }
        if has_pmk is False and atype == "pmk.set_state" and act.get("enabled") is not False:
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 PMK 셀 팩(DAFPPMK1)이 없어 PMK 오버레이를 켤 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "PMK 셀 팩(DAFPPMK1)이 없거나 분류된 PMK 셀이 0개입니다.",
                    "alternatives": [
                        {"label": "Cell Density 히트맵 보기", "prompt": "Cell Density 히트맵 켜줘"},
                    ],
                },
            }
        if has_net_routes is False and (
            (atype == "routes.set_state" and act.get("enabled") is not False)
            or atype in {"routes.search", "routes.focus_pin"}
        ):
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 Net Routes 팩(DAFPNET1)이 없어 배선 오버레이/검색을 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "Net Routes 팩(DAFPNET1)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "Routing 혼잡도 히트맵 보기", "prompt": "Routing 혼잡도 히트맵 켜줘"},
                    ],
                },
            }
        if has_connectivity is False and (
            (atype == "flyline.set_state" and act.get("enabled") is not False and not act.get("clear"))
            or (atype == "sandbox.auto_place" and act.get("flyline") and act["flyline"].get("basis") != "diagram")
            or (atype == "datapath.import_mermaid" and act.get("operation") == "extract")
            or atype == "schematic.open_split"
            or (atype == "schematic.trace" and not act.get("clear"))
            or (atype == "split.set_pane_view" and act.get("viewMode") == "schematic")
        ):
            return {
                "mode": "unsupported",
                "reply": "현재 버전에 Netlist 팩(DAFPNETL)이 없어 Data Flyline / Schematic Trace / Flyline 기준 배치를 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "통합 Netlist 팩(DAFPNETL)이 현재 버전에 업로드되지 않았습니다.",
                    "alternatives": [
                        {"label": "모듈 전체 색칠", "prompt": "모듈 전체 색칠해줘"},
                    ],
                },
            }
        if (
            has_compare is False
            and len(siblings) <= 1
            and atype == "heatmap.set_delta"
            and act.get("enabled") is True
            and not act.get("compareStep")
            and not act.get("compareFpId")
        ):
            return {
                "mode": "unsupported",
                "reply": "비교할 이전 스텝 또는 다른 Floorplan 버전이 없어 밀도 차이(Δ) 비교를 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "비교 가능한 다른 스텝/버전이 없습니다.",
                    "alternatives": [
                        {"label": "현재 Cell Density 보기", "prompt": "Cell Density 히트맵 켜줘"},
                    ],
                },
            }
        if can_write is False and atype in {"review.save", "proposal.save", "auto_place.run", "auto_place.save_decision", "auto_place.register_golden", "auto_place.build_playbook_loo", "heatmap.save_target_lvt", "checklist.save_template", "scope.set_top_block"}:
            return {
                "mode": "unsupported",
                "reply": "현재 계정은 읽기 전용 권한이므로 리뷰·제안·Target LVT·체크리스트 템플릿·TOP 블록 지정을 DB에 저장할 수 없습니다.",
                "unsupported": {
                    "reason_code": "permission_denied",
                    "missing_requirement": "현재 프로젝트/블록의 쓰기 권한(can_write)이 없습니다.",
                    "alternatives": [
                        {"label": "현재 화면 스냅샷 캡처", "prompt": "화면 스냅샷 캡처해줘"},
                    ],
                },
            }

    return plan


def _apply_top_capability_guard(plan: dict[str, Any], context_digest: dict[str, Any]) -> dict[str, Any]:
    """Deterministically block TOP actions that lack write permission or a base TOP DEF."""
    if plan.get("mode") != "execute" or not plan.get("actions"):
        return plan
    scope = context_digest.get("scope") if isinstance(context_digest.get("scope"), dict) else {}
    can_write = scope.get("can_write")
    has_base_def = scope.get("has_base_def")

    for act in plan["actions"]:
        atype = act.get("type")
        if can_write is False and atype in {"top.save_plan", "top.delete_plan"}:
            return {
                "mode": "unsupported",
                "reply": "현재 계정은 읽기 전용 권한이므로 TOP 계획을 DB에 저장하거나 삭제할 수 없습니다.",
                "unsupported": {
                    "reason_code": "permission_denied",
                    "missing_requirement": "현재 프로젝트의 쓰기 권한(can_write)이 없습니다.",
                    "alternatives": [
                        {"label": "현재 TOP 계획 진단", "prompt": "현재 TOP 계획 전체 진단해줘"},
                    ],
                },
            }
        if has_base_def is False and atype == "top.reset_from_base_def":
            return {
                "mode": "unsupported",
                "reply": "기준 TOP DEF 버전이 로드되지 않아 DEF 기준 초기화를 실행할 수 없습니다.",
                "unsupported": {
                    "reason_code": "data_not_loaded",
                    "missing_requirement": "현재 워크스페이스에 기준 TOP DEF(baseScene)가 없습니다.",
                    "alternatives": [
                        {"label": "새 백지 계획 만들기", "prompt": "3000x2400 백지 TOP 계획 새로 만들어줘"},
                    ],
                },
            }
    return plan


def _extract_fallback_reply_text(obj: dict[str, Any]) -> str:
    for v in obj.values():
        if isinstance(v, str) and v.strip():
            return v.strip()[:1200]
    try:
        return json.dumps(obj, ensure_ascii=False)[:1200]
    except Exception:
        return "AI 응답 형식이 표준과 달라 텍스트 안내로 표시합니다."


def validate_and_guard_plan(
    raw_value: Any,
    context_digest: dict[str, Any],
    *,
    hop: int = 0,
    workspace_mode: str = "review",
    graceful: bool = False,
) -> dict[str, Any]:
    """Validate and normalize model JSON reply into a safe plan envelope."""
    if not isinstance(raw_value, dict):
        if graceful:
            return {
                "mode": "reply",
                "reply": str(raw_value)[:1200] if raw_value is not None else "AI 응답을 해석할 수 없었습니다.",
                "warnings": ["AI 모델이 표준 JSON 객체 대신 비정형 값을 반환해 텍스트로 표시했습니다."],
            }
        raise ReviewError("INVALID_AI_RESPONSE", "Floorplan AI must return a JSON object")

    raw_value, _repaired = _normalize_weak_model_envelope(raw_value, workspace_mode)

    mode = raw_value.get("mode")
    if mode not in ALLOWED_MODES:
        if graceful:
            return {
                "mode": "reply",
                "reply": _clean_str(raw_value.get("reply"), 2000) or _extract_fallback_reply_text(raw_value),
                "warnings": ["AI 응답에 유효한 mode 필드가 없어 안내 문구로 전환했습니다."],
            }
        raise ReviewError("INVALID_AI_RESPONSE", "Floorplan AI returned an unsupported mode")

    reply = _clean_str(raw_value.get("reply"), 2000) or ""
    warnings: list[str] = []
    if isinstance(raw_value.get("warnings"), list):
        warnings = [w for w in (_clean_str(x, 300) for x in raw_value["warnings"][:8]) if w]

    if mode == "query":
        if hop >= MAX_HOPS - 1:
            return {
                "mode": "clarify",
                "reply": reply or "조회 단계가 한도에 도달했습니다. 원하시는 대상이나 조건을 조금 더 구체적으로 알려주세요.",
                "clarification": {
                    "question": "조작하려는 정확한 대상을 알려주세요.",
                    "reason": "ambiguous_target",
                    "options": [],
                    "allow_free_text": True,
                },
                **({"warnings": warnings} if warnings else {}),
            }
        raw_queries = raw_value.get("queries")
        if not isinstance(raw_queries, list) or not raw_queries:
            if graceful:
                return {
                    "mode": "clarify",
                    "reply": reply or "AI가 조회 대상을 지정하지 못했습니다. 대상 이름을 포함해 다시 요청해 주세요.",
                    "clarification": {
                        "question": "조회하거나 조작할 대상을 조금 더 구체적으로 알려주세요.",
                        "reason": "ambiguous_target",
                        "options": [],
                        "allow_free_text": True,
                    },
                    "warnings": [*warnings, "AI 모델이 빈 조회 목록을 반환해 역질문으로 전환했습니다."],
                }
            raise ReviewError("INVALID_AI_RESPONSE", "query mode requires at least one query")
        queries = [
            q
            for q in (_sanitize_query(item, workspace_mode) for item in raw_queries[:MAX_QUERIES_PER_PLAN])
            if q is not None
        ]
        if not queries:
            if graceful:
                return {
                    "mode": "clarify",
                    "reply": reply or "AI가 지원되지 않는 조회 형식을 반환했습니다. 원하시는 작업을 조금 더 구체적으로 알려주세요.",
                    "clarification": {
                        "question": "어떤 항목을 확인하거나 실행할까요?",
                        "reason": "ambiguous_target",
                        "options": [],
                        "allow_free_text": True,
                    },
                    "warnings": [*warnings, "지원되지 않는 로컬 조회 요청을 안전상 제외했습니다."],
                }
            raise ReviewError("INVALID_AI_RESPONSE", "No valid floorplan queries in AI response")
        return {
            "mode": "query",
            "reply": reply or f"로컬 도면 데이터 조회 {len(queries)}건을 수행합니다.",
            "queries": queries,
            **({"warnings": warnings} if warnings else {}),
        }

    if mode == "execute":
        raw_actions = raw_value.get("actions")
        if not isinstance(raw_actions, list) or not raw_actions:
            if graceful:
                return {
                    "mode": "reply",
                    "reply": reply or "실행할 뷰어 액션이 지정되지 않았습니다. 원하는 작업을 구체적으로 입력해 주세요.",
                    "warnings": [*warnings, "AI 모델이 빈 actions 배열을 반환해 안내 모드로 전환했습니다."],
                }
            raise ReviewError("INVALID_AI_RESPONSE", "execute mode requires at least one action")
        actions: list[dict[str, Any]] = []
        dropped = 0
        dropped_names: list[str] = []
        sanitizer = _sanitize_top_action if workspace_mode == "top_planner" else _sanitize_action
        for item in raw_actions[:MAX_ACTIONS_PER_PLAN]:
            sanitized = sanitizer(item)
            if sanitized is not None:
                actions.append(sanitized)
            else:
                dropped += 1
                if isinstance(item, dict):
                    raw_t = _clean_str(item.get("type") or item.get("action") or item.get("name"), 64)
                    if raw_t and len(dropped_names) < 4:
                        dropped_names.append(raw_t)
        if not actions:
            if graceful:
                hint = f" ({', '.join(dropped_names)})" if dropped_names else ""
                return {
                    "mode": "clarify",
                    "reply": reply or f"AI 모델이 현재 뷰어에서 지원하지 않는 액션 형식{hint}을 반환해 실행을 중단했습니다.",
                    "clarification": {
                        "question": "원하시는 명령을 구체적으로 다시 입력하시거나 로컬 모드로 실행해 주세요.",
                        "reason": "ambiguous_target",
                        "options": [],
                        "allow_free_text": True,
                    },
                    "warnings": [*warnings, f"지원되지 않는 액션 {dropped}건{hint}을 안전상 차단했습니다."],
                }
            raise ReviewError("INVALID_AI_RESPONSE", "No valid floorplan actions in AI response")
        if dropped > 0:
            warnings.append(f"지원되지 않거나 형식이 잘못된 액션 {dropped}건은 안전상 제외했습니다.")
        plan: dict[str, Any] = {
            "mode": "execute",
            "reply": reply or f"뷰어 액션 {len(actions)}건을 실행합니다.",
            "actions": actions,
            **({"warnings": warnings} if warnings else {}),
        }
        return (
            _apply_top_capability_guard(plan, context_digest)
            if workspace_mode == "top_planner"
            else _apply_capability_guard(plan, context_digest)
        )

    if mode == "clarify":
        clar = _sanitize_clarification(raw_value.get("clarification"), reply, workspace_mode)
        return {
            "mode": "clarify",
            "reply": reply or clar["question"],
            "clarification": clar,
            **({"warnings": warnings} if warnings else {}),
        }

    if mode == "unsupported":
        unsup = _sanitize_unsupported(raw_value.get("unsupported"), reply)
        return {
            "mode": "unsupported",
            "reply": reply or unsup["missing_requirement"],
            "unsupported": unsup,
            **({"warnings": warnings} if warnings else {}),
        }

    return {
        "mode": "reply",
        "reply": reply or "안내할 내용이 없습니다.",
        **({"warnings": warnings} if warnings else {}),
    }
