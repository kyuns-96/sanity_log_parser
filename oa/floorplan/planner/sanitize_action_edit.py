"""Strict schema sanitizers for Category B Floorplan Review actions (Bounds/Blockages/Sandbox/Review)."""
from __future__ import annotations

from typing import Any

from .catalog import (
    ALLOWED_ALIGN_EDGES,
    ALLOWED_AUTO_PLACE_EDGES,
    ALLOWED_AUTO_PLACE_FLYLINE_BASES,
    ALLOWED_AUTO_PLACE_FLYLINE_DIRECTIONS,
    ALLOWED_AUTO_PLACE_OPTIMIZE_FOR,
    ALLOWED_AUTO_PLACE_SCOPES,
    ALLOWED_AUTO_PLACE_STRATEGIES,
    ALLOWED_BLOCKAGE_KINDS,
    ALLOWED_FLOW_STEP_MODES,
    ALLOWED_FLOW_STEP_NAV,
    ALLOWED_FLOW_STEP_UNITS,
    ALLOWED_FLOW_VIEWS,
    ALLOWED_MACRO_HIGHLIGHT_KINDS,
    ALLOWED_MERMAID_OPERATIONS,
    ALLOWED_ORIENTS,
    ALLOWED_OVERALL_VERDICTS,
    ALLOWED_PACK_CORNERS,
    ALLOWED_PACK_FLOWS,
    ALLOWED_PACK_SORTS,
    ALLOWED_SPATIAL_SIDES,
    ALLOWED_UNPLACE_SIDES,
    ALLOWED_VERDICTS,
)
from .lenient_json import (
    _clean_bbox,
    _clean_str,
    _coerce_bool,
    _coerce_num,
)
from .sanitize_action_view import (
    ActionHandler,
    _SPATIAL_SIDE_MAP,
    _init_action_out,
    _sanitize_enabled_only,
    _sanitize_generic_fields,
)

_MACRO_KIND_MAP: dict[str, str] = {
    "all": "all", "전체": "all", "모두": "all",
    "sram": "sram", "srams": "sram", "memory": "sram", "mem": "sram", "메모리": "sram",
    "ip": "macro", "hard_ip": "macro", "hardip": "macro", "하드ip": "macro",
    "macro": "macro", "macros": "macro", "hard_macro": "macro", "hardmacro": "macro", "매크로": "macro", "하드매크로": "macro",
    "non_sram": "non_sram", "nonsram": "non_sram", "non-sram": "non_sram",
}

_BLOCKAGE_KIND_MAP: dict[str, str] = {
    "hard": "blockage", "hard_blockage": "blockage", "blockage": "blockage",
    "soft": "soft_blockage", "soft_blockage": "soft_blockage",
    "partial": "partial_blockage", "partial_blockage": "partial_blockage",
}


