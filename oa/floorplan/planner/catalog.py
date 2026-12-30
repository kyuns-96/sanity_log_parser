"""Declarative Floorplan AI Command Catalog loader & shared allowlist constants."""
from __future__ import annotations

import json
import logging
from pathlib import Path

_CATALOG_PATH = Path(__file__).with_name("ai_command_catalog.json")
AI_COMMAND_CATALOG: dict = json.loads(_CATALOG_PATH.read_text("utf-8"))

FLOORPLAN_AI_PROMPT_VERSION = str(AI_COMMAND_CATALOG["promptVersions"]["review"])
FLOORPLAN_COMMAND_SCHEMA_VERSION = str(AI_COMMAND_CATALOG["schemaVersions"]["review"])
TOP_AI_PROMPT_VERSION = str(AI_COMMAND_CATALOG["promptVersions"]["top"])
TOP_COMMAND_SCHEMA_VERSION = str(AI_COMMAND_CATALOG["schemaVersions"]["top"])

MAX_HOPS = 3
MAX_ACTIONS_PER_PLAN = int(AI_COMMAND_CATALOG["limits"]["maxActionsPerPlan"])
MAX_QUERIES_PER_PLAN = int(AI_COMMAND_CATALOG["limits"]["maxQueriesPerPlan"])
MAX_QUERY_LIMIT = int(AI_COMMAND_CATALOG["limits"]["maxQueryLimit"])
MAX_PATTERNS_PER_HIGHLIGHT = int(AI_COMMAND_CATALOG["limits"]["maxPatternsPerHighlight"])
MAX_CONTEXT_BYTES = 180_000
MAX_QUERY_RESULTS_BYTES = 180_000
INTERACTIVE_MAX_OUTPUT_TOKENS = 4096
TRANSIENT_RETRY_CODES = frozenset({
    "AI_SERVER_ERROR",
    "AI_BAD_GATEWAY",
    "AI_NETWORK_ERROR",
    "AI_TIMEOUT",
})
TRANSIENT_RETRY_DELAYS = (0.35, 0.85)

MAX_COMPUTE_STEPS = 3
COMPUTE_START_BUDGET_S = 22.0
MAX_COMPUTE_RESULT_CHARS = 16_000
_LOG = logging.getLogger(__name__)

ALLOWED_MODES = ("execute", "query", "clarify", "unsupported", "reply")
ALLOWED_UNSUPPORTED_REASONS = (
    "capability_not_supported",
    "data_not_loaded",
    "permission_denied",
    "external_tool_required",
    "out_of_scope",
)

ALLOWED_ACTION_TYPES: frozenset[str] = frozenset(AI_COMMAND_CATALOG["reviewActions"].keys())
ALLOWED_QUERY_TYPES: frozenset[str] = frozenset(AI_COMMAND_CATALOG["reviewQueries"].keys())
ALLOWED_TOP_ACTION_TYPES: frozenset[str] = frozenset(AI_COMMAND_CATALOG["topActions"].keys())
ALLOWED_TOP_QUERY_TYPES: frozenset[str] = frozenset(AI_COMMAND_CATALOG["topQueries"].keys())

