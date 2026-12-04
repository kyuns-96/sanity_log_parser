"""Revisioned Floorplan checklist preset store in WS_CONFIG + payload sanitizers.

Zero-DDL persistence layered on existing immutable ``WS_CONFIG`` rows:
- Personal presets: owner-bound per ``user_id`` (``fpchk_u1.<hash>.<rev>``)
- Shared (org/team standard) presets: readable by all authenticated users,
  writable only by admins (``fpchk_org1.catalog.<rev>``). Shared presets always
  strip project-specific instance paths, AHB SRAM names, and camera/clock IDs so
  design identifiers never leak across project authorization boundaries.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import math
from typing import Any, Literal
from uuid import uuid4

from common.sanity_clustering import check
from common.sanity_common import ReviewError, canonical_json
from common.sanity_db import lock_key
from oa.sanity_ws_config import read_latest_revisioned_ws_config, write_revisioned_ws_config

PERSONAL_NAMESPACE = "oa-fp-checklist-presets-personal-v1"
SHARED_NAMESPACE = "oa-fp-checklist-presets-shared-v1"
PERSONAL_PREFIX = "fpchk_u1."
SHARED_PREFIX = "fpchk_org1.catalog."

VIEWER_PERSONAL_NAMESPACE = "oa-fp-viewer-presets-personal-v1"
VIEWER_SHARED_NAMESPACE = "oa-fp-viewer-presets-shared-v1"
VIEWER_PERSONAL_PREFIX = "fpview_u1."
VIEWER_SHARED_PREFIX = "fpview_org1.catalog."

MAX_PRESETS_PER_SCOPE = 40
MAX_VIEWER_PRESET_VIEWS = 12
MAX_PRESET_JSON_BYTES = 256 * 1024

ALLOWED_VIEWER_INSPECTOR_TABS = frozenset({"layout", "cts", "metrics"})
ALLOWED_VIEWER_CTS_PANEL_TABS = frozenset({"overview", "sinks", "tree"})

ALLOWED_LAYER_KEYS = frozenset({
    "density",
    "cellOutline",
    "halo",
    "bounds",
    "notches",
    "labels",
    "pins",
    "pinLabels",
    "datapaths",
    "reviewPins",
    "diffOverlay",
})
ALLOWED_COLOR_BY = frozenset({"kind", "bist", "memgroup"})
ALLOWED_CELL_LABEL_MODES = frozenset({"auto", "number", "focus", "off"})
ALLOWED_CTS_COLOR_BY = frozenset({"depth", "latency", "skew", "slew", "clock", "bound"})
ALLOWED_CTS_ROUTE_COLOR_BY = frozenset({"metal", "depth", "clock", "trunk_leaf"})
ALLOWED_RULE_TARGETS = frozenset({"instance", "macro", "both"})
ALLOWED_DENSITY_MAPS = frozenset({"off", "cell_fc", "vt_ratio", "drive_strength", "routing_density"})
_LEGACY_VT_DENSITY_MAPS = frozenset({"vt_lvt", "vt_rvt", "vt_hvt"})


def _safe_str(val: Any, max_len: int, default: str = "") -> str:
    if not isinstance(val, str):
        return default
    return val.strip()[:max_len]


def _safe_float(val: Any, default: float, lo: float, hi: float) -> float:
    try:
        f = float(val)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return max(lo, min(hi, f))


def _safe_int_or_none(val: Any, lo: int, hi: int) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(val)
    except (TypeError, ValueError):
        return None
    return n if lo <= n <= hi else None


def sanitize_template_items(raw: Any) -> list[dict[str, Any]]:
    """Sanitize a checklist template item list (max 50 items, preserving custom IDs)."""
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in raw:
        if len(out) >= 50 or not isinstance(entry, dict):
            continue
        item_id = _safe_str(entry.get("id"), 80)
        title = _safe_str(entry.get("title"), 200)
        if not item_id or not title or item_id in seen:
            continue
        seen.add(item_id)
        out.append({
            "id": item_id,
            "title": title,
            "description": _safe_str(entry.get("description"), 600),
            "active": bool(entry.get("active", True)),
        })
    return out


def sanitize_group_rules(raw: Any, *, strip_design_specific: bool = False) -> list[dict[str, Any]]:
    """Sanitize Data Chain group rules (patterns preserved; concrete paths dropped in shared presets)."""
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, entry in enumerate(raw):
        if len(out) >= 30 or not isinstance(entry, dict):
            continue
        gid = _safe_str(entry.get("groupId"), 80) or f"grp-{idx + 1}"
        if gid in seen_ids:
            continue
        seen_ids.add(gid)
        gname = _safe_str(entry.get("groupName"), 80) or f"Chain {idx + 1}"
        color = _safe_str(entry.get("color"), 24) or "#2f7ed8"
        raw_patterns = entry.get("patterns")
        patterns: list[str] = []
        if isinstance(raw_patterns, list):
            seen_pat: set[str] = set()
            for p in raw_patterns:
                ps = _safe_str(p, 160)
                if ps and ps not in seen_pat and len(patterns) < 20:
                    seen_pat.add(ps)
                    patterns.append(ps)
        target_raw = entry.get("target")
        target = target_raw if target_raw in ALLOWED_RULE_TARGETS else "both"
        order = _safe_int_or_none(entry.get("order"), 0, 999)
        rule: dict[str, Any] = {
            "groupId": gid,
            "groupName": gname,
            "color": color,
            "order": idx if order is None else order,
            "patterns": patterns,
            "target": target,
        }
        if not strip_design_specific and isinstance(entry.get("paths"), list):
            paths: list[dict[str, Any]] = []
            for item in entry["paths"]:
                if len(paths) >= 200 or not isinstance(item, dict):
                    continue
                p_str = _safe_str(item.get("path"), 512)
                if p_str:
                    p_obj: dict[str, Any] = {"path": p_str}
                    if item.get("isMacro"):
                        p_obj["isMacro"] = True
                    paths.append(p_obj)
            if paths:
                rule["paths"] = paths
        if strip_design_specific and not patterns:
            # Shared presets should keep only reusable pattern-based rules (never empty path shells)
            continue
        out.append(rule)
    out.sort(key=lambda r: r["order"])
    for idx, r in enumerate(out):
        r["order"] = idx
    return out


def _extract_group_rules_from_layers(layers: list[dict[str, Any]], *, strip_design_specific: bool) -> list[dict[str, Any]]:
    """Derive Data Chain groupRules automatically from moduleLayers when explicit rules are absent."""
    order: list[str] = []
    buckets: dict[str, dict[str, Any]] = {}
    for layer in layers:
        gid = layer.get("groupId")
        if not gid:
            continue
        bucket = buckets.get(gid)
        if bucket is None:
            bucket = {
                "groupId": gid,
                "groupName": layer.get("groupName") or "그룹",
                "color": layer.get("color") or "#2f7ed8",
                "order": len(order),
                "patterns": [],
                "has_inst": False,
                "has_macro": False,
                "paths": [],
            }
            buckets[gid] = bucket
            order.append(gid)
        mp = layer.get("matchPattern")
        if isinstance(mp, str) and mp and mp not in bucket["patterns"] and len(bucket["patterns"]) < 20:
            bucket["patterns"].append(mp)
        if layer.get("isMacro"):
            bucket["has_macro"] = True
        else:
            bucket["has_inst"] = True
        if not strip_design_specific and len(bucket["paths"]) < 200:
            p_obj: dict[str, Any] = {"path": layer["path"]}
            if layer.get("isMacro"):
                p_obj["isMacro"] = True
            bucket["paths"].append(p_obj)

    rules: list[dict[str, Any]] = []
    for idx, gid in enumerate(order):
        b = buckets[gid]
        if strip_design_specific and not b["patterns"]:
            continue
        target = "both"
        if b["has_inst"] and not b["has_macro"]:
            target = "instance"
        elif b["has_macro"] and not b["has_inst"]:
            target = "macro"
        rule: dict[str, Any] = {
            "groupId": b["groupId"],
            "groupName": b["groupName"],
            "color": b["color"],
            "order": idx,
            "patterns": b["patterns"],
            "target": target,
        }
        if not strip_design_specific and b["paths"]:
            rule["paths"] = b["paths"]
        rules.append(rule)
    return rules


def sanitize_cts_view(raw: Any, *, strip_design_specific: bool = False) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    color_by = raw.get("colorBy") if raw.get("colorBy") in ALLOWED_CTS_COLOR_BY else "depth"
    route_color_by = raw.get("routeColorBy") if raw.get("routeColorBy") in ALLOWED_CTS_ROUTE_COLOR_BY else "depth"
    cts: dict[str, Any] = {
        "enabled": bool(raw.get("enabled", False)),
        "clockId": None if strip_design_specific else _safe_int_or_none(raw.get("clockId"), 0, 100_000),
        "includeDerivedClocks": bool(raw.get("includeDerivedClocks", True)),
        "longestPathClockIds": [],
        "showLongestPathGenPoints": bool(raw.get("showLongestPathGenPoints", True)),
        "colorBy": color_by,
        "routeColorBy": route_color_by,
        "showBounds": bool(raw.get("showBounds", True)),
        "showClockCells": bool(raw.get("showClockCells", False)),
        "showSinks": bool(raw.get("showSinks", True)),
        "showTrunkRoutes": bool(raw.get("showTrunkRoutes", False)),
        "showLeafRoutes": bool(raw.get("showLeafRoutes", False)),
        "showMacroSinks": bool(raw.get("showMacroSinks", True)),
        "highlightNdrShield": bool(raw.get("highlightNdrShield", False)),
        "selectedDepth": _safe_int_or_none(raw.get("selectedDepth"), 0, 64),
        "selectedBoundId": None if strip_design_specific else _safe_int_or_none(raw.get("selectedBoundId"), 0, 100_000),
        # Ephemeral per-design inspection selections are always reset
        "selectedNodeId": None,
        "selectedSinkIdx": None,
        "latencyRangePs": None,
        "skewRangePs": None,
    }
    if not strip_design_specific:
        clk_name = _safe_str(raw.get("clockName"), 256)
        bnd_name = _safe_str(raw.get("boundName"), 256)
        if clk_name:
            cts["clockName"] = clk_name
        if bnd_name:
            cts["boundName"] = bnd_name
        raw_lp_ids = raw.get("longestPathClockIds")
        if isinstance(raw_lp_ids, list):
            seen_lp: set[int] = set()
            lp_ids: list[int] = []
            for item in raw_lp_ids[:64]:
                val = _safe_int_or_none(item, 0, 100_000)
                if val is not None and val not in seen_lp:
                    seen_lp.add(val)
                    lp_ids.append(val)
            cts["longestPathClockIds"] = lp_ids
        raw_lp_names = raw.get("longestPathClockNames")
        if isinstance(raw_lp_names, list):
            lp_names = [s for s in (_safe_str(x, 256) for x in raw_lp_names[:64]) if s]
            if lp_names:
                cts["longestPathClockNames"] = lp_names
    return cts


def sanitize_view_config(raw: Any, *, strip_design_specific: bool = False, fallback_idx: int = 1) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    vid = _safe_str(raw.get("id"), 80) or f"v{fallback_idx}"
    caption = _safe_str(raw.get("caption"), 200) or f"뷰 #{fallback_idx}"
    color_by = raw.get("colorBy") if raw.get("colorBy") in ALLOWED_COLOR_BY else "kind"

    layers_in = raw.get("layers") if isinstance(raw.get("layers"), dict) else {}
    layers = {k: bool(v) for k, v in layers_in.items() if k in ALLOWED_LAYER_KEYS}

    module_layers_raw = raw.get("moduleLayers") if isinstance(raw.get("moduleLayers"), list) else []
    parsed_layers: list[dict[str, Any]] = []
    for entry in module_layers_raw:
        if len(parsed_layers) >= 400 or not isinstance(entry, dict):
            continue
        path = _safe_str(entry.get("path"), 512)
        if not path:
            continue
        item: dict[str, Any] = {
            "path": path,
            "color": _safe_str(entry.get("color"), 24) or "#2f7ed8",
        }
        gid = _safe_str(entry.get("groupId"), 80)
        gname = _safe_str(entry.get("groupName"), 80)
        mp = _safe_str(entry.get("matchPattern"), 160)
        if gid:
            item["groupId"] = gid
        if gname:
            item["groupName"] = gname
        if entry.get("isMacro"):
            item["isMacro"] = True
        if mp:
            item["matchPattern"] = mp
        parsed_layers.append(item)

    explicit_rules = sanitize_group_rules(raw.get("groupRules"), strip_design_specific=strip_design_specific)
    group_rules = explicit_rules or _extract_group_rules_from_layers(parsed_layers, strip_design_specific=strip_design_specific)

    cell_label_mode = raw.get("cellLabelMode") if raw.get("cellLabelMode") in ALLOWED_CELL_LABEL_MODES else "auto"
    out: dict[str, Any] = {
        "id": vid,
        "caption": caption,
        "colorBy": color_by,
        "layers": layers,
        "moduleLayers": [] if strip_design_specific else parsed_layers,
        "selectedModule": "" if strip_design_specific else _safe_str(raw.get("selectedModule"), 256),
        "selectedInst": "" if strip_design_specific else _safe_str(raw.get("selectedInst"), 256),
        "selectedBistGroup": "" if strip_design_specific else _safe_str(raw.get("selectedBistGroup"), 160),
        "highlightAhb": bool(raw.get("highlightAhb", False)),
        "zoom": 1.0 if strip_design_specific else _safe_float(raw.get("zoom"), 1.0, 0.1, 40.0),
        "panX": 0.0 if strip_design_specific else _safe_float(raw.get("panX"), 0.0, -1e6, 1e6),
        "panY": 0.0 if strip_design_specific else _safe_float(raw.get("panY"), 0.0, -1e6, 1e6),
        "cellOpacity": _safe_float(raw.get("cellOpacity"), 1.0, 0.05, 1.0),
        "cellBlurStrength": _safe_float(raw.get("cellBlurStrength"), 1.0, 0.0, 2.5),
        "cellLabelMode": cell_label_mode,
        "groupPillOffsets": {},
        "groupFlowArcOffsets": {},
    }
    density_map = raw.get("densityMap")
    if isinstance(density_map, str) and density_map in ALLOWED_DENSITY_MAPS:
        out["densityMap"] = density_map
    elif isinstance(density_map, str) and density_map in _LEGACY_VT_DENSITY_MAPS:
        out["densityMap"] = "vt_ratio"
    elif isinstance(density_map, str):
        out["densityMap"] = "off"
    if group_rules:
        out["groupRules"] = group_rules
    cts = sanitize_cts_view(raw.get("cts"), strip_design_specific=strip_design_specific)
    if cts is not None:
        out["cts"] = cts
    return out


def sanitize_checklist_views(raw: Any, *, strip_design_specific: bool = False) -> dict[str, list[dict[str, Any]]]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[dict[str, Any]]] = {}
    for raw_item_id, raw_list in raw.items():
        if len(out) >= 80:
            break
        item_id = _safe_str(raw_item_id, 80)
        if not item_id or not isinstance(raw_list, list):
            continue
        views: list[dict[str, Any]] = []
        for idx, v in enumerate(raw_list[:6], start=1):
            clean = sanitize_view_config(v, strip_design_specific=strip_design_specific, fallback_idx=idx)
            if clean is not None:
                views.append(clean)
        if views:
            out[item_id] = views
    return out


def sanitize_custom_views(raw: Any, *, strip_design_specific: bool = False) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for idx, v in enumerate(raw[:16], start=1):
        clean = sanitize_view_config(v, strip_design_specific=strip_design_specific, fallback_idx=idx)
        if clean is not None:
            out.append(clean)
    return out


def sanitize_ahb_sram_list(raw: Any, *, strip_design_specific: bool = False) -> list[dict[str, Any]]:
    if strip_design_specific or not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in raw:
        if len(out) >= 400 or not isinstance(entry, dict):
            continue
        inst = _safe_str(entry.get("inst_name"), 512)
        if not inst or inst in seen:
            continue
        seen.add(inst)
        out.append({
            "inst_name": inst,
            "master": _safe_str(entry.get("master"), 256),
            "note": _safe_str(entry.get("note"), 400),
        })
    return out


def summarize_reusable_settings(
    checklist_views: dict[str, list[dict[str, Any]]],
    custom_views: list[dict[str, Any]],
    ahb_sram_list: list[dict[str, Any]],
) -> dict[str, int]:
    total_views = 0
    group_ids: set[str] = set()
    pattern_count = 0
    for views in checklist_views.values():
        total_views += len(views)
        for v in views:
            for r in v.get("groupRules") or []:
                group_ids.add(str(r.get("groupId") or r.get("groupName") or ""))
                pattern_count += len(r.get("patterns") or [])
            for layer in v.get("moduleLayers") or []:
                if layer.get("groupId"):
                    group_ids.add(str(layer["groupId"]))
    group_ids.discard("")
    return {
        "view_item_count": len(checklist_views),
        "total_view_count": total_views,
        "data_chain_group_count": len(group_ids),
        "pattern_rule_count": pattern_count,
        "custom_view_count": len(custom_views),
        "ahb_sram_count": len(ahb_sram_list),
    }


class ChecklistPresetStore:
    """Revisioned WS_CONFIG store for personal and admin-shared Floorplan checklist presets."""

    def __init__(self, db):
        self.db = db

    @staticmethod
    def _personal_prefix(user_id: str) -> str:
        check(isinstance(user_id, str) and 1 <= len(user_id) <= 200, "UNAUTHORIZED")
        return PERSONAL_PREFIX + hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:40] + "."

    def _read_catalog(self, prefix: str, namespace: str, expected_user_id: str | None) -> tuple[int, list[dict[str, Any]]]:
        row, value = read_latest_revisioned_ws_config(self.db, prefix, error_code="INVALID_REQUEST")
        if row is None or value is None:
            return 0, []
        check(
            isinstance(value, dict)
            and value.get("namespace") == namespace
            and isinstance(value.get("revision"), int)
            and isinstance(value.get("presets"), list)
            and (expected_user_id is None or value.get("user_id") == expected_user_id),
            "INVALID_REQUEST",
        )
        return int(value["revision"]), list(value["presets"])

    def list_presets(self, user_id: str) -> dict[str, Any]:
        p_rev, personal = self._read_catalog(self._personal_prefix(user_id), PERSONAL_NAMESPACE, user_id)
        s_rev, shared = self._read_catalog(SHARED_PREFIX, SHARED_NAMESPACE, None)
        personal.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        shared.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        return {
            "personal": personal,
            "shared": shared,
            "personal_revision": p_rev,
            "shared_revision": s_rev,
        }

    def save_preset(
        self,
        user_id: str,
        actor_label: str,
        *,
        scope: Literal["personal", "shared"],
        is_admin: bool,
        name: str,
        description: str = "",
        preset_id: str | None = None,
        scope_kind: Literal["both", "top", "subblock"] = "both",
        checklist_template: dict[str, Any] | None = None,
        checklist_views: dict[str, Any] | None = None,
        custom_views: list[Any] | None = None,
        ahb_sram_list: list[Any] | None = None,
        source_project_name: str = "",
        source_block_name: str = "",
    ) -> dict[str, Any]:
        if scope == "shared" and not is_admin:
            raise ReviewError("FORBIDDEN", "Administrator access is required to publish shared checklist presets.")
        cleaned_name = _safe_str(name, 120)
        check(len(cleaned_name) >= 1, "INVALID_REQUEST", "Preset name is required.")
        cleaned_desc = _safe_str(description, 500)
        strip = scope == "shared"

        sanitized_tpl: dict[str, list[dict[str, Any]]] | None = None
        if checklist_template is not None:
            top_items = sanitize_template_items(checklist_template.get("top_items"))
            sub_items = sanitize_template_items(checklist_template.get("subblock_items"))
            if top_items or sub_items:
                sanitized_tpl = {
                    "top_items": top_items,
                    "subblock_items": sub_items,
                }

        sanitized_views = sanitize_checklist_views(checklist_views, strip_design_specific=strip)
        sanitized_custom = sanitize_custom_views(custom_views, strip_design_specific=strip)
        sanitized_ahb = sanitize_ahb_sram_list(ahb_sram_list, strip_design_specific=strip)

        if sanitized_tpl is None and not sanitized_views and not sanitized_custom and not sanitized_ahb:
            raise ReviewError("INVALID_REQUEST", "Select at least one checklist template or view setting to save.")

        prefix = SHARED_PREFIX if scope == "shared" else self._personal_prefix(user_id)
        namespace = SHARED_NAMESPACE if scope == "shared" else PERSONAL_NAMESPACE
        lock_name = f"fp-checklist-presets:{scope}:{'' if scope == 'shared' else user_id}"
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(lock_name),))

        cur_rev, presets = self._read_catalog(prefix, namespace, None if scope == "shared" else user_id)
        now_iso = datetime.now(timezone.utc).isoformat()
        target_id = _safe_str(preset_id, 80) or str(uuid4())
        existing = next((p for p in presets if p.get("id") == target_id), None)
        if existing is None and len(presets) >= MAX_PRESETS_PER_SCOPE:
            raise ReviewError("INVALID_REQUEST", f"Up to {MAX_PRESETS_PER_SCOPE} presets are allowed per scope.")

        summary = summarize_reusable_settings(sanitized_views, sanitized_custom, sanitized_ahb)
        record: dict[str, Any] = {
            "id": target_id,
            "scope": scope,
            "name": cleaned_name,
            "description": cleaned_desc,
            "scope_kind": scope_kind,
            "checklist_template": sanitized_tpl,
            "checklist_views": sanitized_views,
            "custom_views": sanitized_custom,
            "ahb_sram_list": sanitized_ahb,
            "summary": summary,
            "design_stripped": strip,
            "source_project_name": "" if strip else _safe_str(source_project_name, 160),
            "source_block_name": "" if strip else _safe_str(source_block_name, 160),
            "created_by": existing.get("created_by") if existing else (actor_label or user_id),
            "updated_by": actor_label or user_id,
            "created_at": existing.get("created_at") if existing else now_iso,
            "updated_at": now_iso,
        }
        if len(canonical_json(record)) > MAX_PRESET_JSON_BYTES:
            raise ReviewError("INVALID_REQUEST", "Checklist preset payload exceeds the 256 KiB safety limit.")

        next_presets = [record if p.get("id") == target_id else p for p in presets]
        if existing is None:
            next_presets.insert(0, record)

        next_rev = cur_rev + 1
        catalog_payload: dict[str, Any] = {
            "namespace": namespace,
            "schema_version": 1,
            "revision": next_rev,
            "presets": next_presets,
        }
        if scope == "personal":
            catalog_payload["user_id"] = user_id
        write_revisioned_ws_config(self.db, prefix, next_rev, catalog_payload)
        return {"preset": record, "revision": next_rev}

    def delete_preset(
        self,
        user_id: str,
        *,
        scope: Literal["personal", "shared"],
        is_admin: bool,
        preset_id: str,
    ) -> dict[str, Any]:
        if scope == "shared" and not is_admin:
            raise ReviewError("FORBIDDEN", "Administrator access is required to delete shared checklist presets.")
        target_id = _safe_str(preset_id, 80)
        check(len(target_id) >= 1, "INVALID_REQUEST", "Preset ID is required.")
        prefix = SHARED_PREFIX if scope == "shared" else self._personal_prefix(user_id)
        namespace = SHARED_NAMESPACE if scope == "shared" else PERSONAL_NAMESPACE
        lock_name = f"fp-checklist-presets:{scope}:{'' if scope == 'shared' else user_id}"
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(lock_name),))

        cur_rev, presets = self._read_catalog(prefix, namespace, None if scope == "shared" else user_id)
        next_presets = [p for p in presets if p.get("id") != target_id]
        if len(next_presets) == len(presets):
            raise ReviewError("NOT_FOUND", "Checklist preset not found.")

        next_rev = cur_rev + 1
        catalog_payload: dict[str, Any] = {
            "namespace": namespace,
            "schema_version": 1,
            "revision": next_rev,
            "presets": next_presets,
        }
        if scope == "personal":
            catalog_payload["user_id"] = user_id
        write_revisioned_ws_config(self.db, prefix, next_rev, catalog_payload)
        return {"deleted_id": target_id, "revision": next_rev}


def sanitize_viewer_preset_views(
    raw: Any,
    *,
    strip_design_specific: bool = False,
    max_views: int = MAX_VIEWER_PRESET_VIEWS,
) -> list[dict[str, Any]]:
    """Sanitize a list of pure-viewer Window tab configurations (single view or tabset)."""
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    limit = max(1, min(MAX_VIEWER_PRESET_VIEWS, int(max_views)))
    for idx, entry in enumerate(raw[:limit], start=1):
        if not isinstance(entry, dict):
            continue
        raw_cfg = entry.get("config") if isinstance(entry.get("config"), dict) else entry
        clean_cfg = sanitize_view_config(
            raw_cfg,
            strip_design_specific=strip_design_specific,
            fallback_idx=idx,
        )
        if clean_cfg is None:
            continue
        # Window viewer tabs are strictly view-only (never enable review-only overlay layers)
        clean_cfg["layers"]["datapaths"] = False
        clean_cfg["layers"]["reviewPins"] = False
        title = _safe_str(entry.get("title"), 60) or _safe_str(clean_cfg.get("caption"), 60) or f"Window {idx}"
        clean_cfg["caption"] = title
        insp_raw = entry.get("inspector_tab")
        inspector_tab = insp_raw if insp_raw in ALLOWED_VIEWER_INSPECTOR_TABS else "layout"
        cts_panel_raw = entry.get("cts_panel_tab")
        cts_panel_tab = cts_panel_raw if cts_panel_raw in ALLOWED_VIEWER_CTS_PANEL_TABS else "overview"
        out.append({
            "title": title,
            "inspector_tab": inspector_tab,
            "cts_panel_tab": cts_panel_tab,
            "config": clean_cfg,
        })
    return out


def summarize_viewer_preset_views(views: list[dict[str, Any]]) -> dict[str, Any]:
    color_modes: list[str] = []
    has_density = False
    has_cts = False
    module_layer_count = 0
    pattern_rule_count = 0
    for entry in views:
        cfg = entry.get("config") if isinstance(entry, dict) else None
        if not isinstance(cfg, dict):
            continue
        cm = str(cfg.get("colorBy") or "kind")
        if cm not in color_modes:
            color_modes.append(cm)
        layers = cfg.get("layers") if isinstance(cfg.get("layers"), dict) else {}
        if cfg.get("densityMap") in ("cell_fc", "vt_ratio", "vt_lvt", "vt_rvt", "vt_hvt", "drive_strength", "routing_density") or bool(layers.get("density")):
            has_density = True
        cts = cfg.get("cts") if isinstance(cfg.get("cts"), dict) else None
        if cts and bool(cts.get("enabled")):
            has_cts = True
        module_layer_count += len(cfg.get("moduleLayers") or [])
        for r in cfg.get("groupRules") or []:
            if isinstance(r, dict):
                pattern_rule_count += len(r.get("patterns") or [])
    return {
        "view_count": len(views),
        "color_modes": color_modes,
        "has_density": has_density,
        "has_cts": has_cts,
        "module_layer_count": module_layer_count,
        "pattern_rule_count": pattern_rule_count,
    }


class ViewerPresetStore:
    """Revisioned WS_CONFIG store for personal and admin-shared Floorplan viewer presets."""

    def __init__(self, db):
        self.db = db

    @staticmethod
    def _personal_prefix(user_id: str) -> str:
        check(isinstance(user_id, str) and 1 <= len(user_id) <= 200, "UNAUTHORIZED")
        return VIEWER_PERSONAL_PREFIX + hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:40] + "."

    def _read_catalog(self, prefix: str, namespace: str, expected_user_id: str | None) -> tuple[int, list[dict[str, Any]]]:
        row, value = read_latest_revisioned_ws_config(self.db, prefix, error_code="INVALID_REQUEST")
        if row is None or value is None:
            return 0, []
        check(
            isinstance(value, dict)
            and value.get("namespace") == namespace
            and isinstance(value.get("revision"), int)
            and isinstance(value.get("presets"), list)
            and (expected_user_id is None or value.get("user_id") == expected_user_id),
            "INVALID_REQUEST",
        )
        return int(value["revision"]), list(value["presets"])

    def list_presets(self, user_id: str) -> dict[str, Any]:
        p_rev, personal = self._read_catalog(self._personal_prefix(user_id), VIEWER_PERSONAL_NAMESPACE, user_id)
        s_rev, shared = self._read_catalog(VIEWER_SHARED_PREFIX, VIEWER_SHARED_NAMESPACE, None)
        personal.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        shared.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        return {
            "personal": personal,
            "shared": shared,
            "personal_revision": p_rev,
            "shared_revision": s_rev,
        }

    def save_preset(
        self,
        user_id: str,
        actor_label: str,
        *,
        scope: Literal["personal", "shared"],
        is_admin: bool,
        name: str,
        description: str = "",
        preset_id: str | None = None,
        preset_kind: Literal["single", "tabset"] = "single",
        views: list[Any] | None = None,
        active_view_index: int = 0,
        source_project_name: str = "",
        source_block_name: str = "",
    ) -> dict[str, Any]:
        if scope == "shared" and not is_admin:
            raise ReviewError("FORBIDDEN", "Administrator access is required to publish shared viewer presets.")
        cleaned_name = _safe_str(name, 120)
        check(len(cleaned_name) >= 1, "INVALID_REQUEST", "Preset name is required.")
        cleaned_desc = _safe_str(description, 500)
        strip = scope == "shared"
        kind: Literal["single", "tabset"] = "tabset" if preset_kind == "tabset" else "single"
        max_views = 1 if kind == "single" else MAX_VIEWER_PRESET_VIEWS
        sanitized_views = sanitize_viewer_preset_views(views, strip_design_specific=strip, max_views=max_views)
        if not sanitized_views:
            raise ReviewError("INVALID_REQUEST", "At least one viewer view configuration is required.")

        active_idx = max(0, min(len(sanitized_views) - 1, int(active_view_index or 0)))
        prefix = VIEWER_SHARED_PREFIX if scope == "shared" else self._personal_prefix(user_id)
        namespace = VIEWER_SHARED_NAMESPACE if scope == "shared" else VIEWER_PERSONAL_NAMESPACE
        lock_name = f"fp-viewer-presets:{scope}:{'' if scope == 'shared' else user_id}"
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(lock_name),))

        cur_rev, presets = self._read_catalog(prefix, namespace, None if scope == "shared" else user_id)
        now_iso = datetime.now(timezone.utc).isoformat()
        target_id = _safe_str(preset_id, 80) or str(uuid4())
        existing = next((p for p in presets if p.get("id") == target_id), None)
        if existing is None and len(presets) >= MAX_PRESETS_PER_SCOPE:
            raise ReviewError("INVALID_REQUEST", f"Up to {MAX_PRESETS_PER_SCOPE} viewer presets are allowed per scope.")

        summary = summarize_viewer_preset_views(sanitized_views)
        record: dict[str, Any] = {
            "id": target_id,
            "scope": scope,
            "preset_kind": kind,
            "name": cleaned_name,
            "description": cleaned_desc,
            "views": sanitized_views,
            "active_view_index": active_idx,
            "summary": summary,
            "design_stripped": strip,
            "source_project_name": "" if strip else _safe_str(source_project_name, 160),
            "source_block_name": "" if strip else _safe_str(source_block_name, 160),
            "created_by": existing.get("created_by") if existing else (actor_label or user_id),
            "updated_by": actor_label or user_id,
            "created_at": existing.get("created_at") if existing else now_iso,
            "updated_at": now_iso,
        }
        if len(canonical_json(record)) > MAX_PRESET_JSON_BYTES:
            raise ReviewError("INVALID_REQUEST", "Viewer preset payload exceeds the 256 KiB safety limit.")

        next_presets = [record if p.get("id") == target_id else p for p in presets]
        if existing is None:
            next_presets.insert(0, record)

        next_rev = cur_rev + 1
        catalog_payload: dict[str, Any] = {
            "namespace": namespace,
            "schema_version": 1,
            "revision": next_rev,
            "presets": next_presets,
        }
        if scope == "personal":
            catalog_payload["user_id"] = user_id
        write_revisioned_ws_config(self.db, prefix, next_rev, catalog_payload)
        return {"preset": record, "revision": next_rev}

    def delete_preset(
        self,
        user_id: str,
        *,
        scope: Literal["personal", "shared"],
        is_admin: bool,
        preset_id: str,
    ) -> dict[str, Any]:
        if scope == "shared" and not is_admin:
            raise ReviewError("FORBIDDEN", "Administrator access is required to delete shared viewer presets.")
        target_id = _safe_str(preset_id, 80)
        check(len(target_id) >= 1, "INVALID_REQUEST", "Preset ID is required.")
        prefix = VIEWER_SHARED_PREFIX if scope == "shared" else self._personal_prefix(user_id)
        namespace = VIEWER_SHARED_NAMESPACE if scope == "shared" else VIEWER_PERSONAL_NAMESPACE
        lock_name = f"fp-viewer-presets:{scope}:{'' if scope == 'shared' else user_id}"
        self.db.execute("SELECT pg_advisory_xact_lock(%s)", (lock_key(lock_name),))

        cur_rev, presets = self._read_catalog(prefix, namespace, None if scope == "shared" else user_id)
        next_presets = [p for p in presets if p.get("id") != target_id]
        if len(next_presets) == len(presets):
            raise ReviewError("NOT_FOUND", "Viewer preset not found.")

        next_rev = cur_rev + 1
        catalog_payload: dict[str, Any] = {
            "namespace": namespace,
            "schema_version": 1,
            "revision": next_rev,
            "presets": next_presets,
        }
        if scope == "personal":
            catalog_payload["user_id"] = user_id
        write_revisioned_ws_config(self.db, prefix, next_rev, catalog_payload)
        return {"deleted_id": target_id, "revision": next_rev}
