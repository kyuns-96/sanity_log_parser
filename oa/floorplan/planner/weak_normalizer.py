"""Snake-to-camel key normalization and weak-LLM action/query alias adapters."""
from __future__ import annotations

import re
from typing import Any

from .catalog import (
    ALLOWED_ACTION_TYPES,
    ALLOWED_MODES,
    ALLOWED_QUERY_TYPES,
    ALLOWED_TOP_ACTION_TYPES,
    ALLOWED_TOP_PROTOCOLS,
    ALLOWED_TOP_QUERY_TYPES,
)
from .lenient_json import _clean_str, _coerce_bool, _coerce_num, _try_parse_json_relaxed

_COMMON_SNAKE_TO_CAMEL: dict[str, str] = {
    "pan_x": "panX",
    "pan_y": "panY",
    "min_zoom": "minZoom",
    "padding_ratio": "paddingRatio",
    "color_by": "colorBy",
    "bist_group": "bistGroup",
    "label_mode": "labelMode",
    "vt_min_lvt_pct": "vtMinLvtPct",
    "vt_split_llp": "vtSplitLlp",
    "vt_focus_class": "vtFocusClass",
    "vt_filter_mode": "vtFilterMode",
    "vt_target_pct": "vtTargetPct",
    "target_lvt_pct": "targetLvtPct",
    "drive_focus_bucket": "driveFocusBucket",
    "drive_min_pct": "driveMinPct",
    "drive_relative_scale": "driveRelativeScale",
    "drive_exclude_clock": "driveExcludeClock",
    "drive_show_hotspots": "driveShowHotspots",
    "cell_scope": "cellScope",
    "routing_layer": "routingLayer",
    "routing_min_pct": "routingMinPct",
    "color_mode": "colorMode",
    "show_vias": "showVias",
    "show_diff_context": "showDiffContext",
    "force_viewport": "forceViewport",
    "pin_id": "pinId",
    "pin_name": "pinName",
    "select_mode": "selectMode",
    "new_name": "newName",
    "subtree_buckets": "subtreeBuckets",
    "selected_node_id": "selectedNodeId",
    "longest_path_clocks": "longestPathClocks",
    "show_longest_path_gen_points": "showLongestPathGenPoints",
    "show_longest_path_sinks": "showLongestPathSinks",
    "fit_longest_paths": "fitLongestPaths",
    "graph_mode": "graphMode",
    "from_index": "fromIndex",
    "to_index": "toIndex",
    "view_mode": "viewMode",
    "branch_id": "branchId",
    "step_progression": "stepProgression",
    "inspector_width": "inspectorWidth",
    "reuse_dialog": "reuseDialog",
    "top_review_mode": "topReviewMode",
    "metrics_upload_id": "metricsUploadId",
    "sub_mode": "subMode",
    "auto_chop": "autoChop",
    "channels_only": "channelsOnly",
    "snap_on": "snapOn",
    "remove_index": "removeIndex",
    "report_text": "reportText",
    "import_mode": "importMode",
    "stage_index": "stageIndex",
    "draw_mode": "drawMode",
    "draw_ff_only": "drawFfOnly",
    "preferred_tool": "preferredTool",
    "max_density_pct": "maxDensityPct",
    "halo_um": "haloUm",
    "targets_a": "targetsA",
    "targets_b": "targetsB",
    "side_a": "sideA",
    "side_b": "sideB",
    "group_a": "targetsA",
    "group_b": "targetsB",
    "from_side": "sideA",
    "to_side": "sideB",
    "grid_um": "gridUm",
    "only_changed_tcl": "onlyChangedTcl",
    "only_changed": "onlyChanged",
    "include_in_export": "includeInExport",
    "include_deleted": "includeDeleted",
    "status_filter": "statusFilter",
    "compare_step": "compareStep",
    "compare_fp_id": "compareFpId",
    "clear_previous": "clearPrevious",
    "focus_first": "focusFirst",
    "group_name": "groupName",
    "fill_style": "fillStyle",
    "distinct_colors": "distinctColors",
    "include_derived_clocks": "includeDerivedClocks",
    "route_color_by": "routeColorBy",
    "show_sinks": "showSinks",
    "show_macro_sinks": "showMacroSinks",
    "show_bounds": "showBounds",
    "show_clock_cells": "showClockCells",
    "show_trunk_routes": "showTrunkRoutes",
    "show_leaf_routes": "showLeafRoutes",
    "highlight_ndr_shield": "highlightNdrShield",
    "selected_depth": "selectedDepth",
    "latency_range_ps": "latencyRangePs",
    "skew_range_ps": "skewRangePs",
    "bound_name": "boundName",
    "probe_id": "probeId",
    "clear_previous": "clearPrevious",
    "territory_mode": "territoryMode",
    "merge_radius_um": "mergeRadiusUm",
    "outlier_max_share_pct": "outlierMaxSharePct",
    "outlier_max_cells": "outlierMaxCells",
    "include_outliers": "includeOutliers",
    "show_territory": "showTerritory",
    "show_outliers": "showOutliers",
    "focus_cluster": "focusCluster",
    "edge_index": "edgeIndex",
    "vertex_index": "vertexIndex",
    "node_id": "nodeId",
    "show_control_edges": "showControlEdges",
    "flow_view": "flowView",
    "flow_step_mode": "flowStepMode",
    "flow_step_unit": "flowStepUnit",
    "flow_step": "flowStep",
    "include_edges": "includeEdges",
    "only_detours": "onlyDetours",
    "mermaid_source": "mermaid",
    "mermaid_text": "mermaid",
    "copy_to_clipboard": "copyToClipboard",
    "to_clipboard": "copyToClipboard",
    "include_legend": "includeLegend",
    "sink_idx": "sinkIdx",
    "tab_id": "tabId",
    "source_pane": "sourcePane",
    "target_step": "targetStep",
    "camera_sync": "cameraSync",
    "density_map": "densityMap",
    "cts_enabled": "ctsEnabled",
    "cts_color_by": "ctsColorBy",
    "fp_id": "fpId",
    "preserve_camera": "preserveCamera",
    "path_id": "pathId",
    "show_waypoints": "showWaypoints",
    "bound_type": "boundType",
    "ff_only": "ffOnly",
    "member_patterns": "memberPatterns",
    "source_tool": "sourceTool",
    "name_or_id": "nameOrId",
    "gap_um": "gapUm",
    "gap_x_um": "gapXUm",
    "gap_y_um": "gapYUm",
    "obstacle_gap_um": "obstacleGapUm",
    "margin_um": "marginUm",
    "max_tiers": "maxTiers",
    "sort_by": "sortBy",
    "respect_halo": "respectHalo",
    "respect_blockages": "respectBlockages",
    "avoid_blockages": "respectBlockages",
    "ignore_existing_cells": "ignoreExistingCells",
    "channel_um": "channelUm",
    "pdn_snap": "pdnSnap",
    "enable_gwtw": "enableGwtw",
    "apply_best": "applyBest",
    "vlm_connection_id": "vlmConnectionId",
    "vlm_model_id": "vlmModelId",
    "image_packing_mode": "imagePackingMode",
    "llm_rounds": "llmRounds",
    "forbid_sram_rot90": "forbidSramRot90",
    "forbid_analog_orient_change": "forbidAnalogOrientChange",
    "use_golden_pool": "useGoldenPool",
    "golden_project_filter": "goldenProjectFilter",
    "project_filter": "projectFilter",
    "approval_reason": "approvalReason",
    "applicability_conditions": "applicabilityConditions",
    "is_corpus_enabled": "isCorpusEnabled",
    "step_index": "stepIndex",
    "item_id": "itemId",
    "item_query": "itemQuery",
    "open_view": "openView",
    "view_index": "viewIndex",
    "view_id": "viewId",
    "view_caption": "viewCaption",
    "target_caption": "targetCaption",
    "overall_verdict": "overallVerdict",
    "summary_note": "summaryNote",
    "parent_path": "parentPath",
    "max_depth": "maxDepth",
    "threshold_pct": "thresholdPct",
    "top_n": "topN",
    "cell_type": "cellType",
    "cell_kind": "cellType",
    "macro_kind": "kind",
    "target_kind": "kind",
    "distinct_colors": "distinctColors",
    "net_type": "netType",
    "pin_scope": "pinScope",
    "radius_um": "radiusUm",
    "metal_layer": "layer",
    "top_block_id": "topBlockId",
    # TOP planner snake_case keys
    "inst_name": "inst",
    "block_inst": "inst",
    "subblock": "inst",
    "width_um": "widthUm",
    "height_um": "heightUm",
    "die_width_um": "widthUm",
    "die_height_um": "heightUm",
    "scale_x": "scaleX",
    "scale_y": "scaleY",
    "target_util_pct": "targetUtilPct",
    "target_util": "targetUtilPct",
    "std_area_um2": "stdAreaUm2",
    "macro_area_um2": "macroAreaUm2",
    "reset_to_rect": "resetToRect",
    "fp_version_id": "fpVersionId",
    "block_name": "blockName",
    "fp_ver": "fpVer",
    "plan_id": "planId",
    "plan_title": "planTitle",
    "src_inst": "srcInst",
    "dst_inst": "dstInst",
    "bus_name": "busName",
    "bit_width": "bitWidth",
    "only_issues": "onlyIssues",
    "only_detour": "onlyDetour",
    "snap_enabled": "snapEnabled",
    "snap_grid_um": "snapGridUm",
    "snap_grid": "snapGridUm",
    "open_dialog": "openDialog",
    "page_size": "pageSize",
    "scale_mode": "scaleMode",
    "include_buses": "includeBuses",
    "include_internal_macros": "includeInternalMacros",
    "include_halo": "includeHalo",
    "include_top_pins": "includeTopPins",
    "include_kpi_box": "includeKpiBox",
    "leaf_names_only": "leafNamesOnly",
    "apply_mode": "applyMode",
}