ALLOWED_LAYERS = frozenset({
    "cellOutline", "density", "halo", "bounds", "notches", "labels",
    "pins", "pinLabels", "datapaths", "reviewPins", "diffOverlay",
})
ALLOWED_DENSITY_MODES = frozenset({
    "off", "cell_fc", "cell_kind_ratio", "vt_ratio", "drive_strength", "routing_density",
    "power_density", "ppa_area_delta", "ppa_power_delta",
})
ALLOWED_HEATMAP_CELL_SCOPES = frozenset({"all", "comb", "ff", "seq", "lat", "clk"})
ALLOWED_CTS_COLORS = frozenset({"depth", "subtree", "icg", "latency", "skew", "slew", "clock", "bound"})
ALLOWED_VT_FILTER_MODES = frozenset({"all", "over", "near"})
ALLOWED_VT_FOCUS_CLASSES = frozenset({"all", "ulvt", "lvt", "lvtllp", "svt", "rvt", "hvt"})
ALLOWED_DRIVE_FOCUS_BUCKETS = frozenset({
    "all", "mean", "sub1x", "d1_d3", "d4_plus", "d8_plus", "lvt_x_drive", "delta",
})
ALLOWED_CELL_KIND_FILTERS = frozenset({"all", "comb", "ff", "lat", "seq", "clk", "std"})
ALLOWED_PMK_KINDS = frozenset({"ls", "els", "iso", "aon", "ret", "psw", "other"})
ALLOWED_BLOCKAGE_KINDS = frozenset({"soft_blockage", "blockage", "partial_blockage"})
ALLOWED_PT_ACTIONS = frozenset({
    "fit_all", "select", "toggle_waypoints", "color_hierarchies",
    "open_panel", "close_panel", "open_import", "import_text",
    "toggle_path", "remove_path", "clear_all", "focus_stage",
    "load_db", "set_sta_filter", "set_sta_overlay",
})
ALLOWED_STA_CHECK_FILTERS = frozenset({"all", "setup", "hold"})
ALLOWED_STA_CAUSES = frozenset({
    "all", "detour", "long_flight", "logic_depth", "clock_skew", "drv_slew", "cell_dominated",
})
ALLOWED_STA_HEATMAP_METRICS = frozenset({"off", "wns", "tns", "nvp"})
ALLOWED_CTS_ROUTE_COLORS = frozenset({"metal", "depth", "clock", "trunk_leaf"})
ALLOWED_INSPECTOR_TABS = frozenset({"layout", "cts", "scan", "metrics", "review"})
ALLOWED_CTS_TABS = frozenset({"overview", "sinks", "tree"})
ALLOWED_SCAN_TABS = frozenset({"occ", "chains", "elements"})
ALLOWED_SCAN_ELEMENT_KINDS = frozenset({
    "all", "occ", "edt", "edt_decomp", "edt_comp", "wbr", "lockup", "sib", "pse", "other",
})
ALLOWED_TOOLS = frozenset({"inspect", "ruler", "util", "capture", "pin", "sandbox"})
ALLOWED_ALIGN_EDGES = frozenset({"left", "right", "hcenter", "top", "bottom", "vcenter"})
ALLOWED_ORIENTS = frozenset({"N", "S", "E", "W", "FN", "FS", "FE", "FW"})
ALLOWED_VERDICTS = frozenset({"PENDING", "PASS", "WARN", "ACTION", "N/A"})
ALLOWED_OVERALL_VERDICTS = frozenset({"PENDING", "PASS", "WARN", "ACTION"})
ALLOWED_COMPARE_LAYOUTS = frozenset({"row", "col", "grid"})
ALLOWED_PACK_CORNERS = frozenset({"bottom_left", "top_left", "bottom_right", "top_right", "left", "right", "top", "bottom"})
ALLOWED_SPATIAL_SIDES = frozenset({"left", "right", "top", "bottom", "top_left", "top_right", "bottom_left", "bottom_right"})
ALLOWED_MACRO_HIGHLIGHT_KINDS = frozenset({"all", "sram", "macro", "non_sram"})
ALLOWED_COLOR_TARGETS = frozenset({
    "auto", "all", "macro", "sram", "non_sram", "module", "all_modules",
    "cell", "ff", "lat", "seq", "std", "selected",
})
ALLOWED_COLOR_FILL_STYLES = frozenset({"outline", "fill"})
ALLOWED_COLOR_CLEAR_SCOPES = frozenset({"all", "modules", "cells", "selected", "color"})
ALLOWED_COLOR_MANAGE_OPS = frozenset({
    "rename", "recolor", "set_style", "remove", "ungroup", "reset_offsets",
    "select_color", "focus_selected",
})
ALLOWED_PACK_FLOWS = frozenset({"column_first", "row_first"})
ALLOWED_PACK_SORTS = frozenset({"width_desc", "height_desc", "area_desc", "name"})
ALLOWED_UNPLACE_SIDES = frozenset({"bottom", "right", "top", "left"})
ALLOWED_AUTO_PLACE_EDGES = frozenset({"left", "right", "top", "bottom"})
ALLOWED_AUTO_PLACE_STRATEGIES = frozenset({"perimeter", "affinity", "bist_grouped", "corners"})
ALLOWED_AUTO_PLACE_SCOPES = frozenset({"auto", "unplaced", "all", "selected"})
ALLOWED_AUTO_PLACE_OPTIMIZE_FOR = frozenset({"balanced", "core_area", "wirelength", "pin_facing", "bist_compact"})
ALLOWED_AUTO_PLACE_FLYLINE_DIRECTIONS = frozenset({"fanin", "fanout", "both"})
ALLOWED_AUTO_PLACE_FLYLINE_BASES = frozenset({"netlist", "diagram", "placed"})
ALLOWED_MERMAID_OPERATIONS = frozenset({"apply", "clear", "remap_node", "confirm_guess", "set_view", "set_step", "extract", "set_link"})
ALLOWED_FLOW_VIEWS = frozenset({"key", "data", "all"})
ALLOWED_FLOW_STEP_MODES = frozenset({"step", "trail", "all"})
ALLOWED_FLOW_STEP_UNITS = frozenset({"stage", "edge"})
ALLOWED_FLOW_STEP_NAV = frozenset({"next", "prev", "first", "last"})
ALLOWED_TOP_PROTOCOLS = frozenset({"ALL", "AHB", "AXI", "APB", "DATA", "CLK", "IRQ", "CTRL", "OTHER"})
ALLOWED_TOP_INSPECTOR_TABS = frozenset({"subblocks", "buses", "summary"})
ALLOWED_TOP_TOOLS = frozenset({"inspect", "place", "polygon", "bus", "ruler"})
ALLOWED_TOP_SELECT_FILTERS = frozenset({"all", "subblock", "macro", "real_db", "blackbox", "clear"})
ALLOWED_TOP_LAYERS = frozenset({
    "internalMacros", "ports", "buses", "utilTint", "halo", "origOutline", "labels",
    "macroLabels", "pads", "drawing", "leafNames",
})
ALLOWED_TOP_CORNERS = frozenset({"nw", "ne", "se", "sw"})
ALLOWED_TOP_AUTOFIT_AXES = frozenset({"both", "width", "height"})
ALLOWED_TOP_VISIO_PAGE_SIZES = frozenset({"A3", "A4", "LETTER", "CUSTOM"})
ALLOWED_TOP_VISIO_ORIENTATIONS = frozenset({"landscape", "portrait"})
ALLOWED_TOP_VISIO_SCALE_MODES = frozenset({"paper_fit", "visio_mm", "visio_um"})
ALLOWED_TOP_VISIO_APPLY_MODES = frozenset({"replace", "merge"})
ALLOWED_TOP_DRAWING_OPS = frozenset({
    "open", "close", "accept", "assign", "size", "move_die", "show_hidden", "undo", "page", "apply",
})
ALLOWED_TOP_DRAWING_ROLES = frozenset({"die", "macro", "pad", "block", "hide", "none"})
