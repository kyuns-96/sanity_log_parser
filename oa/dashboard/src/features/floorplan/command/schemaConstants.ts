/** Declarative catalog sets, risk tiers, enum allowlists, and primitive validator guards. */
import aiCommandCatalog from './aiCommandCatalog.json'
import type { CanvasLayerKey, CanvasTool } from '../FloorplanCanvas'
import type { BlockageKind, ColorBy, Orient } from '../floorplanApi'
import type { DensityMapMode, DriveFocusBucket, HeatmapCellScope, VtFilterMode, VtFocusClass } from '../densityMap'
import type { CtsColorMode, CtsRouteColorMode } from '../ctsPack'
import type { CellKindFilter } from '../cellNamePack'
import { PMK_KIND_ORDER, type PmkKind } from '../pmkPack'
import type { InspectorTab } from '../FloorplanInspector'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import type { ScanElementKindFilter, ScanPanelTab } from '../scanPack'
import type { BoundSourceTool, UserBoundType } from '../boundCommands'
import type { ViewerPresetApplyMode } from '../viewerPresets'
import type {
  ActionRiskTier,
  ColorClearScope,
  ColorFillStyle,
  ColorManageOperation,
  ColorTargetKind,
  CompareLayoutMode,
  FloorplanAction,
  FloorplanQuery,
  MacroHighlightKind,
  PaneTarget,
  RulerEndpointSpec,
  SandboxAlignEdge,
  SandboxAutoPlaceEdge,
  SandboxAutoPlaceOptimizeFor,
  SandboxAutoPlaceScope,
  SandboxAutoPlaceStrategy,
  SandboxMacroFilter,
  SandboxPackCorner,
  SandboxPackFlow,
  SandboxUnplaceSide,
  SpatialSide,
} from './schemaTypes'

const TIER_2_TYPES = new Set<FloorplanAction['type']>(
  Object.entries(aiCommandCatalog.reviewActions)
    .filter(([, meta]) => meta.tier === 2)
    .map(([k]) => k as FloorplanAction['type']),
)

const TIER_1_TYPES = new Set<FloorplanAction['type']>(
  Object.entries(aiCommandCatalog.reviewActions)
    .filter(([, meta]) => meta.tier === 1)
    .map(([k]) => k as FloorplanAction['type']),
)

export function classifyActionRisk(action: FloorplanAction): ActionRiskTier {
  if (TIER_2_TYPES.has(action.type)) return 2
  if (TIER_1_TYPES.has(action.type)) return 1
  return 0
}

export const ALL_ACTION_TYPES: readonly FloorplanAction['type'][] = Object.keys(
  aiCommandCatalog.reviewActions,
) as FloorplanAction['type'][]

export const ALL_QUERY_TYPES: readonly FloorplanQuery['type'][] = Object.keys(
  aiCommandCatalog.reviewQueries,
) as FloorplanQuery['type'][]