_TOP_DRAWING_OP_ALIASES = {
    "열기": "open", "닫기": "close", "확정": "accept", "accept_all": "accept", "confirm": "accept",
    "지정": "assign", "set_role": "assign", "크기": "size", "set_size": "size", "scale": "size",
    "적용": "apply", "되돌리기": "undo", "페이지": "page",
}
_TOP_DRAWING_ROLE_ALIASES = {
    "매크로": "macro", "memory": "macro", "메모리": "macro", "sram": "macro", "ip": "macro",
    "패드": "pad", "pin": "pad", "핀": "pad", "blk": "block", "subblock": "block", "블록": "block",
    "숨김": "hide", "ignore": "hide", "outline": "die", "외곽": "die", "clear": "none",
}
_TOP_ACTION_ALIASES: dict[str, str] = {
    "top.select": "top.select_block",
    "top.select_multi": "top.select_blocks",
    "top.select_all": "top.select_blocks",
    "top.focus": "top.focus_point",
    "top.view": "top.set_view",
    "top.fit": "top.set_view",
    "top.set_tool": "top.set_view",
    "top.set_layers": "top.set_view",
    "top.ruler": "top.measure",
    "top.clear_rulers": "top.measure",
    "top.filter_protocol": "top.set_protocol_filter",
    "top.protocol_filter": "top.set_protocol_filter",
    "top.focus_connected": "top.set_focus_connected",
    "top.inspector_tab": "top.set_inspector_tab",
    "top.open_plan": "top.select_saved_plan",
    "top.load_plan": "top.select_saved_plan",
    "top.visio_export": "top.export_visio",
    "top.vsdx_export": "top.export_visio",
    "top.export_vsdx": "top.export_visio",
    "top.visio_import": "top.open_visio_import",
    "top.import_visio": "top.open_visio_import",
    "top.vsdx_import": "top.open_visio_import",
    "top.import_vsdx": "top.open_visio_import",
    "top.share_link": "top.copy_share_link",
    "top.copy_link": "top.copy_share_link",
    "top.permalink": "top.copy_share_link",
    "top.sort_drawing": "top.drawing",
    "top.visio_drawing": "top.drawing",
    "top.partition": "top.auto_partition",
    "top.auto_shaping": "top.auto_partition",
    "top.shaping": "top.auto_partition",
    "top.select_candidate": "top.select_partition_candidate",
    "top.resize_die": "top.set_die",
    "top.blank_plan": "top.create_blank_plan",
    "top.reset_def": "top.reset_from_base_def",
    "top.add_block": "top.add_blackbox",
    "top.create_blackbox": "top.add_blackbox",
    "top.delete_block": "top.remove_block",
    "top.move": "top.move_block",
    "top.resize": "top.resize_block",
    "top.autofit": "top.autofit_block",
    "top.auto_fit": "top.autofit_block",
    "top.auto_fit_block": "top.autofit_block",
    "top.orient": "top.orient_block",
    "top.rotate_block": "top.orient_block",
    "top.lock": "top.toggle_lock",
    "top.lock_block": "top.toggle_lock",
    "top.carve_l": "top.carve_l_notch",
    "top.carve_notch": "top.carve_l_notch",
    "top.l_notch": "top.carve_l_notch",
    "top.swap_db": "top.swap_real_db",
    "top.to_blackbox": "top.switch_to_blackbox",
    "top.add_bus": "top.add_bus_link",
    "top.align": "top.align_blocks",
    "top.stack": "top.stack_blocks",
    "top.save": "top.save_plan",
    "top.delete": "top.delete_plan",
}

_KO_CORNER_MAP: dict[str, str] = {
    "nw": "nw", "top_left": "nw", "topleft": "nw", "좌상단": "nw", "왼쪽위": "nw", "북서": "nw",
    "ne": "ne", "top_right": "ne", "topright": "ne", "우상단": "ne", "오른쪽위": "ne", "북동": "ne",
    "se": "se", "bottom_right": "se", "bottomright": "se", "우하단": "se", "오른쪽아래": "se", "남동": "se",
    "sw": "sw", "bottom_left": "sw", "bottomleft": "sw", "좌하단": "sw", "왼쪽아래": "sw", "남서": "sw",
}

_KO_LAYOUT_MAP: dict[str, str] = {
    "row": "row", "horizontal": "row", "horiz": "row", "좌우": "row", "가로": "row", "side_by_side": "row",
    "col": "col", "column": "col", "vertical": "col", "vert": "col", "상하": "col", "세로": "col",
    "grid": "grid", "격자": "grid", "2x2": "grid",
}

_KO_ALIGN_MAP: dict[str, str] = {
    "left": "left", "왼쪽": "left", "좌": "left",
    "right": "right", "오른쪽": "right", "우": "right",
    "top": "top", "위": "top", "상단": "top",
    "bottom": "bottom", "아래": "bottom", "하단": "bottom",
    "hcenter": "hcenter", "가로중앙": "hcenter", "수평중앙": "hcenter",
    "vcenter": "vcenter", "세로중앙": "vcenter", "수직중앙": "vcenter",
}

_KO_AUTOFIT_AXIS_MAP: dict[str, str] = {
    "both": "both", "all": "both", "전체": "both", "양쪽": "both",
    "width": "width", "w": "width", "x": "width", "가로": "width", "폭": "width",
    "height": "height", "h": "height", "y": "height", "세로": "height", "높이": "height",
}

_MODE_ALIASES: dict[str, str] = {
    "execute": "execute", "exec": "execute", "run": "execute", "action": "execute", "actions": "execute",
    "query": "query", "search": "query", "lookup": "query", "inspect": "query",
    "clarify": "clarify", "ask": "clarify", "question": "clarify", "clarification": "clarify",
    "unsupported": "unsupported", "reject": "unsupported", "refuse": "unsupported", "cannot": "unsupported", "denied": "unsupported",
    "reply": "reply", "answer": "reply", "chat": "reply", "text": "reply", "message": "reply",
}