def _sanitize_bound_add_from_tcl(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tcl = _clean_str(raw.get("tcl"), 16000)
    if not tcl:
        return None
    out["tcl"] = tcl
    if raw.get("tool") in ("auto", "fusion_compiler", "innovus"):
        out["tool"] = raw["tool"]
    return out


def _sanitize_bound_add_box(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_bound_update(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_bound_set_options(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    for bk in ("drawMode", "drawFfOnly"):
        bv = _coerce_bool(raw.get(bk))
        if bv is not None:
            out[bk] = bv
    if raw.get("preferredTool") in ("fusion_compiler", "innovus"):
        out["preferredTool"] = raw["preferredTool"]
    return out if len(out) > (2 if "pane" in out else 1) else None


def _sanitize_blockage_add(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    bbox = _clean_bbox(raw.get("bbox"))
    if bbox is None:
        return None
    out["bbox"] = bbox
    if _clean_str(raw.get("name"), 80):
        out["name"] = _clean_str(raw.get("name"), 80)
    kind_raw = str(raw.get("kind") or "").strip().lower()
    mk = _BLOCKAGE_KIND_MAP.get(kind_raw)
    if mk in ALLOWED_BLOCKAGE_KINDS:
        out["kind"] = mk
    mdp = _coerce_num(raw.get("maxDensityPct"))
    if mdp is not None:
        out["maxDensityPct"] = max(1, min(99, round(mdp)))
    if isinstance(raw.get("note"), str):
        out["note"] = raw["note"][:500]
    return out


def _sanitize_blockage_update(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    tgt = _clean_str(raw.get("target") or raw.get("nameOrId") or raw.get("id"), 120)
    if not tgt:
        return None
    out["target"] = tgt
    if _clean_str(raw.get("name"), 80):
        out["name"] = _clean_str(raw.get("name"), 80)
    kind_raw = str(raw.get("kind") or "").strip().lower()
    mk = _BLOCKAGE_KIND_MAP.get(kind_raw)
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


def _sanitize_blockage_target_op(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    action_type = out["type"]
    blk_kind = None
    if action_type in {"blockage.remove", "blockage.restore"}:
        k_raw = str(raw.get("kind") or "").strip().lower()
        if k_raw in _BLOCKAGE_KIND_MAP:
            blk_kind = _BLOCKAGE_KIND_MAP[k_raw]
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


def _sanitize_blockage_set_draw_mode(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("kind") is None:
        out["kind"] = None
        return out
    kind_raw = str(raw.get("kind") or "").strip().lower()
    kind_map: dict[str, str | None] = {
        **_BLOCKAGE_KIND_MAP,
        "off": None,
        "none": None,
    }
    if kind_raw not in kind_map:
        return None
    out["kind"] = kind_map[kind_raw]
    return out


def _sanitize_sandbox_swap(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_sandbox_align(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("edge") not in ALLOWED_ALIGN_EDGES:
        return None
    out["edge"] = raw["edge"]
    if isinstance(raw.get("targets"), list):
        ts = [s for s in (_clean_str(t, 240) for t in raw["targets"][:60]) if s]
        if ts:
            out["targets"] = ts
    return out


def _sanitize_sandbox_pack_grid(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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
    rb = _coerce_bool(raw.get("respectBlockages"))
    if rb is not None:
        out["respectBlockages"] = rb
    return out


def _sanitize_sandbox_unplace(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_sandbox_auto_place(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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
    rb = _coerce_bool(raw.get("respectBlockages"))
    if rb is not None:
        out["respectBlockages"] = rb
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


def _sanitize_sandbox_orient(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_sandbox_set_halo(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_sandbox_set_snap(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_sandbox_history(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("direction") not in ("undo", "redo"):
        return None
    out["direction"] = raw["direction"]
    return out


def _sanitize_sandbox_export_tcl(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_auto_place_run(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    mode_raw = str(raw.get("mode") or "").strip().lower()
    if mode_raw in ("top_partition", "macro_place", "clean_slate_re_floorplan"):
        out["mode"] = mode_raw
    for bk in (
        "ignoreExistingCells",
        "pdnSnap",
        "respectBlockages",
        "enableGwtw",
        "applyBest",
        "forbidSramRot90",
        "forbidAnalogOrientChange",
        "useGoldenPool",
    ):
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
    vcid = _clean_str(raw.get("vlmConnectionId"), 120)
    if vcid:
        out["vlmConnectionId"] = vcid
    vmid = _clean_str(raw.get("vlmModelId"), 160)
    if vmid:
        out["vlmModelId"] = vmid
    ipm = str(raw.get("imagePackingMode") or "").strip().lower()
    if ipm in ("auto", "multi", "composite"):
        out["imagePackingMode"] = ipm
    lr = _coerce_num(raw.get("llmRounds"))
    if lr is not None:
        out["llmRounds"] = max(1, min(3, int(lr)))
    gpf = _clean_str(raw.get("goldenProjectFilter"), 120)
    if gpf:
        out["goldenProjectFilter"] = gpf
    return out


def _sanitize_auto_place_select_candidate(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_auto_place_toggle_drc_overlay(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    en = _coerce_bool(raw.get("enabled"))
    od = _coerce_bool(raw.get("openDock"))
    if en is not None:
        out["enabled"] = en
    if od is not None:
        out["openDock"] = od
    return out


def _sanitize_auto_place_save_decision(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_auto_place_register_golden(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    reg = _coerce_bool(raw.get("registered"))
    if reg is not None:
        out["registered"] = reg
    if isinstance(raw.get("note"), str):
        out["note"] = raw["note"][:1000]
    return out


def _sanitize_auto_place_build_playbook_loo(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    pf = _clean_str(raw.get("projectFilter"), 120)
    if pf:
        out["projectFilter"] = pf
    vcid = _clean_str(raw.get("vlmConnectionId"), 120)
    if vcid:
        out["vlmConnectionId"] = vcid
    vmid = _clean_str(raw.get("vlmModelId"), 160)
    if vmid:
        out["vlmModelId"] = vmid
    ipm = str(raw.get("imagePackingMode") or "").strip().lower()
    if ipm in ("auto", "multi", "composite"):
        out["imagePackingMode"] = ipm
    lr = _coerce_num(raw.get("llmRounds"))
    if lr is not None:
        out["llmRounds"] = max(1, min(3, int(lr)))
    fsr = _coerce_bool(raw.get("forbidSramRot90"))
    if fsr is not None:
        out["forbidSramRot90"] = fsr
    return out


def _sanitize_review_select_step(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_checklist_item_view(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    action_type = out["type"]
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


def _sanitize_checklist_add_custom_view(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if _clean_str(raw.get("caption"), 120):
        out["caption"] = _clean_str(raw.get("caption"), 120)
    return out


def _sanitize_checklist_open_or_remove_custom_view(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    vi = _coerce_num(raw.get("viewIndex"))
    if vi is not None:
        out["viewIndex"] = max(1, int(vi))
    if _clean_str(raw.get("viewId"), 80):
        out["viewId"] = _clean_str(raw.get("viewId"), 80)
    if _clean_str(raw.get("caption"), 160):
        out["caption"] = _clean_str(raw.get("caption"), 160)
    return out


def _sanitize_checklist_rename_custom_view(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_checklist_save_template(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_review_manage_pin(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_review_set_verdict(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_review_set_summary(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    if raw.get("overallVerdict") in ALLOWED_OVERALL_VERDICTS:
        out["overallVerdict"] = raw["overallVerdict"]
    if isinstance(raw.get("summaryNote"), str):
        out["summaryNote"] = raw["summaryNote"][:3000]
    return out if ("overallVerdict" in out or "summaryNote" in out) else None


def _sanitize_ahb_manage(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_datapath_manage(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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


def _sanitize_flow_step_fields(raw: dict[str, Any], out: dict[str, Any]) -> bool:
    added = False
    if raw.get("flowStepMode") in ALLOWED_FLOW_STEP_MODES:
        out["flowStepMode"] = raw["flowStepMode"]
        added = True
    if raw.get("flowStepUnit") in ALLOWED_FLOW_STEP_UNITS:
        out["flowStepUnit"] = raw["flowStepUnit"]
        added = True
    fs = raw.get("flowStep")
    if isinstance(fs, str) and fs in ALLOWED_FLOW_STEP_NAV:
        out["flowStep"] = fs
        added = True
    else:
        fs_num = _coerce_num(fs)
        if fs_num is not None and fs_num >= 1:
            out["flowStep"] = min(1000, int(fs_num))
            added = True
    return added


def _sanitize_datapath_import_mermaid(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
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
        if raw.get("flowView") in ALLOWED_FLOW_VIEWS:
            out["flowView"] = raw["flowView"]
        _sanitize_flow_step_fields(raw, out)
    elif op == "extract":
        if raw.get("flowView") in ALLOWED_FLOW_VIEWS:
            out["flowView"] = raw["flowView"]
        _sanitize_flow_step_fields(raw, out)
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
    elif op == "set_view":
        if raw.get("flowView") not in ALLOWED_FLOW_VIEWS:
            return None
        out["flowView"] = raw["flowView"]
        _sanitize_flow_step_fields(raw, out)
    elif op == "set_step":
        if not _sanitize_flow_step_fields(raw, out):
            return None
    return out


def _sanitize_proposal_save(raw: dict[str, Any]) -> dict[str, Any] | None:
    out = _init_action_out(raw)
    title = _clean_str(raw.get("title"), 120)
    if not title:
        return None
    out["title"] = title
    if isinstance(raw.get("note"), str):
        out["note"] = raw["note"][:1000]
    return out


EDIT_ACTION_HANDLERS: dict[str, ActionHandler] = {
    "bound.add_from_tcl": _sanitize_bound_add_from_tcl,
    "bound.add_box": _sanitize_bound_add_box,
    "bound.update": _sanitize_bound_update,
    "bound.set_options": _sanitize_bound_set_options,
    "bound.focus": _sanitize_generic_fields,
    "bound.toggle_violations": _sanitize_enabled_only,
    "bound.highlight_targets": _sanitize_generic_fields,
    "bound.remove": _sanitize_generic_fields,
    "blockage.add": _sanitize_blockage_add,
    "blockage.update": _sanitize_blockage_update,
    "blockage.remove": _sanitize_blockage_target_op,
    "blockage.restore": _sanitize_blockage_target_op,
    "blockage.focus": _sanitize_blockage_target_op,
    "blockage.set_draw_mode": _sanitize_blockage_set_draw_mode,
    "sandbox.select_macros": _sanitize_generic_fields,
    "sandbox.move": _sanitize_generic_fields,
    "sandbox.swap": _sanitize_sandbox_swap,
    "sandbox.align": _sanitize_sandbox_align,
    "sandbox.stack": _sanitize_generic_fields,
    "sandbox.pack_grid": _sanitize_sandbox_pack_grid,
    "sandbox.unplace": _sanitize_sandbox_unplace,
    "sandbox.auto_place": _sanitize_sandbox_auto_place,
    "sandbox.orient": _sanitize_sandbox_orient,
    "sandbox.toggle_lock": _sanitize_generic_fields,
    "sandbox.set_halo": _sanitize_sandbox_set_halo,
    "sandbox.set_snap": _sanitize_sandbox_set_snap,
    "sandbox.history": _sanitize_sandbox_history,
    "sandbox.export_tcl": _sanitize_sandbox_export_tcl,
    "sandbox.reset": _sanitize_generic_fields,
    "auto_place.run": _sanitize_auto_place_run,
    "auto_place.select_candidate": _sanitize_auto_place_select_candidate,
    "auto_place.toggle_drc_overlay": _sanitize_auto_place_toggle_drc_overlay,
    "auto_place.save_decision": _sanitize_auto_place_save_decision,
    "auto_place.register_golden": _sanitize_auto_place_register_golden,
    "auto_place.build_playbook_loo": _sanitize_auto_place_build_playbook_loo,
    "review.select_step": _sanitize_review_select_step,
    "checklist.open_view": _sanitize_checklist_item_view,
    "checklist.add_view": _sanitize_checklist_item_view,
    "checklist.rename_view": _sanitize_checklist_item_view,
    "checklist.remove_view": _sanitize_checklist_item_view,
    "checklist.reset_view": _sanitize_checklist_item_view,
    "checklist.add_custom_view": _sanitize_checklist_add_custom_view,
    "checklist.open_custom_view": _sanitize_checklist_open_or_remove_custom_view,
    "checklist.rename_custom_view": _sanitize_checklist_rename_custom_view,
    "checklist.remove_custom_view": _sanitize_checklist_open_or_remove_custom_view,
    "checklist.save_template": _sanitize_checklist_save_template,
    "review.add_pin": _sanitize_generic_fields,
    "review.manage_pin": _sanitize_review_manage_pin,
    "review.set_verdict": _sanitize_review_set_verdict,
    "review.set_summary": _sanitize_review_set_summary,
    "ahb.manage": _sanitize_ahb_manage,
    "datapath.manage": _sanitize_datapath_manage,
    "datapath.import_mermaid": _sanitize_datapath_import_mermaid,
    "review.save": _sanitize_generic_fields,
    "proposal.save": _sanitize_proposal_save,
    "confluence.open": _sanitize_generic_fields,
}