export const VALID_LAYERS = new Set<CanvasLayerKey>([
  'cellOutline',
  'density',
  'halo',
  'bounds',
  'notches',
  'labels',
  'pins',
  'pinLabels',
  'datapaths',
  'reviewPins',
  'diffOverlay',
])
export const VALID_COLOR_BY = new Set<ColorBy>(['kind', 'bist'])
export const VALID_DENSITY_MODES = new Set<DensityMapMode>(['off', 'cell_fc', 'cell_kind_ratio', 'vt_ratio', 'drive_strength', 'routing_density', 'power_density', 'ppa_area_delta', 'ppa_power_delta'])
export const VALID_HEATMAP_CELL_SCOPES = new Set<HeatmapCellScope>(['all', 'comb', 'ff', 'seq', 'lat', 'clk'])
export const VALID_VT_FOCUS_CLASSES = new Set<VtFocusClass>(['all', 'lvt', 'lvt_llp', 'rvt', 'rvt_llp', 'hvt', 'hvt_llp'])
export const VALID_VT_FILTER_MODES = new Set<VtFilterMode>(['all', 'near', 'over'])
export const VALID_DRIVE_BUCKETS = new Set<DriveFocusBucket>(['all', 'mean', 'sub1x', 'd1_d3', 'd4_plus', 'd8_plus', 'lvt_x_drive', 'delta'])
export const VALID_CELL_KIND_FILTERS = new Set<CellKindFilter>(['all', 'comb', 'ff', 'lat', 'seq', 'clk', 'std'])
export const VALID_PMK_KINDS = new Set<PmkKind>(PMK_KIND_ORDER)
export const VALID_BLOCKAGE_KINDS = new Set<BlockageKind>(['soft_blockage', 'blockage', 'partial_blockage'])
export const VALID_LABEL_MODES = new Set(['auto', 'number', 'focus', 'off'])
export const VALID_CTS_COLOR_MODES = new Set<CtsColorMode>(['depth', 'subtree', 'icg', 'latency', 'skew', 'slew', 'clock', 'bound'])
export const VALID_CTS_ROUTE_MODES = new Set<CtsRouteColorMode>(['metal', 'depth', 'clock', 'trunk_leaf'])
export const VALID_CTS_PANEL_TABS = new Set<CtsPanelTab>(['overview', 'sinks', 'tree'])
export const VALID_CTS_GRAPH_MODES = new Set(['hierarchy', 'latency', 'levels', 'hist'])
export const VALID_SCAN_PANEL_TABS = new Set<ScanPanelTab>(['occ', 'chains', 'elements'])
export const VALID_SCAN_ELEMENT_KINDS = new Set<ScanElementKindFilter>([
  'all', 'occ', 'edt', 'edt_decomp', 'edt_comp', 'wbr', 'lockup', 'sib', 'pse', 'other',
])
export const VALID_INSPECTOR_TABS = new Set<InspectorTab>(['layout', 'cts', 'scan', 'metrics', 'review'])
export const VALID_TOOLS = new Set<CanvasTool>(['inspect', 'ruler', 'util', 'capture', 'pin', 'sandbox'])
export const VALID_FLOATING_PANELS = new Set(['mod', 'cts', 'pt', 'nav'])
export const VALID_PRESET_MODES = new Set<ViewerPresetApplyMode>(['current', 'new-tab', 'replace-windows', 'append-tabs'])
export const VALID_PT_ACTIONS = new Set([
  'fit_all', 'select', 'toggle_waypoints', 'color_hierarchies', 'open_panel', 'close_panel',
  'open_import', 'import_text', 'toggle_path', 'remove_path', 'clear_all', 'focus_stage',
  'load_db', 'set_sta_filter', 'set_sta_overlay',
])
export const VALID_STA_CHECK_FILTERS = new Set(['all', 'setup', 'hold'])
export const VALID_STA_CAUSES = new Set(['all', 'detour', 'long_flight', 'logic_depth', 'clock_skew', 'drv_slew', 'cell_dominated'])
export const VALID_STA_HEATMAP_METRICS = new Set(['off', 'wns', 'tns', 'nvp'])
export const VALID_BOUND_TYPES = new Set<UserBoundType>(['fence', 'guide', 'soft', 'exclusive', 'movebound', 'region'])
export const VALID_BOUND_TOOLS = new Set<BoundSourceTool>(['fusion_compiler', 'innovus'])
export const VALID_ALIGN_EDGES = new Set<SandboxAlignEdge>(['left', 'right', 'hcenter', 'top', 'bottom', 'vcenter'])
export const VALID_PACK_CORNERS = new Set<SandboxPackCorner>(['bottom_left', 'top_left', 'bottom_right', 'top_right', 'left', 'right', 'top', 'bottom'])
export const VALID_PACK_FLOWS = new Set<SandboxPackFlow>(['column_first', 'row_first'])
export const VALID_UNPLACE_SIDES = new Set<SandboxUnplaceSide>(['bottom', 'right', 'top', 'left'])
export const VALID_AUTO_PLACE_EDGES = new Set<SandboxAutoPlaceEdge>(['left', 'right', 'top', 'bottom'])
export const VALID_AUTO_PLACE_STRATEGIES = new Set<SandboxAutoPlaceStrategy>(['perimeter', 'affinity', 'bist_grouped', 'corners'])
export const VALID_AUTO_PLACE_SCOPES = new Set<SandboxAutoPlaceScope>(['auto', 'unplaced', 'all', 'selected'])
export const VALID_AUTO_PLACE_OPTIMIZE_FOR = new Set<SandboxAutoPlaceOptimizeFor>(['balanced', 'core_area', 'wirelength', 'pin_facing', 'bist_compact'])
export const VALID_COMPARE_LAYOUTS = new Set<CompareLayoutMode>(['row', 'col', 'grid'])
export const VALID_SANDBOX_FILTERS = new Set<SandboxMacroFilter>(['all', 'sram', 'non_sram', 'bist', 'master'])
export const VALID_ORIENTS = new Set<Orient>(['N', 'S', 'E', 'W', 'FN', 'FS', 'FE', 'FW'])
export const VALID_SEVERITIES = new Set(['PASS', 'WARN', 'ACTION'])
export const VALID_VERDICTS = new Set(['PENDING', 'PASS', 'WARN', 'ACTION', 'N/A'])
export const VALID_OVERALL_VERDICTS = new Set(['PENDING', 'PASS', 'WARN', 'ACTION'])
export const VALID_HOTSPOT_MODES = new Set(['cell_fc', 'vt_ratio', 'drive_strength', 'routing_density', 'density_delta'])
export const VALID_SPATIAL_SIDES = new Set<SpatialSide>(['left', 'right', 'top', 'bottom', 'top_left', 'top_right', 'bottom_left', 'bottom_right'])
export const VALID_MACRO_HIGHLIGHT_KINDS = new Set<MacroHighlightKind>(['all', 'sram', 'macro', 'non_sram'])
export const VALID_COLOR_TARGETS = new Set<ColorTargetKind>([
  'auto', 'all', 'macro', 'sram', 'non_sram', 'module', 'all_modules', 'cell', 'ff', 'lat', 'seq', 'std', 'selected',
])
export const VALID_COLOR_FILL_STYLES = new Set<ColorFillStyle>(['outline', 'fill'])
export const VALID_COLOR_CLEAR_SCOPES = new Set<ColorClearScope>(['all', 'modules', 'cells', 'selected', 'color'])
export const VALID_COLOR_MANAGE_OPS = new Set<ColorManageOperation>([
  'rename', 'recolor', 'set_style', 'remove', 'ungroup', 'reset_offsets', 'select_color', 'focus_selected',
])