_REVIEW_QUERY_ALIASES: dict[str, str] = {
    "get_cells": "get_cells",
    "get_cell": "get_cells",
    "get_instances": "get_cells",
    "get_insts": "get_cells",
    "get_inst": "get_cells",
    "cells": "get_cells",
    "cell": "get_cells",
    "find_cells": "get_cells",
    "search_cells": "get_cells",
    "list_cells": "get_cells",
    "cell_info": "get_cells",
    "query.cells": "get_cells",
    "query.cell": "get_cells",
    "query.get_cells": "get_cells",
    "query.instances": "get_cells",
    "get_macros": "get_cells",
    "macros": "query.macros",
    "get_nets": "get_nets",
    "get_net": "get_nets",
    "nets": "get_nets",
    "net": "get_nets",
    "find_nets": "get_nets",
    "search_nets": "get_nets",
    "list_nets": "get_nets",
    "net_info": "get_nets",
    "query.nets": "get_nets",
    "query.net": "get_nets",
    "query.get_nets": "get_nets",
    "get_pins": "get_pins",
    "get_pin": "get_pins",
    "get_ports": "get_pins",
    "get_port": "get_pins",
    "pins": "get_pins",
    "pin": "get_pins",
    "ports": "get_pins",
    "port": "get_pins",
    "find_pins": "get_pins",
    "search_pins": "get_pins",
    "list_pins": "get_pins",
    "pin_info": "get_pins",
    "query.pins": "get_pins",
    "query.pin": "get_pins",
    "query.ports": "get_pins",
    "query.get_pins": "get_pins",
    "get_modules": "query.modules",
    "modules": "query.modules",
    "get_pmk": "query.pmk",
    "pmk": "query.pmk",
    "pmk_cells": "query.pmk",
    "level_shifters": "query.pmk",
    "isolation_cells": "query.pmk",
    "get_clocks": "query.cts_clocks",
    "cts_clocks": "query.cts_clocks",
    "get_sinks": "query.cts_sinks",
    "cts_sinks": "query.cts_sinks",
    "get_hotspots": "query.hotspots",
    "hotspots": "query.hotspots",
    "get_metrics": "query.metrics",
    "metrics": "query.metrics",
    "cell_composition": "query.cell_composition",
    "get_cell_composition": "query.cell_composition",
    "combi_ff": "query.cell_composition",
    "ff_ratio": "query.cell_composition",
    "ff_area": "query.cell_composition",
    "cell_breakdown": "query.cell_composition",
    "combi_vs_ff": "query.cell_composition",
    "query.ff_ratio": "query.cell_composition",
    "query.combi_ff": "query.cell_composition",
    "get_bounds_oob": "query.bounds_oob",
    "bounds_oob": "query.bounds_oob",
    "region_utilization": "query.region_utilization",
    "region_util": "query.region_utilization",
    "area_utilization": "query.region_utilization",
    "area_util": "query.region_utilization",
    "std_utilization": "query.region_utilization",
    "get_region_util": "query.region_utilization",
    "instance_utilization": "query.instance_utilization",
    "instance_util": "query.instance_utilization",
    "module_utilization": "query.instance_utilization",
    "module_util": "query.instance_utilization",
    "get_instance_util": "query.instance_utilization",
    "get_steps": "query.steps",
    "steps": "query.steps",
    "get_versions": "query.versions",
    "versions": "query.versions",
    "sandbox_drc": "query.sandbox_drc",
    "placement_brief": "query.placement_brief",
    "get_placement_brief": "query.placement_brief",
    "analyze_placement": "query.placement_brief",
    "placement_qor": "query.placement_brief",
    "auto_place_status": "query.auto_place_status",
    "placement_candidates": "query.auto_place_status",
    "auto_place_golden_pool": "query.auto_place_golden_pool",
    "golden_pool": "query.auto_place_golden_pool",
    "golden_fp_pool": "query.auto_place_golden_pool",
    "golden_loo": "query.auto_place_golden_pool",
    "golden_playbook": "query.auto_place_golden_pool",
    "mini_drc": "query.mini_drc_report",
    "mini_drc_report": "query.mini_drc_report",
    "browser_drc": "query.mini_drc_report",
    "checklist_views": "query.checklist_views",
    "get_blockages": "query.blockages",
    "blockages": "query.blockages",
    "cts_details": "query.cts_details",
    "cts_longest_paths": "query.cts_details",
    "scan_summary": "query.scan_summary",
    "get_scan": "query.scan_summary",
    "scan": "query.scan_summary",
    "occ_clusters": "query.scan_occ_clusters",
    "get_occ": "query.scan_occ_clusters",
    "occ": "query.scan_occ_clusters",
    "scan_occ": "query.scan_occ_clusters",
    "scan_chains": "query.scan_chains",
    "get_scan_chains": "query.scan_chains",
    "long_hops": "query.scan_chains",
    "scan_elements": "query.scan_elements",
    "get_scan_elements": "query.scan_elements",
    "edt": "query.scan_elements",
    "wbr": "query.scan_elements",
    "lockup": "query.scan_elements",
    "net_routes_diff": "query.net_routes_diff",
    "routes_diff": "query.net_routes_diff",
    "eco_diff": "query.net_routes_diff",
    "net_route_info": "query.net_route_info",
    "route_info": "query.net_route_info",
    "wire_info": "query.net_route_info",
    "inspect_net": "query.net_route_info",
    "inspect_wire": "query.net_route_info",
    "flylines": "query.flylines",
    "data_flyline": "query.flylines",
    "get_flylines": "query.flylines",
    "connectivity": "query.flylines",
    "fanin_fanout": "query.flylines",
    "datapath_flow": "query.datapath_flow",
    "mermaid_datapath": "query.datapath_flow",
    "datapath_analysis": "query.datapath_flow",
    "datapath_detours": "query.datapath_flow",
    "schematic_cone": "query.schematic_cone",
    "trace_cone": "query.schematic_cone",
    "get_schematic": "query.schematic_cone",
    "verdi_trace": "query.schematic_cone",
    "route_matched_pins": "query.route_matched_pins",
    "matched_pins": "query.route_matched_pins",
    "pt_paths": "query.pt_paths",
    "get_pt_paths": "query.pt_paths",
    "review_items": "query.review_items",
    "get_review_pins": "query.review_items",
    "workspace_catalog": "query.workspace_catalog",
    "get_presets": "query.workspace_catalog",
    "get_uploads": "query.workspace_catalog",
    "ppa_deltas": "query.ppa_deltas",
    "get_ppa_deltas": "query.ppa_deltas",
    "power_deltas": "query.ppa_deltas",
    "ppa_triage": "query.ppa_triage",
    "get_ppa_triage": "query.ppa_triage",
    "triage_findings": "query.ppa_triage",
    "ppa_tracking": "query.ppa_tracking",
    "get_ppa_tracking": "query.ppa_tracking",
}

_CELL_TYPE_ALIASES: dict[str, str] = {
    "all": "all", "전체": "all", "*": "all",
    "macro": "macro", "macros": "macro", "hard_macro": "macro", "hardmacro": "macro", "매크로": "macro",
    "sram": "sram", "memory": "sram", "mem": "sram", "메모리": "sram",
    "ip": "macro", "hard_ip": "macro", "hardip": "macro", "하드ip": "macro",
    "ff": "ff", "flipflop": "ff", "flip_flop": "ff", "flop": "ff", "dff": "ff", "reg": "ff", "register": "ff", "플립플롭": "ff",
    "lat": "lat", "latch": "lat", "래치": "lat",
    "seq": "seq", "sequential": "seq", "ff_lat": "seq", "ff+lat": "seq",
    "normal": "normal", "std": "normal", "stdcell": "normal", "std_cell": "normal", "comb": "normal", "combinational": "normal", "normal_cell": "normal", "일반": "normal", "일반셀": "normal",
}

_NET_TYPE_ALIASES: dict[str, str] = {
    "all": "all", "전체": "all",
    "signal": "signal", "data": "signal", "route": "signal", "routed": "signal", "신호": "signal",
    "clock": "clock", "clk": "clock", "cts": "clock", "클럭": "clock",
    "bus": "bus", "top_bus": "bus", "버스": "bus",
}

_PIN_SCOPE_ALIASES: dict[str, str] = {
    "all": "all", "전체": "all",
    "port": "port", "ports": "port", "io": "port", "top": "port", "block": "port", "포트": "port",
    "macro": "macro", "macros": "macro", "sram": "macro", "매크로": "macro",
    "cell": "cell", "cells": "cell", "std": "cell", "stdcell": "cell", "셀": "cell",
}

_PIN_DIR_ALIASES: dict[str, str] = {
    "input": "INPUT", "in": "INPUT", "i": "INPUT", "입력": "INPUT",
    "output": "OUTPUT", "out": "OUTPUT", "o": "OUTPUT", "출력": "OUTPUT",
    "inout": "INOUT", "io": "INOUT", "bi": "INOUT", "양방향": "INOUT",
    "feedthru": "FEEDTHRU", "feedthrough": "FEEDTHRU",
}

_PIN_SIDE_ALIASES: dict[str, str] = {
    "l": "L", "left": "L", "west": "L", "w": "L", "좌": "L", "왼쪽": "L", "서": "L",
    "r": "R", "right": "R", "east": "R", "e": "R", "우": "R", "오른쪽": "R", "동": "R",
    "b": "B", "bottom": "B", "south": "B", "s": "B", "하": "B", "아래": "B", "남": "B",
    "t": "T", "top": "T", "north": "T", "n": "T", "상": "T", "위": "T", "북": "T",
}


def _unwrap_tool_call_dict(raw: dict[str, Any]) -> dict[str, Any]:
    """Flatten OpenAI/function-call-style dicts like {tool:'get_cells', args:{...}} or {function:{name,arguments}}."""
    out = dict(raw)
    fn = out.get("function")
    if isinstance(fn, dict):
        out.pop("function", None)
        for k, v in fn.items():
            if k not in out:
                out[k] = v
    for nested_k in ("args", "arguments", "params", "parameters", "input"):
        nested = out.get(nested_k)
        if isinstance(nested, dict):
            out.pop(nested_k, None)
            for k, v in nested.items():
                if k not in out:
                    out[k] = v
        elif isinstance(nested, str) and nested.strip().startswith("{"):
            parsed = _try_parse_json_relaxed(nested.strip())
            if isinstance(parsed, dict):
                out.pop(nested_k, None)
                for k, v in parsed.items():
                    if k not in out:
                        out[k] = v
    return out


def _looks_like_query_name(raw_name: Any, workspace_mode: str) -> bool:
    if not isinstance(raw_name, str) or not raw_name.strip():
        return False
    low = raw_name.strip().lower()
    if workspace_mode == "top_planner":
        return low.startswith("query.") or low in {
            "top_diagnose", "diagnose", "top_blocks", "top_buses", "top_catalog",
        }
    return low.startswith("query.") or low in _REVIEW_QUERY_ALIASES or low in ALLOWED_QUERY_TYPES


def _normalize_keys_dict(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in raw.items():
        if not isinstance(k, str):
            continue
        mapped = _COMMON_SNAKE_TO_CAMEL.get(k, k)
        if mapped not in out or k == mapped:
            out[mapped] = v
    return out


def _normalize_weak_model_envelope(raw: dict[str, Any], workspace_mode: str) -> tuple[dict[str, Any], bool]:
    """Normalize structural slips frequently made by small/weak internal LLMs."""
    repaired = bool(raw.get("_weak_repaired"))
    obj = {k: v for k, v in raw.items() if k != "_weak_repaired"}

    # Unwrap common weak-model nested wrapper objects: {"plan": {...}}, {"response": {...}}, {"result": {...}}
    if "mode" not in obj and "actions" not in obj and "queries" not in obj and "type" not in obj:
        for wrap_key in ("plan", "response", "result", "output", "data"):
            inner = obj.get(wrap_key)
            if isinstance(inner, dict) and any(
                k in inner for k in ("mode", "actions", "action", "queries", "query", "reply", "clarification", "unsupported", "type")
            ):
                obj = dict(inner)
                repaired = True
                break

    # Bare action or bare query returned at top level (no envelope wrapper)
    if "mode" not in obj and any(isinstance(obj.get(k), str) for k in ("type", "tool", "function", "command", "cmd")):
        t = str(obj.get("type") or obj.get("tool") or obj.get("function") or obj.get("command") or obj.get("cmd") or "").strip()
        if _looks_like_query_name(t, workspace_mode):
            return {"mode": "query", "queries": [obj], "reply": "로컬 도면 데이터를 조회합니다."}, True
        return {"mode": "execute", "actions": [obj], "reply": "요청한 작업을 실행합니다."}, True

    # Promote singular action / query / tool_calls into lists
    if "actions" not in obj and isinstance(obj.get("action"), dict):
        obj["actions"] = [obj.pop("action")]
        repaired = True
    if "queries" not in obj and isinstance(obj.get("query"), dict):
        obj["queries"] = [obj.pop("query")]
        repaired = True
    if "queries" not in obj and "actions" not in obj and isinstance(obj.get("tool_calls"), list) and obj["tool_calls"]:
        tc = obj.pop("tool_calls")
        def _tc_name(item: Any) -> Any:
            if not isinstance(item, dict):
                return None
            fn = item.get("function")
            if isinstance(fn, dict) and fn.get("name"):
                return fn.get("name")
            return item.get("type") or item.get("tool") or item.get("command") or item.get("name") or (fn if isinstance(fn, str) else None)
        if all(_looks_like_query_name(_tc_name(x), workspace_mode) for x in tc):
            obj["queries"] = tc
        else:
            obj["actions"] = tc
        repaired = True

    # Auto-convert query tools mistakenly placed inside `actions` (common corporate-LLM slip)
    if isinstance(obj.get("actions"), list) and obj["actions"] and not obj.get("queries"):
        all_are_queries = True
        for item in obj["actions"]:
            if not isinstance(item, dict):
                all_are_queries = False
                break
            flat = _unwrap_tool_call_dict(item)
            cand_name = flat.get("type") or flat.get("query") or flat.get("tool") or flat.get("action") or flat.get("name") or flat.get("command")
            if not _looks_like_query_name(cand_name, workspace_mode):
                all_are_queries = False
                break
        if all_are_queries:
            obj["queries"] = obj.pop("actions")
            obj["mode"] = "query"
            repaired = True

    # Reply key fallbacks
    if "reply" not in obj:
        for alt_k in ("message", "answer", "response", "text", "summary"):
            if isinstance(obj.get(alt_k), str) and obj[alt_k].strip():
                obj["reply"] = obj[alt_k].strip()
                repaired = True
                break

    # Mode alias or inference
    raw_mode = obj.get("mode")
    if isinstance(raw_mode, str):
        mapped = _MODE_ALIASES.get(raw_mode.strip().lower())
        if mapped:
            if mapped != raw_mode:
                repaired = True
            obj["mode"] = mapped
    elif raw_mode is None:
        if isinstance(obj.get("actions"), list) and obj["actions"]:
            obj["mode"] = "execute"
            repaired = True
        elif isinstance(obj.get("queries"), list) and obj["queries"]:
            obj["mode"] = "query"
            repaired = True
        elif isinstance(obj.get("clarification"), dict) or isinstance(obj.get("question"), str):
            obj["mode"] = "clarify"
            repaired = True
        elif isinstance(obj.get("unsupported"), dict) or isinstance(obj.get("reason_code"), str):
            obj["mode"] = "unsupported"
            repaired = True
        elif isinstance(obj.get("reply"), str) and obj["reply"].strip():
            obj["mode"] = "reply"
            repaired = True

    # Lift top-level question/options into clarification
    if obj.get("mode") == "clarify" and not isinstance(obj.get("clarification"), dict):
        if isinstance(obj.get("question"), str) or isinstance(obj.get("options"), list):
            obj["clarification"] = {
                "question": obj.get("question") or obj.get("reply") or "세부 대상을 선택해 주세요.",
                "reason": obj.get("reason") or "ambiguous_target",
                "options": obj.get("options") if isinstance(obj.get("options"), list) else [],
                "allow_free_text": True,
            }
            repaired = True

    # Lift top-level reason_code/missing_requirement into unsupported
    if obj.get("mode") == "unsupported" and not isinstance(obj.get("unsupported"), dict):
        if isinstance(obj.get("reason_code"), str) or isinstance(obj.get("missing_requirement"), str):
            obj["unsupported"] = {
                "reason_code": obj.get("reason_code") or "capability_not_supported",
                "missing_requirement": obj.get("missing_requirement") or obj.get("reply") or "지원하지 않는 작업입니다.",
                "alternatives": obj.get("alternatives") if isinstance(obj.get("alternatives"), list) else [],
            }
            repaired = True

    _ = workspace_mode
    return obj, repaired


def _normalize_weak_action_dict(raw: Any, workspace_mode: str) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    flat = _unwrap_tool_call_dict(raw)
    if isinstance(flat.get("function"), dict):
        fn = flat.pop("function")
        flat = _unwrap_tool_call_dict({**fn, **flat})
    norm = _normalize_keys_dict(flat)
    raw_type = norm.get("type") or norm.get("action") or norm.get("tool") or norm.get("command") or norm.get("cmd") or norm.get("name")
    if not isinstance(raw_type, str) or not raw_type.strip():
        return None
    atype = raw_type.strip().lower()
    if workspace_mode == "top_planner":
        if "." not in atype and f"top.{atype}" in ALLOWED_TOP_ACTION_TYPES:
            atype = f"top.{atype}"
        elif "." not in atype and f"top.{atype}" in _TOP_ACTION_ALIASES:
            atype = _TOP_ACTION_ALIASES[f"top.{atype}"]
        else:
            atype = _TOP_ACTION_ALIASES.get(atype, atype)
    else:
        review_aliases = {
            "heatmap": "heatmap.set",
            "set_heatmap": "heatmap.set",
            "fit": "camera.fit",
            "fit_view": "camera.fit",
            "zoom_fit": "camera.fit",
            "focus_cell": "camera.focus_cell",
            "select_cell": "camera.focus_cell",
            "find_cell": "camera.focus_cell",
            "goto_cell": "camera.focus_cell",
            "focus_macro": "camera.focus_macro",
            "focus_module": "camera.focus_module",
            "focus_point": "camera.focus_point",
            "focus_bbox": "camera.focus_bbox",
            "zoom_to": "camera.focus_bbox" if "bbox" in norm else ("camera.focus_point" if ("x" in norm and "y" in norm) else "camera.focus_cell"),
            "goto": "camera.focus_bbox" if "bbox" in norm else ("camera.focus_point" if ("x" in norm and "y" in norm) else "camera.focus_cell"),
            "focus": "camera.focus_bbox" if "bbox" in norm else ("camera.focus_point" if ("x" in norm and "y" in norm) else "camera.focus_cell"),
            "compare": "split.compare",
            "pack_grid": "sandbox.pack_grid",
            "unplace": "sandbox.unplace",
            "unplace_macros": "sandbox.unplace",
            "macro_unplace": "sandbox.unplace",
            "macros.unplace": "sandbox.unplace",
            "macro.unplace": "sandbox.unplace",
            "stage_macros": "sandbox.unplace",
            "auto_place": "sandbox.auto_place",
            "autoplace": "sandbox.auto_place",
            "auto_place_macros": "sandbox.auto_place",
            "place_macros": "sandbox.auto_place",
            "macro_place": "sandbox.auto_place",
            "macros.auto_place": "sandbox.auto_place",
            "macro.auto_place": "sandbox.auto_place",
            "smart_place": "sandbox.auto_place",
            "arrange_macros": "sandbox.auto_place",
            "swap_macros": "sandbox.swap",
            "macro_swap": "sandbox.swap",
            "swap_sram": "sandbox.swap",
            "swap_srams": "sandbox.swap",
            "sandbox_swap": "sandbox.swap",
            "swap_positions": "sandbox.swap",
            "exchange_macros": "sandbox.swap",
            "macros.swap": "sandbox.swap",
            "macro.swap": "sandbox.swap",
            "set_layers": "view.set_layers",
            "highlight": "color.apply",
            "color": "color.apply",
            "paint": "color.apply",
            "highlight_modules": "color.apply",
            "color_modules": "color.apply",
            "modules.highlight": "color.apply",
            "modules.create_group": "color.apply",
            "highlight_macros": "color.apply",
            "color_macros": "color.apply",
            "paint_macros": "color.apply",
            "highlight_sram": "color.apply",
            "highlight_srams": "color.apply",
            "color_sram": "color.apply",
            "color_srams": "color.apply",
            "paint_sram": "color.apply",
            "paint_srams": "color.apply",
            "macro.highlight": "color.apply",
            "macro.color": "color.apply",
            "macros.color": "color.apply",
            "macros.highlight": "color.apply",
            "macros.create_group": "color.apply",
            "modules.color_all": "color.apply",
            "color_all": "color.apply",
            "modules.clear": "color.clear",
            "clear_highlight": "color.clear",
            "clear_color": "color.clear",
            "clear_colors": "color.clear",
            "measure": "ruler.measure",
            "add_pin": "review.add_pin",
            "save_target_lvt": "heatmap.save_target_lvt",
            "set_pins": "pins.set_state",
            "show_pins": "pins.set_state",
            "set_pmk": "pmk.set_state",
            "show_pmk": "pmk.set_state",
            "pmk.toggle": "pmk.set_state",
            "share_link": "view.copy_share_link",
            "copy_link": "view.copy_share_link",
            "copy_share_link": "view.copy_share_link",
            "share.copy_link": "view.copy_share_link",
            "view.share_link": "view.copy_share_link",
            "permalink": "view.copy_share_link",
            "pmk_overlay": "pmk.set_state",
            "set_routes": "routes.set_state",
            "show_routes": "routes.set_state",
            "search_routes": "routes.search",
            "search_nets": "routes.search",
            "focus_matched_pin": "routes.focus_pin",
            "set_flyline": "flyline.set_state",
            "show_flyline": "flyline.set_state",
            "show_flylines": "flyline.set_state",
            "toggle_flyline": "flyline.set_state",
            "data_flyline": "flyline.set_state",
            "open_schematic": "schematic.open_split",
            "open_schematic_split": "schematic.open_split",
            "schematic_split": "schematic.open_split",
            "trace_schematic": "schematic.trace",
            "schematic_trace": "schematic.trace",
            "verdi_trace": "schematic.trace",
            "filter_cells": "cells.set_filter",
            "select_cells": "cells.select",
            "select_modules": "cells.select",
            "select_module": "cells.select",
            "modules.select": "cells.select",
            "module.select": "cells.select",
            "cells.paint": "color.apply",
            "paint_cells": "color.apply",
            "color_cells": "color.apply",
            "clear_cells": "cells.clear_highlight",
            "modules.manage": "color.manage",
            "manage_module": "color.manage",
            "manage_group": "color.manage",
            "open_cts_tree": "cts.open_tree_split",
            "cts_tree_split": "cts.open_tree_split",
            "set_scan": "scan.set_state",
            "show_scan": "scan.set_state",
            "scan.toggle": "scan.set_state",
            "scan_overlay": "scan.set_state",
            "focus_occ": "scan.focus_occ_cluster",
            "focus_occ_cluster": "scan.focus_occ_cluster",
            "focus_scan_chain": "scan.focus_chain",
            "focus_chain": "scan.focus_chain",
            "open_scan_tab": "scan.open_tab",
            "scan_tab": "scan.open_tab",
            "reorder_tabs": "tabs.reorder",
            "set_pane_view": "split.set_pane_view",
            "set_split_ratio": "split.set_ratio",
            "switch_workspace": "scope.select_workspace",
            "select_project": "scope.select_workspace",
            "select_block": "scope.select_workspace",
            "open_home": "scope.open_home",
            "go_home": "scope.open_home",
            "set_favorite": "scope.set_favorite",
            "favorite": "scope.set_favorite",
            "star": "scope.set_favorite",
            "set_top_block": "scope.set_top_block",
            "designate_top_block": "scope.set_top_block",
            "clear_top_block": "scope.set_top_block",
            "set_top": "scope.set_top_block",
            "set_layout": "ui.set_layout",
            "save_preset": "preset.save",
            "delete_preset": "preset.delete",
            "ruler_options": "ruler.set_options",
            "probe_region": "util.probe_region",
            "probe_util": "util.probe_region",
            "measure_util": "util.probe_region",
            "edit_probe": "util.edit_probe",
            "edit_util_probe": "util.edit_probe",
            "carve_probe": "util.edit_probe",
            "split_probe_edge": "util.edit_probe",
            "insert_probe_vertex": "util.edit_probe",
            "remove_probe_vertex": "util.edit_probe",
            "reset_probe_rect": "util.edit_probe",
            "clear_util_probes": "util.clear_probes",
            "clear_probes": "util.clear_probes",
            "inspect_instance_util": "util.inspect_instance",
            "instance_util": "util.inspect_instance",
            "update_bound": "bound.update",
            "edit_bound": "bound.update",
            "bound_options": "bound.set_options",
            "add_blockage": "blockage.add",
            "create_blockage": "blockage.add",
            "update_blockage": "blockage.update",
            "edit_blockage": "blockage.update",
            "remove_blockage": "blockage.remove",
            "delete_blockage": "blockage.remove",
            "clear_blockages": "blockage.remove",
            "remove_all_blockages": "blockage.remove",
            "delete_all_blockages": "blockage.remove",
            "restore_blockage": "blockage.restore",
            "restore_all_blockages": "blockage.restore",
            "focus_blockage": "blockage.focus",
            "draw_blockage": "blockage.set_draw_mode",
            "set_halo": "sandbox.set_halo",
            "macro_halo": "sandbox.set_halo",
            "set_snap": "sandbox.set_snap",
            "sandbox_undo": "sandbox.history",
            "sandbox_redo": "sandbox.history",
            "export_tcl": "sandbox.export_tcl",
            "download_tcl": "sandbox.export_tcl",
            "clean_slate_place": "auto_place.run",
            "auto_place_clean_slate": "auto_place.run",
            "run_auto_place": "auto_place.run",
            "select_candidate": "auto_place.select_candidate",
            "toggle_drc_overlay": "auto_place.toggle_drc_overlay",
            "show_mini_drc": "auto_place.toggle_drc_overlay",
            "save_decision": "auto_place.save_decision",
            "save_placement_decision": "auto_place.save_decision",
            "register_golden": "auto_place.register_golden",
            "register_golden_fp": "auto_place.register_golden",
            "unregister_golden": "auto_place.register_golden",
            "build_playbook_loo": "auto_place.build_playbook_loo",
            "build_golden_playbook": "auto_place.build_playbook_loo",
            "run_golden_loo": "auto_place.build_playbook_loo",
            "run_loo": "auto_place.build_playbook_loo",
            "save_checklist_template": "checklist.save_template",
            "manage_pin": "review.manage_pin",
            "resolve_pin": "review.manage_pin",
            "manage_ahb": "ahb.manage",
            "detect_ahb": "ahb.manage",
            "manage_datapath": "datapath.manage",
            "add_datapath": "datapath.manage",
            "import_mermaid": "datapath.import_mermaid",
            "apply_mermaid": "datapath.import_mermaid",
            "mermaid_datapath": "datapath.import_mermaid",
            "remap_mermaid_node": "datapath.import_mermaid",
            "confirm_mermaid_guess": "datapath.import_mermaid",
            "set_flow_view": "datapath.import_mermaid",
            "set_flow_step": "datapath.import_mermaid",
            "step_dataflow": "datapath.import_mermaid",
            "next_flow_step": "datapath.import_mermaid",
            "prev_flow_step": "datapath.import_mermaid",
            "extract_dataflow": "datapath.import_mermaid",
            "extract_data_flow": "datapath.import_mermaid",
            "show_dataflow": "datapath.import_mermaid",
            "set_datapath_link": "datapath.import_mermaid",
        }
        orig_atype = atype
        atype = review_aliases.get(atype, atype)
        if orig_atype == "sandbox_undo" and "direction" not in norm:
            norm["direction"] = "undo"
        elif orig_atype == "sandbox_redo" and "direction" not in norm:
            norm["direction"] = "redo"
        elif orig_atype == "detect_ahb" and "operation" not in norm:
            norm["operation"] = "auto_detect"
        elif orig_atype == "add_datapath" and "operation" not in norm:
            norm["operation"] = "add"
        elif orig_atype == "remap_mermaid_node" and "operation" not in norm:
            norm["operation"] = "remap_node"
        elif orig_atype == "confirm_mermaid_guess" and "operation" not in norm:
            norm["operation"] = "confirm_guess"
        elif orig_atype == "set_flow_view" and "operation" not in norm:
            norm["operation"] = "set_view"
        elif orig_atype in ("set_flow_step", "step_dataflow") and "operation" not in norm:
            norm["operation"] = "set_step"
        elif orig_atype == "next_flow_step":
            norm.setdefault("operation", "set_step")
            norm.setdefault("flowStep", "next")
        elif orig_atype == "prev_flow_step":
            norm.setdefault("operation", "set_step")
            norm.setdefault("flowStep", "prev")
        elif orig_atype in ("extract_dataflow", "extract_data_flow", "show_dataflow") and "operation" not in norm:
            norm["operation"] = "extract"
        elif orig_atype == "set_datapath_link" and "operation" not in norm:
            norm["operation"] = "set_link"
        elif orig_atype == "resolve_pin" and "operation" not in norm:
            norm["operation"] = "resolve"
        elif orig_atype == "clear_top_block" and "clear" not in norm:
            norm["clear"] = True
    norm["type"] = atype

    if atype == "datapath.import_mermaid":
        show_control = norm.pop("showControlEdges", None)
        if isinstance(show_control, bool):
            norm.setdefault("flowView", "all" if show_control else "data")
        if norm.get("operation") == "toggle_control":
            norm["operation"] = "set_view"
        for alias, key in (
            ("step", "flowStep"),
            ("stepIndex", "flowStep"),
            ("stepMode", "flowStepMode"),
            ("step_mode", "flowStepMode"),
            ("stepUnit", "flowStepUnit"),
            ("step_unit", "flowStepUnit"),
        ):
            if alias in norm and key not in norm:
                norm[key] = norm.pop(alias)
        if isinstance(norm.get("flowStep"), str):
            fs_low = norm["flowStep"].strip().lower()
            fs_alias = {"다음": "next", "이전": "prev", "previous": "prev", "처음": "first", "첫": "first", "마지막": "last", "끝": "last"}
            norm["flowStep"] = fs_alias.get(fs_low, fs_low)
        if isinstance(norm.get("flowStepMode"), str):
            fm_low = norm["flowStepMode"].strip().lower()
            fm_alias = {"단계": "step", "단독": "step", "single": "step", "누적": "trail", "cumulative": "trail", "전체": "all", "overview": "all"}
            norm["flowStepMode"] = fm_alias.get(fm_low, fm_low)
        if isinstance(norm.get("flowStepUnit"), str):
            fu_low = norm["flowStepUnit"].strip().lower()
            fu_alias = {"스테이지": "stage", "단계": "stage", "연결": "edge", "연결씩": "edge", "hop": "edge"}
            norm["flowStepUnit"] = fu_alias.get(fu_low, fu_low)
        if norm.get("operation") == "set_link":
            for alias, key in (("from", "fromNode"), ("to", "toNode"), ("bitWidth", "bits"), ("weight", "bits")):
                if alias in norm and key not in norm:
                    norm[key] = norm.pop(alias)

    # Normalize common weak-model string/enum variants
    if "targets" in norm and isinstance(norm["targets"], str) and norm["targets"].strip():
        norm["targets"] = [norm["targets"].strip()]
    if atype == "sandbox.unplace":
        if "direction" in norm and "side" not in norm:
            norm["side"] = norm.pop("direction")
        if isinstance(norm.get("side"), str):
            _side_map = {
                "b": "bottom", "s": "bottom", "south": "bottom", "아래": "bottom", "아래쪽": "bottom", "하단": "bottom",
                "r": "right", "e": "right", "east": "right", "오른쪽": "right", "우측": "right",
                "t": "top", "n": "top", "north": "top", "위": "top", "위쪽": "top", "상단": "top",
                "l": "left", "w": "left", "west": "left", "왼쪽": "left", "좌측": "left",
            }
            sk = norm["side"].strip().lower()
            norm["side"] = _side_map.get(sk, sk)
    if atype == "sandbox.auto_place":
        if "gapUm" in norm and "channelGapUm" not in norm:
            norm["channelGapUm"] = norm.pop("gapUm")
        if "marginUm" in norm and "edgeMarginUm" not in norm:
            norm["edgeMarginUm"] = norm.pop("marginUm")
        if isinstance(norm.get("edges"), str) and norm["edges"].strip():
            norm["edges"] = [norm["edges"].strip()]
        if isinstance(norm.get("edges"), list):
            _edge_map = {
                "l": "left", "w": "left", "west": "left", "왼쪽": "left", "좌": "left", "좌측": "left",
                "r": "right", "e": "right", "east": "right", "오른쪽": "right", "우": "right", "우측": "right",
                "t": "top", "n": "top", "north": "top", "위": "top", "위쪽": "top", "상": "top", "상단": "top",
                "b": "bottom", "s": "bottom", "south": "bottom", "아래": "bottom", "아래쪽": "bottom", "하": "bottom", "하단": "bottom",
            }
            norm["edges"] = [_edge_map.get(str(x).strip().lower(), str(x).strip().lower()) for x in norm["edges"]]
        if "zone_plan" in norm and "zonePlan" not in norm:
            norm["zonePlan"] = norm.pop("zone_plan")
        if "zones" in norm and "zonePlan" not in norm:
            norm["zonePlan"] = norm.pop("zones")
        if "optimize_for" in norm and "optimizeFor" not in norm:
            norm["optimizeFor"] = norm.pop("optimize_for")
        if str(norm.get("optimizeFor") or "").strip().lower() in ("flyline", "flylines", "data_flyline"):
            norm.pop("optimizeFor")
            norm.setdefault("flyline", True)
        fly = norm.get("flyline")
        if fly is True:
            norm["flyline"] = {}
        elif isinstance(fly, str):
            norm["flyline"] = {"direction": fly}
        if isinstance(norm.get("flyline"), dict):
            fly = dict(norm["flyline"])
            if "data_pins" in fly and "dataPins" not in fly:
                fly["dataPins"] = fly.pop("data_pins")
            if isinstance(fly.get("dataPins"), str):
                fly["dataPins"] = [fly["dataPins"]]
            _fly_dir_map = {"input": "fanin", "in": "fanin", "입력": "fanin", "output": "fanout", "out": "fanout", "출력": "fanout"}
            fd = str(fly.get("direction") or "").strip().lower()
            fly["direction"] = _fly_dir_map.get(fd, fd)
            _fly_basis_map = {"dataflow": "netlist", "flow": "netlist", "mermaid": "diagram", "datapath": "diagram", "cells": "placed", "def": "placed"}
            fb = str(fly.get("basis") or "").strip().lower()
            fly["basis"] = _fly_basis_map.get(fb, fb)
            norm["flyline"] = fly
        for alias in ("max_stack", "tiers", "maxTiers", "stack"):
            if alias in norm and "maxStack" not in norm:
                norm["maxStack"] = norm.pop(alias)
        if str(norm.get("optimizeFor") or "").strip().lower() in ("dataflow", "data_flow"):
            norm.pop("optimizeFor")
            norm.setdefault("flyline", {"direction": "both", "basis": "netlist"})
        if "pin_channel_um" in norm and "pinChannelUm" not in norm:
            norm["pinChannelUm"] = norm.pop("pin_channel_um")
        if isinstance(norm.get("zonePlan"), list):
            _z_edge_map = {
                "l": "left", "w": "left", "west": "left", "왼쪽": "left", "좌": "left", "좌측": "left",
                "r": "right", "e": "right", "east": "right", "오른쪽": "right", "우": "right", "우측": "right",
                "t": "top", "n": "top", "north": "top", "위": "top", "위쪽": "top", "상": "top", "상단": "top",
                "b": "bottom", "s": "bottom", "south": "bottom", "아래": "bottom", "아래쪽": "bottom", "하": "bottom", "하단": "bottom",
            }
            fixed_zp = []
            for it in norm["zonePlan"]:
                if isinstance(it, dict):
                    cp = dict(it)
                    if "cluster" in cp and "target" not in cp:
                        cp["target"] = cp.pop("cluster")
                    if "group" in cp and "target" not in cp:
                        cp["target"] = cp.pop("group")
                    if "wall" in cp and "edge" not in cp:
                        cp["edge"] = cp.pop("wall")
                    if "side" in cp and "edge" not in cp:
                        cp["edge"] = cp.pop("side")
                    if isinstance(cp.get("edge"), str):
                        ek = cp["edge"].strip().lower()
                        cp["edge"] = _z_edge_map.get(ek, ek)
                    fixed_zp.append(cp)
            norm["zonePlan"] = fixed_zp
    if atype == "sandbox.swap":
        for tk in ("targetsA", "targetsB"):
            if tk in norm and isinstance(norm[tk], str) and norm[tk].strip():
                norm[tk] = [norm[tk].strip()]
        _swap_side_keys = {
            "left", "l", "w", "west", "왼쪽", "좌", "좌측", "좌반", "왼쪽절반",
            "right", "r", "e", "east", "오른쪽", "우", "우측", "우반", "오른쪽절반",
            "top", "t", "n", "north", "위", "위쪽", "상", "상단", "상반",
            "bottom", "b", "s", "south", "아래", "아래쪽", "하", "하단", "하반",
            "top_left", "topleft", "nw", "좌상", "좌상단", "왼쪽위",
            "top_right", "topright", "ne", "우상", "우상단", "오른쪽위",
            "bottom_left", "bottomleft", "sw", "좌하", "좌하단", "왼쪽아래",
            "bottom_right", "bottomright", "se", "우하", "우하단", "오른쪽아래",
        }
        if not norm.get("targetsA") and not norm.get("targetsB") and not norm.get("sideA") and not norm.get("sideB"):
            for pair_a, pair_b in (("from", "to"), ("a", "b"), ("source", "target"), ("left", "right")):
                va, vb = norm.get(pair_a), norm.get(pair_b)
                if va is not None and vb is not None:
                    if isinstance(va, str) and va.strip().lower().replace("-", "_").replace(" ", "") in _swap_side_keys:
                        norm["sideA"] = va.strip()
                    elif isinstance(va, list):
                        norm["targetsA"] = va
                    elif isinstance(va, str) and va.strip():
                        norm["targetsA"] = [va.strip()]
                    if isinstance(vb, str) and vb.strip().lower().replace("-", "_").replace(" ", "") in _swap_side_keys:
                        norm["sideB"] = vb.strip()
                    elif isinstance(vb, list):
                        norm["targetsB"] = vb
                    elif isinstance(vb, str) and vb.strip():
                        norm["targetsB"] = [vb.strip()]
                    break
            if (
                not norm.get("targetsA")
                and not norm.get("targetsB")
                and not norm.get("sideA")
                and not norm.get("sideB")
                and isinstance(norm.get("targets"), list)
                and len(norm["targets"]) == 2
            ):
                t0, t1 = norm["targets"][0], norm["targets"][1]
                if isinstance(t0, str) and t0.strip() and isinstance(t1, str) and t1.strip():
                    norm["targetsA"] = [t0.strip()]
                    norm["targetsB"] = [t1.strip()]
        if not norm.get("kind"):
            raw_t_low = str(raw_type).strip().lower()
            if "sram" in raw_t_low:
                norm["kind"] = "sram"
    if "patterns" in norm and isinstance(norm["patterns"], str) and norm["patterns"].strip():
        norm["patterns"] = [norm["patterns"].strip()]
    # Adapt legacy coloring action names (macros.highlight, modules.color_all, cells.paint, etc.) into unified color.*
    raw_t_low = str(raw_type).strip().lower()
    if raw_t_low in {"select_modules", "select_module", "modules.select", "module.select"}:
        norm.setdefault("scope", "module")
        if not norm.get("modules") and not norm.get("allTopModules") and not norm.get("all_top_modules"):
            for alt_mk in ("patterns", "targets", "paths", "module", "path"):
                val = norm.get(alt_mk)
                if isinstance(val, str) and val.strip():
                    norm["modules"] = [val.strip()]
                    break
                if isinstance(val, list) and val:
                    norm["modules"] = val
                    break
    if atype == "cells.select":
        if "all_top_modules" in norm and "allTopModules" not in norm:
            norm["allTopModules"] = norm.pop("all_top_modules")
        if (norm.get("modules") or norm.get("allTopModules")) and not norm.get("scope"):
            norm["scope"] = "module"
    if raw_t_low in {"modules.color_all", "color_all"}:
        if _coerce_bool(norm.get("enabled")) is False:
            atype = "color.clear"
            norm["type"] = atype
            norm.setdefault("scope", "modules")
        else:
            atype = "color.apply"
            norm["type"] = atype
            norm.setdefault("target", "all_modules")
    elif raw_t_low in {"cells.paint", "paint_cells", "color_cells"}:
        act_op = str(norm.get("action") or norm.get("operation") or "").strip().lower()
        if act_op == "clear_all":
            atype = "color.clear"
            norm["type"] = atype
            norm["scope"] = "cells"
        elif act_op == "unpaint":
            atype = "color.clear"
            norm["type"] = atype
            norm["scope"] = "selected"
        elif act_op == "clear_color":
            atype = "color.clear"
            norm["type"] = atype
            norm["scope"] = "color"
        elif act_op in {"select_color", "focus_selected"}:
            atype = "color.manage"
            norm["type"] = atype
            norm["operation"] = act_op
        else:
            atype = "color.apply"
            norm["type"] = atype
            if "focus" in norm and "focusFirst" not in norm:
                norm["focusFirst"] = norm["focus"]
            if not norm.get("target"):
                has_cell_sel = any(norm.get(k) for k in ("patterns", "pattern", "names", "bbox", "module", "cellType"))
                norm["target"] = norm.get("cellType") or ("cell" if has_cell_sel else "selected")
    if atype == "color.apply":
        if not norm.get("patterns"):
            for alt_pk in ("pattern", "names", "cells", "macros", "targets", "insts"):
                val = norm.get(alt_pk)
                if isinstance(val, str) and val.strip():
                    norm["patterns"] = [val.strip()]
                    break
                if isinstance(val, list) and val:
                    norm["patterns"] = val
                    break
        if not norm.get("target"):
            if "sram" in raw_t_low:
                norm["target"] = "sram"
            elif norm.get("kind"):
                norm["target"] = norm["kind"]
            elif norm.get("cellType"):
                norm["target"] = norm["cellType"]
            elif "macro" in raw_t_low:
                norm["target"] = "macro"
    if atype in {"blockage.remove", "blockage.restore"} and not norm.get("target"):
        if raw_t_low in {"clear_blockages", "remove_all_blockages", "delete_all_blockages", "restore_all_blockages"}:
            norm["target"] = "all"
    if "layout" in norm and isinstance(norm["layout"], str):
        mapped_l = _KO_LAYOUT_MAP.get(norm["layout"].strip().lower())
        if mapped_l:
            norm["layout"] = mapped_l
    if "edge" in norm and isinstance(norm["edge"], str):
        mapped_e = _KO_ALIGN_MAP.get(norm["edge"].strip().lower())
        if mapped_e:
            norm["edge"] = mapped_e
    if "corner" in norm and isinstance(norm["corner"], str):
        c_raw = norm["corner"].strip().lower().replace("-", "_").replace(" ", "")
        if workspace_mode == "top_planner":
            mapped_c = _KO_CORNER_MAP.get(c_raw)
            if mapped_c:
                norm["corner"] = mapped_c
        else:
            rev_corner = {
                "좌하단": "bottom_left", "왼쪽아래": "bottom_left", "sw": "bottom_left",
                "좌상단": "top_left", "왼쪽위": "top_left", "nw": "top_left",
                "우하단": "bottom_right", "오른쪽아래": "bottom_right", "se": "bottom_right",
                "우상단": "top_right", "오른쪽위": "top_right", "ne": "top_right",
                "왼쪽": "left", "오른쪽": "right", "위": "top", "아래": "bottom",
            }.get(c_raw)
            if rev_corner:
                norm["corner"] = rev_corner

    if workspace_mode == "top_planner":
        if "inst" not in norm:
            for alt in ("block", "target", "name"):
                if isinstance(norm.get(alt), str) and norm[alt].strip():
                    if atype not in {"top.set_die", "top.save_plan", "top.delete_plan", "top.select_saved_plan"}:
                        norm["inst"] = norm[alt].strip()
                        break
        if atype == "top.set_view":
            if "snapGridUm" not in norm and "gridUm" in norm:
                norm["snapGridUm"] = norm.pop("gridUm")
            if isinstance(norm.get("layers"), dict):
                # Weak-model spellings of the name-display layers (keys compared without case, _ or -).
                layer_alias = {
                    "macronames": "macroLabels", "macrolabel": "macroLabels", "macrolabels": "macroLabels",
                    "iplabels": "macroLabels", "ipnames": "macroLabels",
                    "hardiplabels": "macroLabels", "hardipnames": "macroLabels",
                    "leafname": "leafNames", "leafnames": "leafNames", "leafonly": "leafNames",
                    "pad": "pads", "sourcedrawing": "drawing", "underlay": "drawing", "visio": "drawing",
                    "shortnames": "leafNames", "cellnameonly": "leafNames", "leafcellname": "leafNames",
                }
                norm["layers"] = {
                    layer_alias.get(str(k).strip().lower().replace("-", "").replace("_", ""), k): v
                    for k, v in norm["layers"].items()
                }
            if isinstance(norm.get("tool"), str):
                t_raw = norm["tool"].strip().lower().replace("-", "_").replace(" ", "")
                norm["tool"] = {
                    "inspect": "inspect", "select": "inspect", "view": "inspect",
                    "default": "inspect", "readonly": "inspect", "read_only": "inspect",
                    "선택": "inspect", "보기": "inspect", "기본": "inspect", "조회": "inspect",
                    "place": "place", "move": "place", "edit": "place", "placement": "place",
                    "sandbox": "place", "배치": "place", "이동": "place", "편집": "place",
                    "polygon": "polygon", "poly": "polygon", "notch": "polygon",
                    "폴리곤": "polygon", "다각형": "polygon",
                    "bus": "bus", "buses": "bus", "버스": "bus",
                    "ruler": "ruler", "measure": "ruler", "자": "ruler", "측정": "ruler", "룰러": "ruler",
                }.get(t_raw, norm["tool"].strip())
        if atype == "top.drawing":
            if "pattern" not in norm:
                for alt in ("label", "inst"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["pattern"] = norm[alt].strip()
                        break
            for key, words in (("op", _TOP_DRAWING_OP_ALIASES), ("role", _TOP_DRAWING_ROLE_ALIASES)):
                if isinstance(norm.get(key), str):
                    word = norm[key].strip().lower().replace("-", "_").replace(" ", "")
                    norm[key] = words.get(word, word)
        if atype in {"top.swap_real_db", "top.switch_to_blackbox"}:
            if "inst" not in norm and (norm.get("all") is True or norm.get("targets") == ["*"]):
                norm["inst"] = "*"
            elif isinstance(norm.get("inst"), str) and norm["inst"].strip().lower() in {"all", "전체", "모두", "전부"}:
                norm["inst"] = "*"
        if "widthUm" not in norm and "w" in norm:
            norm["widthUm"] = norm["w"]
        if "heightUm" not in norm and "h" in norm:
            norm["heightUm"] = norm["h"]
        if "targetUtilPct" not in norm and "util" in norm:
            norm["targetUtilPct"] = norm["util"]
        if "bitWidth" not in norm and "bits" in norm:
            norm["bitWidth"] = norm["bits"]
        if "srcInst" not in norm and isinstance(norm.get("from"), str):
            norm["srcInst"] = norm["from"]
        if "dstInst" not in norm and isinstance(norm.get("to"), str):
            norm["dstInst"] = norm["to"]
        if "protocol" in norm and isinstance(norm["protocol"], str):
            p = norm["protocol"].strip().upper()
            if p in ("전체", "모두", "ALL"):
                norm["protocol"] = "ALL"
            elif p in ALLOWED_TOP_PROTOCOLS:
                norm["protocol"] = p
        if "axis" in norm and isinstance(norm["axis"], str) and atype == "top.autofit_block":
            mapped_a = _KO_AUTOFIT_AXIS_MAP.get(norm["axis"].strip().lower())
            if mapped_a:
                norm["axis"] = mapped_a
        if "panes" not in norm and atype == "top.orient_block" and isinstance(norm.get("op"), str):
            op_map = {
                "flip_x": "flip_x", "flipx": "flip_x", "좌우반전": "flip_x", "좌우미러": "flip_x", "my": "flip_x", "mirror_x": "flip_x",
                "flip_y": "flip_y", "flipy": "flip_y", "상하반전": "flip_y", "상하미러": "flip_y", "mx": "flip_y", "mirror_y": "flip_y",
                "rotate_90": "rotate_90", "rotate": "rotate_90", "rotate_ccw": "rotate_90", "ccw": "rotate_90", "ccw90": "rotate_90", "반시계": "rotate_90", "반시계방향": "rotate_90", "회전": "rotate_90", "90": "rotate_90", "r90": "rotate_90",
                "rotate_cw": "rotate_cw", "rotate_90_cw": "rotate_cw", "cw": "rotate_cw", "cw90": "rotate_cw", "시계": "rotate_cw", "시계방향": "rotate_cw", "r270": "rotate_cw",
                "rotate_180": "rotate_180", "180": "rotate_180", "180도": "rotate_180", "r180": "rotate_180",
                "set": "set",
            }
            m_op = op_map.get(norm["op"].strip().lower())
            if m_op:
                norm["op"] = m_op
    else:
        if atype == "sandbox.orient" and isinstance(norm.get("op"), str):
            op_map = {
                "flip_x": "flip_x", "flipx": "flip_x", "좌우반전": "flip_x", "좌우미러": "flip_x", "my": "flip_x", "mirror_x": "flip_x",
                "flip_y": "flip_y", "flipy": "flip_y", "상하반전": "flip_y", "상하미러": "flip_y", "mx": "flip_y", "mirror_y": "flip_y",
                "rotate_90": "rotate_90", "rotate": "rotate_90", "rotate_ccw": "rotate_90", "ccw": "rotate_90", "ccw90": "rotate_90", "반시계": "rotate_90", "반시계방향": "rotate_90", "회전": "rotate_90", "90": "rotate_90", "r90": "rotate_90",
                "rotate_cw": "rotate_cw", "rotate_90_cw": "rotate_cw", "cw": "rotate_cw", "cw90": "rotate_cw", "시계": "rotate_cw", "시계방향": "rotate_cw", "r270": "rotate_cw",
                "rotate_180": "rotate_180", "180": "rotate_180", "180도": "rotate_180", "r180": "rotate_180",
                "set": "set",
            }
            m_op = op_map.get(norm["op"].strip().lower())
            if m_op:
                norm["op"] = m_op
        if atype == "tool.set" and isinstance(norm.get("tool"), str):
            t_raw = norm["tool"].strip().lower().replace("-", "_").replace(" ", "")
            norm["tool"] = {
                "inspect": "inspect", "select": "inspect", "선택": "inspect",
                "ruler": "ruler", "measure": "ruler", "자": "ruler", "룰러": "ruler",
                "util": "util", "utilization": "util", "roi": "util", "영역": "util",
                "capture": "capture", "snip": "capture", "crop": "capture",
                "screenshot": "capture", "snapshot": "capture", "캡처": "capture", "영역캡처": "capture",
                "pin": "pin", "review_pin": "pin", "핀": "pin",
                "sandbox": "sandbox", "place": "sandbox", "배치": "sandbox",
            }.get(t_raw, norm["tool"].strip())
        if atype == "capture.snapshot":
            if "bbox" not in norm:
                for alias in ("region", "rect", "area", "box"):
                    if isinstance(norm.get(alias), list) and len(norm[alias]) == 4:
                        norm["bbox"] = norm[alias]
                        break
            if "copyToClipboard" not in norm and "clipboard" in norm:
                norm["copyToClipboard"] = norm["clipboard"]
        if atype == "split.compare" and isinstance(norm.get("panes"), list):
            norm["panes"] = [
                _normalize_keys_dict(p) if isinstance(p, dict) else p
                for p in norm["panes"]
            ]

    return norm


def _normalize_weak_query_dict(raw: Any, workspace_mode: str) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    flat = _unwrap_tool_call_dict(raw)
    if isinstance(flat.get("function"), dict):
        fn = flat.pop("function")
        flat = _unwrap_tool_call_dict({**fn, **flat})
    norm = _normalize_keys_dict(flat)
    raw_type = norm.get("type") or norm.get("query") or norm.get("tool") or norm.get("command") or norm.get("cmd") or norm.get("name")
    if not isinstance(raw_type, str) or not raw_type.strip():
        return None
    qtype = raw_type.strip().lower()
    if workspace_mode == "top_planner":
        q_alias = {
            "query.diagnose": "query.top_diagnose",
            "top.diagnose": "query.top_diagnose",
            "diagnose": "query.top_diagnose",
            "top_diagnose": "query.top_diagnose",
            "query.blocks": "query.top_blocks",
            "query.subblocks": "query.top_blocks",
            "top_blocks": "query.top_blocks",
            "query.buses": "query.top_buses",
            "top_buses": "query.top_buses",
            "query.catalog": "query.top_catalog",
            "top_catalog": "query.top_catalog",
        }
        qtype = q_alias.get(qtype, qtype)
    else:
        orig_qtype = qtype
        qtype = _REVIEW_QUERY_ALIASES.get(qtype, qtype)
        # Preserve semantic hint from get_macros / get_ports aliases
        if orig_qtype == "get_macros" and "cellType" not in norm:
            norm["cellType"] = "macro"
        if orig_qtype in ("get_ports", "get_port", "ports", "port", "query.ports") and "pinScope" not in norm:
            norm["pinScope"] = "port"
        # Normalize common parameter key aliases for EDA queries
        if qtype in ("get_cells", "get_nets", "get_pins"):
            if "pattern" not in norm:
                for alt in ("name", "filter", "q", "query", "inst", "cellName"):
                    if alt == "name" and norm.get("name") == raw_type:
                        continue
                    if alt == "query" and norm.get("query") == raw_type:
                        continue
                    val = norm.get(alt)
                    if isinstance(val, str) and val.strip():
                        if qtype == "get_pins" and alt in ("inst", "cellName"):
                            if "cell" not in norm:
                                norm["cell"] = val.strip()
                        else:
                            norm["pattern"] = val.strip()
                        break
            if "bbox" not in norm:
                for alt in ("region", "box", "area", "rect"):
                    if isinstance(norm.get(alt), list) and len(norm[alt]) == 4:
                        norm["bbox"] = norm[alt]
                        break
        if qtype == "get_cells":
            if "cellType" not in norm:
                for alt in ("kind", "category"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["cellType"] = norm[alt].strip()
                        break
            if "module" not in norm:
                for alt in ("parentPath", "scope", "hier", "parent", "modulePath"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["module"] = norm[alt].strip()
                        break
            if "near" not in norm:
                for alt in ("point", "pos", "xy"):
                    if isinstance(norm.get(alt), list) and len(norm[alt]) == 2:
                        norm["near"] = norm[alt]
                        break
        elif qtype == "get_nets":
            if "netType" not in norm:
                for alt in ("kind", "category"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["netType"] = norm[alt].strip()
                        break
            if "layer" not in norm and isinstance(norm.get("metal"), str):
                norm["layer"] = norm["metal"]
        elif qtype == "get_pins":
            if "cell" not in norm:
                for alt in ("owner", "instance", "macro", "inst"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["cell"] = norm[alt].strip()
                        break
            if "pinScope" not in norm:
                for alt in ("scope", "kind"):
                    if isinstance(norm.get(alt), str) and norm[alt].strip():
                        norm["pinScope"] = norm[alt].strip()
                        break
            if "direction" not in norm and isinstance(norm.get("dir"), str):
                norm["direction"] = norm["dir"]
            if "side" not in norm and isinstance(norm.get("edge"), str):
                norm["side"] = norm["edge"]
            if "layer" not in norm and isinstance(norm.get("metal"), str):
                norm["layer"] = norm["metal"]
    norm["type"] = qtype
    return norm