export const MAX_ACTIONS_PER_PLAN = aiCommandCatalog.limits.maxActionsPerPlan
export const MAX_QUERIES_PER_PLAN = aiCommandCatalog.limits.maxQueriesPerPlan
export const MAX_QUERY_LIMIT = aiCommandCatalog.limits.maxQueryLimit
export const MAX_PATTERNS_PER_HIGHLIGHT = aiCommandCatalog.limits.maxPatternsPerHighlight

/* -------------------------------------------------------------------------- */
/* Runtime Validation Helpers                                                 */
/* -------------------------------------------------------------------------- */

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

export function asNonEmptyString(v: unknown, maxLen = 400): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  return s.length > 0 ? s.slice(0, maxLen) : undefined
}

export function asOptionalString(v: unknown, maxLen = 2000): string | undefined {
  if (typeof v !== 'string') return undefined
  return v.slice(0, maxLen)
}

export function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

export function asPaneTarget(v: unknown): PaneTarget | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4) return v
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 32)
  return undefined
}

export function asBbox(v: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 4) return undefined
  const nums = v.map(n => asFiniteNumber(n))
  if (nums.some(n => n === undefined)) return undefined
  const [x0, y0, x1, y1] = nums as [number, number, number, number]
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
}

export function asRangePair(v: unknown): [number, number] | null | undefined {
  if (v === null) return null
  if (!Array.isArray(v) || v.length !== 2) return undefined
  const a = asFiniteNumber(v[0])
  const b = asFiniteNumber(v[1])
  if (a === undefined || b === undefined) return undefined
  return [Math.min(a, b), Math.max(a, b)]
}

export function asStringArray(v: unknown, maxItems = 40, maxLen = 240): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: string[] = []
  for (const item of v.slice(0, maxItems)) {
    const s = asNonEmptyString(item, maxLen)
    if (s) out.push(s)
  }
  return out
}

export function asRulerEndpoint(v: unknown): RulerEndpointSpec | undefined {
  if (!isRecord(v)) return undefined
  const macro = asNonEmptyString(v.macro, 240)
  if (macro) return { macro }
  const x = asFiniteNumber(v.x)
  const y = asFiniteNumber(v.y)
  if (x !== undefined && y !== undefined) return { x, y }
  return undefined
}
