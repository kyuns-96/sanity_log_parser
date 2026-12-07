/**
 * Floorplan Natural-Language / AI Command DSL Schema & Strict Validator (Phase 1).
 *
 * Defines the canonical JSON contract between:
 *  - Phase 1 local interpreter / direct JSON command runner
 *  - Phase 2 OA OpenAI-compatible LLM planner (`OAAdvisor.infer_json`)
 *  - Browser-side deterministic Floorplan Command Engine (`floorplanCommandEngine.ts`)
 *
 * Every action is classified into a 3-tier execution risk policy:
 *  - Tier 0: View / navigation / query / layout — executes immediately with 1-click Undo.
 *  - Tier 1: Reversible draft edits (CMU bounds, Sandbox macro placement, review drafts) — undoable.
 *  - Tier 2: Persistent DB writes / external side effects — NEVER auto-executed; requires explicit user confirmation.
 */

import type { CanvasLayerKey, CanvasTool } from './FloorplanCanvas'
import type { BlockageKind, ColorBy, Orient } from './floorplanApi'
import type { DensityMapMode, DriveFocusBucket, VtFilterMode, VtFocusClass } from './densityMap'
import type { CtsColorMode, CtsRouteColorMode } from './ctsPack'
import type { CellKindFilter } from './cellNamePack'
import type { InspectorTab } from './FloorplanInspector'
import type { CtsPanelTab } from './CtsAnalyzerDock'
import type { BoundSourceTool, UserBoundType } from './boundCommands'
import type { SplitAxis } from './splitLayout'
import type { ViewerPresetApplyMode } from './viewerPresets'

export const FLOORPLAN_COMMAND_SCHEMA_VERSION = 'design_atlas.fp_ai_command.v1' as const

export type ActionRiskTier = 0 | 1 | 2

/** Optional pane selector: `'focused'` (default), `'primary'`, `'all'`, pane ID `'pane-2'`, or 1-based pane number `2`. */
export type PaneTarget = 'focused' | 'primary' | 'all' | string | number

export type SandboxAlignEdge = 'left' | 'right' | 'hcenter' | 'top' | 'bottom' | 'vcenter'
export type SandboxMacroFilter = 'all' | 'sram' | 'non_sram' | 'bist' | 'master'
export type SandboxPackCorner = 'bottom_left' | 'top_left' | 'bottom_right' | 'top_right' | 'left' | 'right' | 'top' | 'bottom'
export type SandboxPackFlow = 'column_first' | 'row_first'
export type CompareLayoutMode = 'row' | 'col' | 'grid'
export type RulerEndpointSpec = { x: number; y: number } | { macro: string }

export interface ComparePaneSpec {
  project?: string
  block?: string
  version?: string
  step?: string
  fpId?: string
  densityMap?: DensityMapMode
  vtMinLvtPct?: number
  routingLayer?: string | number
  routingMinPct?: number
  ctsEnabled?: boolean
  ctsColorBy?: CtsColorMode
  colorBy?: ColorBy
}

/* -------------------------------------------------------------------------- */
/* Canonical Floorplan Action Union (Scope A + B)                             */
/* -------------------------------------------------------------------------- */

export type FloorplanAction =
  // ── A1. Camera & Viewport (Tier 0) ──
  | { type: 'camera.fit'; pane?: PaneTarget }
  | { type: 'camera.pan_zoom'; zoom?: number; panX?: number; panY?: number; pane?: PaneTarget }
  | { type: 'camera.focus_point'; x: number; y: number; minZoom?: number; pane?: PaneTarget }
  | { type: 'camera.focus_bbox'; bbox: [number, number, number, number]; paddingRatio?: number; pane?: PaneTarget }
  | { type: 'camera.focus_cell'; name?: string; x?: number; y?: number; minZoom?: number; pane?: PaneTarget }
  | { type: 'camera.focus_macro'; query: string; select?: boolean; pane?: PaneTarget }
  | { type: 'camera.focus_module'; query: string; highlight?: boolean; pane?: PaneTarget }
  | { type: 'viewport.set_fullscreen'; enabled: boolean }

  // ── A2. Layers, Styling & Heatmaps (Tier 0) ──
  | { type: 'view.set_layers'; layers: Partial<Record<CanvasLayerKey, boolean>>; pane?: PaneTarget }
  | { type: 'view.set_color_by'; colorBy: ColorBy; bistGroup?: string; pane?: PaneTarget }
  | {
      type: 'view.set_cell_style'
      labelMode: 'auto' | 'number' | 'focus' | 'off'
      pane?: PaneTarget
    }
  | { type: 'view.set_ahb_highlight'; enabled: boolean }
  | {
      type: 'heatmap.set'
      mode: DensityMapMode
      vtMinLvtPct?: number
      vtSplitLlp?: boolean
      vtFocusClass?: VtFocusClass
      vtFilterMode?: VtFilterMode
      vtTargetPct?: number
      driveFocusBucket?: DriveFocusBucket
      driveMinPct?: number
      routingLayer?: string | number
      routingMinPct?: number
      pane?: PaneTarget
    }
  | { type: 'heatmap.set_delta'; enabled: boolean; compareStep?: string; compareFpId?: string }
  | { type: 'heatmap.save_target_lvt'; targetLvtPct: number }
  | { type: 'pins.set_state'; enabled?: boolean; colorMode?: 'layer' | 'direction'; pane?: PaneTarget }
  | {
      type: 'routes.set_state'
      enabled?: boolean
      mode?: 'viewport' | 'search' | 'diff'
      showVias?: boolean
      opacity?: number
      showDiffContext?: boolean
      forceViewport?: boolean
      layers?: string[] | 'all' | 'none'
      pane?: PaneTarget
    }
  | { type: 'routes.search'; query: string; kind?: 'prefix' | 'exact'; enable?: boolean; pane?: PaneTarget }
  | { type: 'routes.focus_pin'; pinId?: string; index?: number; pinName?: string; pane?: PaneTarget }
  | { type: 'cells.set_filter'; kind: CellKindFilter; pane?: PaneTarget }
  | {
      type: 'cells.select'
      mode?: 'replace' | 'add' | 'clear'
      names?: string[]
      pattern?: string
      cellType?: 'all' | 'ff' | 'lat' | 'seq' | 'normal'
      bbox?: [number, number, number, number]
      limit?: number
      focus?: boolean
      selectMode?: boolean
      pane?: PaneTarget
    }
  | {
      type: 'cells.paint'
      action: 'paint' | 'unpaint' | 'clear_color' | 'clear_all' | 'select_color' | 'focus_selected'
      color?: string
      focus?: boolean
      pane?: PaneTarget
    }
  | { type: 'cells.clear_highlight'; pane?: PaneTarget }

  // ── A3. Hierarchy / Module & Macro Coloring + Data Chain Groups (Tier 0) ──
  | {
      type: 'macros.highlight'
      patterns?: string[]
      kind?: MacroHighlightKind
      side?: SpatialSide
      bbox?: [number, number, number, number]
      master?: string
      bistGroup?: string
      module?: string
      color?: string
      groupName?: string
      clearPrevious?: boolean
      focusFirst?: boolean
      distinctColors?: boolean
      pane?: PaneTarget
    }
  | {
      type: 'modules.highlight'
      patterns?: string[]
      kind?: MacroHighlightKind
      side?: SpatialSide
      bbox?: [number, number, number, number]
      master?: string
      bistGroup?: string
      module?: string
      color?: string
      clearPrevious?: boolean
      focusFirst?: boolean
      pane?: PaneTarget
    }
  | { type: 'modules.color_all'; enabled?: boolean; pane?: PaneTarget }
  | { type: 'modules.clear'; pane?: PaneTarget }
  | {
      type: 'modules.create_group'
      groupName: string
      patterns?: string[]
      kind?: MacroHighlightKind
      side?: SpatialSide
      bbox?: [number, number, number, number]
      master?: string
      bistGroup?: string
      module?: string
      color?: string
      clearPrevious?: boolean
      pane?: PaneTarget
    }
  | {
      type: 'modules.manage'
      operation: 'rename' | 'recolor' | 'remove' | 'ungroup' | 'reset_offsets'
      target?: string
      newName?: string
      color?: string
      pane?: PaneTarget
    }

  // ── A4. CTS Analysis (Tier 0) ──
  | {
      type: 'cts.set_state'
      enabled?: boolean
      clock?: string | null
      includeDerivedClocks?: boolean
      colorBy?: CtsColorMode
      routeColorBy?: CtsRouteColorMode
      subtreeBuckets?: 8 | 12 | 20
      selectedNodeId?: number | null
      longestPathClocks?: string[]
      showLongestPathGenPoints?: boolean
      fitLongestPaths?: boolean
      showSinks?: boolean
      showMacroSinks?: boolean
      showBounds?: boolean
      showClockCells?: boolean
      showTrunkRoutes?: boolean
      showLeafRoutes?: boolean
      highlightNdrShield?: boolean
      selectedDepth?: number | null
      latencyRangePs?: [number, number] | null
      skewRangePs?: [number, number] | null
      boundName?: string | null
      pane?: PaneTarget
    }
  | {
      type: 'cts.focus_sink'
      mode: 'worst_latency' | 'worst_skew' | 'oob' | 'index'
      sinkIdx?: number
      clock?: string
      minZoom?: number
      pane?: PaneTarget
    }
  | { type: 'cts.open_tab'; tab: CtsPanelTab; pane?: PaneTarget }
  | { type: 'cts.open_tree_split'; axis?: SplitAxis; graphMode?: 'hierarchy' | 'latency' | 'levels' | 'hist'; pane?: PaneTarget }

  // ── A5. Tabs, Split Panes, Scope, UI, Presets, Tools (Tier 0) ──
  | { type: 'tabs.create'; title?: string }
  | { type: 'tabs.select'; tabId?: string; index?: number; title?: string }
  | { type: 'tabs.rename'; title: string; tabId?: string }
  | { type: 'tabs.close'; tabId?: string }
  | { type: 'tabs.reorder'; tabId?: string; fromIndex?: number; toIndex: number }
  | { type: 'split.split'; axis: SplitAxis; sourcePane?: PaneTarget; targetStep?: string }
  | { type: 'split.compare'; layout?: CompareLayoutMode; cameraSync?: boolean; panes: ComparePaneSpec[] }
  | { type: 'split.focus'; pane: string | number }
  | { type: 'split.close'; pane?: PaneTarget }
  | { type: 'split.unsplit_all' }
  | { type: 'split.swap' }
  | { type: 'split.set_camera_sync'; enabled: boolean }
  | { type: 'split.set_pane_view'; viewMode: 'layout' | 'cts_tree'; pane?: PaneTarget }
  | { type: 'split.set_ratio'; branchId?: string; ratio: number }
  | { type: 'scope.switch_step'; step?: string; fpId?: string; pane?: PaneTarget }
  | { type: 'scope.set_compare'; step?: string | null; fpId?: string | null }
  | { type: 'scope.select_workspace'; project?: string; block?: string; version?: string }
  | { type: 'ui.set_inspector_tab'; tab: InspectorTab; pane?: PaneTarget }
  | { type: 'ui.set_floating_panel'; panel: 'mod' | 'cts' | 'pt' | 'nav'; open: boolean; pane?: PaneTarget }
  | {
      type: 'ui.set_layout'
      stepProgression?: boolean
      inspectorWidth?: 'auto' | 'narrow' | 'wide'
      reuseDialog?: 'close' | 'project' | 'presets' | 'viewer-presets' | 'json'
      topReviewMode?: 'planner' | 'viewer'
      metricsUploadId?: string
    }
  | { type: 'preset.apply'; name: string; mode?: ViewerPresetApplyMode; preserveCamera?: boolean }
  | { type: 'preset.save'; name: string; scope?: 'personal' | 'shared' }
  | { type: 'preset.delete'; target: string }
  | { type: 'ruler.measure'; from: RulerEndpointSpec; to: RulerEndpointSpec; manhattan?: boolean; pane?: PaneTarget }
  | { type: 'ruler.clear'; pane?: PaneTarget }
  | {
      type: 'ruler.set_options'
      subMode?: 'measure' | 'chop'
      autoChop?: boolean
      channelsOnly?: boolean
      snapOn?: boolean
      manhattan?: boolean
      explode?: boolean
      undo?: boolean
      removeIndex?: number
      pane?: PaneTarget
    }
  | {
      type: 'pt.control'
      action:
        | 'fit_all'
        | 'select'
        | 'toggle_waypoints'
        | 'color_hierarchies'
        | 'open_panel'
        | 'close_panel'
        | 'open_import'
        | 'import_text'
        | 'toggle_path'
        | 'remove_path'
        | 'clear_all'
        | 'focus_stage'
      pathId?: string
      showWaypoints?: boolean
      reportText?: string
      importMode?: 'replace' | 'append'
      stageIndex?: number
      pane?: PaneTarget
    }
  | { type: 'tool.set'; tool: CanvasTool }
  | { type: 'capture.snapshot'; caption?: string; pane?: PaneTarget }

  // ── B1. CMU Bounds & Placement Blockages (Tier 0 / Tier 1 — Undoable Draft) ──
  | { type: 'bound.add_from_tcl'; tcl: string; tool?: 'auto' | BoundSourceTool }
  | {
      type: 'bound.add_box'
      name?: string
      bbox: [number, number, number, number]
      boundType?: UserBoundType
      memberPatterns?: string[]
      sourceTool?: BoundSourceTool
      ffOnly?: boolean
    }
  | {
      type: 'bound.update'
      nameOrId: string
      name?: string
      boundType?: UserBoundType
      bbox?: [number, number, number, number]
      ffOnly?: boolean
      memberPatterns?: string[]
      color?: string
      note?: string
    }
  | { type: 'bound.set_options'; drawMode?: boolean; drawFfOnly?: boolean; preferredTool?: BoundSourceTool }
  | { type: 'bound.focus'; nameOrId: string }
  | { type: 'bound.toggle_violations'; enabled: boolean }
  | { type: 'bound.highlight_targets'; nameOrId: string }
  | { type: 'bound.remove'; nameOrId: string }
  | {
      type: 'blockage.add'
      name?: string
      kind?: BlockageKind
      bbox: [number, number, number, number]
      maxDensityPct?: number
      note?: string
    }
  | {
      type: 'blockage.update'
      target: string
      name?: string
      kind?: BlockageKind
      bbox?: [number, number, number, number]
      maxDensityPct?: number
      note?: string
    }
  | { type: 'blockage.remove'; target: string; kind?: BlockageKind }
  | { type: 'blockage.restore'; target: string; kind?: BlockageKind }
  | { type: 'blockage.focus'; target: string; select?: boolean }
  | { type: 'blockage.set_draw_mode'; kind: BlockageKind | null }

  // ── B2. Sandbox Macro Placement & Halo (Tier 0 / Tier 1 — Undoable Draft) ──
  | {
      type: 'sandbox.select_macros'
      filter?: SandboxMacroFilter
      patterns?: string[]
      bistGroup?: string
      master?: string
    }
  | { type: 'sandbox.move'; targets?: string[]; dx?: number; dy?: number; llx?: number; lly?: number }
  | { type: 'sandbox.align'; edge: SandboxAlignEdge; targets?: string[] }
  | { type: 'sandbox.stack'; axis: 'x' | 'y'; gapUm?: number; targets?: string[] }
  | {
      type: 'sandbox.pack_grid'
      targets?: string[]
      kind?: 'all' | 'sram' | 'non_sram'
      corner?: SandboxPackCorner
      flow?: SandboxPackFlow
      gapUm?: number
      gapXUm?: number
      gapYUm?: number
      obstacleGapUm?: number
      marginUm?: number
      tiers?: number
      maxTiers?: number
      sortBy?: 'width_desc' | 'height_desc' | 'area_desc' | 'name'
      respectHalo?: boolean
    }
  | { type: 'sandbox.orient'; op: 'flip_x' | 'flip_y' | 'rotate_90' | 'set'; orient?: Orient; targets?: string[] }
  | { type: 'sandbox.toggle_lock'; locked?: boolean; targets?: string[] }
  | { type: 'sandbox.set_halo'; targets?: string[]; haloUm?: number | [number, number, number, number]; reset?: boolean }
  | { type: 'sandbox.set_snap'; enabled?: boolean; gridUm?: 0 | 1 | 5 | 10; onlyChangedTcl?: boolean }
  | { type: 'sandbox.history'; direction: 'undo' | 'redo' }
  | { type: 'sandbox.export_tcl'; format: 'innovus' | 'icc2' | 'csv'; onlyChanged?: boolean }
  | { type: 'sandbox.reset'; targets?: string[] }

  // ── B3. Review, Checklist, AHB SRAM & Datapaths (Tier 0 / Tier 1 Draft / Tier 2 Persist) ──
  | {
      type: 'review.select_step'
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      summary?: boolean
      openView?: boolean
    }
  | {
      type: 'checklist.open_view'
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      viewIndex?: number
      viewId?: string
      viewCaption?: string
    }
  | {
      type: 'checklist.add_view'
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      caption?: string
    }
  | {
      type: 'checklist.rename_view'
      caption: string
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      viewIndex?: number
      viewId?: string
    }
  | {
      type: 'checklist.remove_view'
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      viewIndex?: number
      viewId?: string
      viewCaption?: string
    }
  | {
      type: 'checklist.reset_view'
      stepIndex?: number
      itemId?: string
      itemQuery?: string
      viewIndex?: number
      viewId?: string
    }
  | { type: 'checklist.add_custom_view'; caption?: string }
  | { type: 'checklist.open_custom_view'; viewIndex?: number; viewId?: string; caption?: string }
  | {
      type: 'checklist.rename_custom_view'
      caption: string
      viewIndex?: number
      viewId?: string
      targetCaption?: string
    }
  | { type: 'checklist.remove_custom_view'; viewIndex?: number; viewId?: string; caption?: string }
  | {
      type: 'checklist.save_template'
      operation: 'add_item' | 'toggle_item' | 'add_cts_items' | 'reset_defaults'
      title?: string
      category?: string
      itemId?: string
      active?: boolean
    }
  | { type: 'review.add_pin'; x: number; y: number; title: string; comment?: string; severity?: 'PASS' | 'WARN' | 'ACTION' }
  | {
      type: 'review.manage_pin'
      operation: 'focus' | 'edit' | 'resolve' | 'reopen' | 'remove'
      target: string | number
      title?: string
      comment?: string
      severity?: 'PASS' | 'WARN' | 'ACTION'
    }
  | {
      type: 'review.set_verdict'
      itemId?: string
      stepIndex?: number
      verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION' | 'N/A'
      comment?: string
      includeInExport?: boolean
    }
  | { type: 'review.set_summary'; overallVerdict?: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'; summaryNote?: string }
  | { type: 'ahb.manage'; operation: 'auto_detect' | 'add' | 'remove' | 'clear'; macros?: string[] }
  | {
      type: 'datapath.manage'
      operation: 'add' | 'remove' | 'clear'
      id?: string
      label?: string
      color?: string
      points?: [number, number][]
    }
  | { type: 'review.save' }
  | { type: 'proposal.save'; title: string; note?: string }
  | { type: 'confluence.open' }

/* -------------------------------------------------------------------------- */
/* Canonical Local Read-Only Query Union                                      */
/* -------------------------------------------------------------------------- */

export type SpatialSide = 'left' | 'right' | 'top' | 'bottom' | 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right'
export type MacroHighlightKind = 'all' | 'sram' | 'ip' | 'macro' | 'non_sram'
export type FloorplanCellQueryType = 'all' | 'macro' | 'sram' | 'ip' | 'ff' | 'lat' | 'seq' | 'normal'
export type FloorplanNetQueryType = 'all' | 'signal' | 'clock' | 'bus'
export type FloorplanPinQueryScope = 'all' | 'port' | 'macro' | 'cell'

export type FloorplanQuery =
  | {
      type: 'get_cells'
      pattern?: string
      cellType?: FloorplanCellQueryType
      module?: string
      side?: SpatialSide
      bbox?: [number, number, number, number]
      near?: [number, number]
      radiusUm?: number
      master?: string
      bistGroup?: string
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'get_nets'
      pattern?: string
      netType?: FloorplanNetQueryType
      layer?: string
      bbox?: [number, number, number, number]
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'get_pins'
      pattern?: string
      cell?: string
      pinScope?: FloorplanPinQueryScope
      direction?: 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU'
      side?: 'L' | 'R' | 'B' | 'T'
      layer?: string
      bbox?: [number, number, number, number]
      limit?: number
      pane?: PaneTarget
    }
  | { type: 'query.context' }
  | {
      type: 'query.macros'
      pattern?: string
      master?: string
      kind?: string
      bistGroup?: string
      side?: SpatialSide
      bbox?: [number, number, number, number]
      sortBy?: 'area' | 'name'
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'query.modules'
      pattern?: string
      parentPath?: string
      maxDepth?: number
      sortBy?: 'area' | 'cell_count' | 'name'
      limit?: number
      pane?: PaneTarget
    }
  | { type: 'query.cts_clocks'; pattern?: string; limit?: number; pane?: PaneTarget }
  | {
      type: 'query.cts_sinks'
      clock?: string
      status?: 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff'
      sortBy?: 'arrival' | 'skew_abs' | 'depth' | 'slew'
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'query.hotspots'
      mode: 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'density_delta'
      routingLayer?: string | number
      thresholdPct?: number
      topN?: number
      pane?: PaneTarget
    }
  | { type: 'query.bounds_oob'; limit?: number }
  | { type: 'query.blockages'; includeDeleted?: boolean; kind?: BlockageKind; limit?: number }
  | { type: 'query.cts_details'; section?: 'summary' | 'longest_paths' | 'bounds' | 'skew_groups'; limit?: number; pane?: PaneTarget }
  | { type: 'query.net_routes_diff'; statusFilter?: 'all' | 'added' | 'modified' | 'removed'; pattern?: string; limit?: number; pane?: PaneTarget }
  | { type: 'query.route_matched_pins'; direction?: 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU'; limit?: number; pane?: PaneTarget }
  | { type: 'query.pt_paths'; limit?: number; pane?: PaneTarget }
  | { type: 'query.review_items'; section?: 'all' | 'pins' | 'ahb' | 'datapaths' | 'verdicts' | 'blockages' }
  | { type: 'query.workspace_catalog'; section?: 'all' | 'projects' | 'presets' | 'uploads' }
  | { type: 'query.metrics'; pattern?: string; limit?: number; pane?: PaneTarget }
  | { type: 'query.steps' }
  | { type: 'query.versions'; pattern?: string; limit?: number }
  | { type: 'query.checklist_views'; itemQuery?: string }
  | { type: 'query.sandbox_drc' }

export type FloorplanClarificationReason = 'ambiguous_target' | 'missing_parameter' | 'confirm_scope'

export interface FloorplanClarificationOption {
  label: string
  value: string
  action?: FloorplanAction
}

export interface FloorplanClarification {
  question: string
  reason: FloorplanClarificationReason
  options: FloorplanClarificationOption[]
  allowFreeText: boolean
}

export type FloorplanUnsupportedReasonCode =
  | 'capability_not_supported'
  | 'data_not_loaded'
  | 'permission_denied'
  | 'external_tool_required'
  | 'out_of_scope'

export interface FloorplanUnsupportedAlternative {
  label: string
  prompt: string
}

export interface FloorplanUnsupported {
  reasonCode: FloorplanUnsupportedReasonCode
  missingRequirement: string
  alternatives: FloorplanUnsupportedAlternative[]
}

export interface FloorplanAiPlanEnvelope {
  mode: 'execute' | 'query' | 'clarify' | 'unsupported' | 'reply'
  reply: string
  actions?: FloorplanAction[]
  queries?: FloorplanQuery[]
  clarification?: FloorplanClarification
  unsupported?: FloorplanUnsupported
  warnings?: string[]
}

/* -------------------------------------------------------------------------- */
/* Risk Classification & Allowlist Tables                                     */
/* -------------------------------------------------------------------------- */

const TIER_2_TYPES = new Set<FloorplanAction['type']>([
  'review.save',
  'proposal.save',
  'heatmap.save_target_lvt',
  'preset.save',
  'preset.delete',
  'checklist.save_template',
])

const TIER_1_TYPES = new Set<FloorplanAction['type']>([
  'bound.add_from_tcl',
  'bound.add_box',
  'bound.update',
  'bound.remove',
  'blockage.add',
  'blockage.update',
  'blockage.remove',
  'blockage.restore',
  'sandbox.move',
  'sandbox.align',
  'sandbox.stack',
  'sandbox.pack_grid',
  'sandbox.orient',
  'sandbox.toggle_lock',
  'sandbox.set_halo',
  'sandbox.history',
  'sandbox.reset',
  'review.add_pin',
  'review.manage_pin',
  'review.set_verdict',
  'review.set_summary',
  'ahb.manage',
  'datapath.manage',
  'checklist.add_view',
  'checklist.rename_view',
  'checklist.remove_view',
  'checklist.reset_view',
  'checklist.add_custom_view',
  'checklist.rename_custom_view',
  'checklist.remove_custom_view',
])

export function classifyActionRisk(action: FloorplanAction): ActionRiskTier {
  if (TIER_2_TYPES.has(action.type)) return 2
  if (action.type === 'review.manage_pin' && action.operation === 'focus') return 0
  if (TIER_1_TYPES.has(action.type)) return 1
  return 0
}

export const ALL_ACTION_TYPES: readonly FloorplanAction['type'][] = [
  'camera.fit',
  'camera.pan_zoom',
  'camera.focus_point',
  'camera.focus_bbox',
  'camera.focus_cell',
  'camera.focus_macro',
  'camera.focus_module',
  'viewport.set_fullscreen',
  'view.set_layers',
  'view.set_color_by',
  'view.set_cell_style',
  'view.set_ahb_highlight',
  'heatmap.set',
  'heatmap.set_delta',
  'heatmap.save_target_lvt',
  'pins.set_state',
  'routes.set_state',
  'routes.search',
  'routes.focus_pin',
  'cells.set_filter',
  'cells.select',
  'cells.paint',
  'cells.clear_highlight',
  'macros.highlight',
  'modules.highlight',
  'modules.color_all',
  'modules.clear',
  'modules.create_group',
  'modules.manage',
  'cts.set_state',
  'cts.focus_sink',
  'cts.open_tab',
  'cts.open_tree_split',
  'tabs.create',
  'tabs.select',
  'tabs.rename',
  'tabs.close',
  'tabs.reorder',
  'split.split',
  'split.compare',
  'split.focus',
  'split.close',
  'split.unsplit_all',
  'split.swap',
  'split.set_camera_sync',
  'split.set_pane_view',
  'split.set_ratio',
  'scope.switch_step',
  'scope.set_compare',
  'scope.select_workspace',
  'ui.set_inspector_tab',
  'ui.set_floating_panel',
  'ui.set_layout',
  'preset.apply',
  'preset.save',
  'preset.delete',
  'ruler.measure',
  'ruler.clear',
  'ruler.set_options',
  'pt.control',
  'tool.set',
  'capture.snapshot',
  'bound.add_from_tcl',
  'bound.add_box',
  'bound.update',
  'bound.set_options',
  'bound.focus',
  'bound.toggle_violations',
  'bound.highlight_targets',
  'bound.remove',
  'blockage.add',
  'blockage.update',
  'blockage.remove',
  'blockage.restore',
  'blockage.focus',
  'blockage.set_draw_mode',
  'sandbox.select_macros',
  'sandbox.move',
  'sandbox.align',
  'sandbox.stack',
  'sandbox.pack_grid',
  'sandbox.orient',
  'sandbox.toggle_lock',
  'sandbox.set_halo',
  'sandbox.set_snap',
  'sandbox.history',
  'sandbox.export_tcl',
  'sandbox.reset',
  'review.select_step',
  'checklist.open_view',
  'checklist.add_view',
  'checklist.rename_view',
  'checklist.remove_view',
  'checklist.reset_view',
  'checklist.add_custom_view',
  'checklist.open_custom_view',
  'checklist.rename_custom_view',
  'checklist.remove_custom_view',
  'checklist.save_template',
  'review.add_pin',
  'review.manage_pin',
  'review.set_verdict',
  'review.set_summary',
  'ahb.manage',
  'datapath.manage',
  'review.save',
  'proposal.save',
  'confluence.open',
] as const

export const ALL_QUERY_TYPES: readonly FloorplanQuery['type'][] = [
  'get_cells',
  'get_nets',
  'get_pins',
  'query.context',
  'query.macros',
  'query.modules',
  'query.cts_clocks',
  'query.cts_sinks',
  'query.cts_details',
  'query.hotspots',
  'query.bounds_oob',
  'query.blockages',
  'query.net_routes_diff',
  'query.route_matched_pins',
  'query.pt_paths',
  'query.review_items',
  'query.workspace_catalog',
  'query.metrics',
  'query.steps',
  'query.versions',
  'query.checklist_views',
  'query.sandbox_drc',
] as const

const VALID_LAYERS = new Set<CanvasLayerKey>([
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
const VALID_COLOR_BY = new Set<ColorBy>(['kind', 'bist'])
const VALID_DENSITY_MODES = new Set<DensityMapMode>(['off', 'cell_fc', 'vt_ratio', 'drive_strength', 'routing_density'])
const VALID_VT_FOCUS_CLASSES = new Set<VtFocusClass>(['all', 'lvt', 'lvt_llp', 'rvt', 'rvt_llp', 'hvt', 'hvt_llp'])
const VALID_VT_FILTER_MODES = new Set<VtFilterMode>(['all', 'near', 'over'])
const VALID_DRIVE_BUCKETS = new Set<DriveFocusBucket>(['all', 'sub1x', 'd1_d3', 'd4_plus'])
const VALID_CELL_KIND_FILTERS = new Set<CellKindFilter>(['all', 'ff', 'lat', 'seq', 'std'])
const VALID_BLOCKAGE_KINDS = new Set<BlockageKind>(['soft_blockage', 'blockage', 'partial_blockage'])
const VALID_LABEL_MODES = new Set(['auto', 'number', 'focus', 'off'])
const VALID_CTS_COLOR_MODES = new Set<CtsColorMode>(['depth', 'subtree', 'icg', 'latency', 'skew', 'slew', 'clock', 'bound'])
const VALID_CTS_ROUTE_MODES = new Set<CtsRouteColorMode>(['metal', 'depth', 'clock', 'trunk_leaf'])
const VALID_CTS_PANEL_TABS = new Set<CtsPanelTab>(['overview', 'sinks', 'tree'])
const VALID_CTS_GRAPH_MODES = new Set(['hierarchy', 'latency', 'levels', 'hist'])
const VALID_INSPECTOR_TABS = new Set<InspectorTab>(['layout', 'cts', 'metrics', 'review'])
const VALID_TOOLS = new Set<CanvasTool>(['inspect', 'ruler', 'pin', 'sandbox'])
const VALID_FLOATING_PANELS = new Set(['mod', 'cts', 'pt', 'nav'])
const VALID_PRESET_MODES = new Set<ViewerPresetApplyMode>(['current', 'new-tab', 'replace-windows', 'append-tabs'])
const VALID_PT_ACTIONS = new Set([
  'fit_all', 'select', 'toggle_waypoints', 'color_hierarchies', 'open_panel', 'close_panel',
  'open_import', 'import_text', 'toggle_path', 'remove_path', 'clear_all', 'focus_stage',
])
const VALID_BOUND_TYPES = new Set<UserBoundType>(['fence', 'guide', 'soft', 'exclusive', 'movebound', 'region'])
const VALID_BOUND_TOOLS = new Set<BoundSourceTool>(['fusion_compiler', 'innovus'])
const VALID_ALIGN_EDGES = new Set<SandboxAlignEdge>(['left', 'right', 'hcenter', 'top', 'bottom', 'vcenter'])
const VALID_PACK_CORNERS = new Set<SandboxPackCorner>(['bottom_left', 'top_left', 'bottom_right', 'top_right', 'left', 'right', 'top', 'bottom'])
const VALID_PACK_FLOWS = new Set<SandboxPackFlow>(['column_first', 'row_first'])
const VALID_COMPARE_LAYOUTS = new Set<CompareLayoutMode>(['row', 'col', 'grid'])
const VALID_SANDBOX_FILTERS = new Set<SandboxMacroFilter>(['all', 'sram', 'non_sram', 'bist', 'master'])
const VALID_ORIENTS = new Set<Orient>(['N', 'S', 'E', 'W', 'FN', 'FS', 'FE', 'FW'])
const VALID_SEVERITIES = new Set(['PASS', 'WARN', 'ACTION'])
const VALID_VERDICTS = new Set(['PENDING', 'PASS', 'WARN', 'ACTION', 'N/A'])
const VALID_OVERALL_VERDICTS = new Set(['PENDING', 'PASS', 'WARN', 'ACTION'])
const VALID_HOTSPOT_MODES = new Set(['cell_fc', 'vt_ratio', 'drive_strength', 'routing_density', 'density_delta'])
const VALID_SPATIAL_SIDES = new Set<SpatialSide>(['left', 'right', 'top', 'bottom', 'top_left', 'top_right', 'bottom_left', 'bottom_right'])
const VALID_MACRO_HIGHLIGHT_KINDS = new Set<MacroHighlightKind>(['all', 'sram', 'ip', 'macro', 'non_sram'])

export const MAX_ACTIONS_PER_PLAN = 24
export const MAX_QUERIES_PER_PLAN = 8
export const MAX_QUERY_LIMIT = 80
export const MAX_PATTERNS_PER_HIGHLIGHT = 200

/* -------------------------------------------------------------------------- */
/* Runtime Validation Helpers                                                 */
/* -------------------------------------------------------------------------- */

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asNonEmptyString(v: unknown, maxLen = 400): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  return s.length > 0 ? s.slice(0, maxLen) : undefined
}

function asOptionalString(v: unknown, maxLen = 2000): string | undefined {
  if (typeof v !== 'string') return undefined
  return v.slice(0, maxLen)
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function asPaneTarget(v: unknown): PaneTarget | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4) return v
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 32)
  return undefined
}

function asBbox(v: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 4) return undefined
  const nums = v.map(n => asFiniteNumber(n))
  if (nums.some(n => n === undefined)) return undefined
  const [x0, y0, x1, y1] = nums as [number, number, number, number]
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
}

function asRangePair(v: unknown): [number, number] | null | undefined {
  if (v === null) return null
  if (!Array.isArray(v) || v.length !== 2) return undefined
  const a = asFiniteNumber(v[0])
  const b = asFiniteNumber(v[1])
  if (a === undefined || b === undefined) return undefined
  return [Math.min(a, b), Math.max(a, b)]
}

function asStringArray(v: unknown, maxItems = 40, maxLen = 240): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: string[] = []
  for (const item of v.slice(0, maxItems)) {
    const s = asNonEmptyString(item, maxLen)
    if (s) out.push(s)
  }
  return out
}

function asRulerEndpoint(v: unknown): RulerEndpointSpec | undefined {
  if (!isRecord(v)) return undefined
  const macro = asNonEmptyString(v.macro, 240)
  if (macro) return { macro }
  const x = asFiniteNumber(v.x)
  const y = asFiniteNumber(v.y)
  if (x !== undefined && y !== undefined) return { x, y }
  return undefined
}

export interface ValidationOutcome<T> {
  ok: boolean
  value?: T
  errors: string[]
}

export function validateAction(raw: unknown): ValidationOutcome<FloorplanAction> {
  if (!isRecord(raw)) return { ok: false, errors: ['Action must be an object.'] }
  const type = typeof raw.type === 'string' ? raw.type.trim() : ''
  const pane = asPaneTarget(raw.pane)

  switch (type) {
    case 'camera.fit':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'camera.pan_zoom': {
      const zoom = asFiniteNumber(raw.zoom)
      const panX = asFiniteNumber(raw.panX)
      const panY = asFiniteNumber(raw.panY)
      if (zoom === undefined && panX === undefined && panY === undefined) {
        return { ok: false, errors: ['camera.pan_zoom requires at least one of zoom, panX, panY.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(zoom !== undefined ? { zoom: Math.max(0.5, Math.min(1_000_000, zoom)) } : {}),
          ...(panX !== undefined ? { panX } : {}),
          ...(panY !== undefined ? { panY } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'camera.focus_point': {
      const x = asFiniteNumber(raw.x)
      const y = asFiniteNumber(raw.y)
      if (x === undefined || y === undefined) {
        return { ok: false, errors: ['camera.focus_point requires finite x and y coordinates.'] }
      }
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          x,
          y,
          ...(minZoom !== undefined ? { minZoom: Math.max(0.5, Math.min(1_000_000, minZoom)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'camera.focus_bbox': {
      const bbox = asBbox(raw.bbox)
      if (!bbox) return { ok: false, errors: ['camera.focus_bbox requires bbox: [x0, y0, x1, y1].'] }
      const paddingRatio = asFiniteNumber(raw.paddingRatio)
      return {
        ok: true,
        value: {
          type,
          bbox,
          ...(paddingRatio !== undefined ? { paddingRatio: Math.max(0, Math.min(1, paddingRatio)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'camera.focus_cell': {
      const name = asNonEmptyString(raw.name ?? raw.query ?? raw.cell, 240)
      const x = asFiniteNumber(raw.x)
      const y = asFiniteNumber(raw.y)
      if (!name && (x === undefined || y === undefined)) {
        return { ok: false, errors: ['camera.focus_cell requires name or finite (x, y).'] }
      }
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          ...(name ? { name } : {}),
          ...(x !== undefined && y !== undefined ? { x, y } : {}),
          ...(minZoom !== undefined ? { minZoom: Math.max(0.5, Math.min(1_000_000, minZoom)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'camera.focus_macro': {
      const query = asNonEmptyString(raw.query, 240)
      if (!query) return { ok: false, errors: ['camera.focus_macro requires non-empty query.'] }
      const select = asBoolean(raw.select)
      return {
        ok: true,
        value: { type, query, ...(select !== undefined ? { select } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'camera.focus_module': {
      const query = asNonEmptyString(raw.query, 240)
      if (!query) return { ok: false, errors: ['camera.focus_module requires non-empty query.'] }
      const highlight = asBoolean(raw.highlight)
      return {
        ok: true,
        value: { type, query, ...(highlight !== undefined ? { highlight } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'viewport.set_fullscreen': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['viewport.set_fullscreen requires boolean enabled.'] }
      return { ok: true, value: { type, enabled }, errors: [] }
    }

    case 'view.set_layers': {
      if (!isRecord(raw.layers)) return { ok: false, errors: ['view.set_layers requires a layers object.'] }
      const layers: Partial<Record<CanvasLayerKey, boolean>> = {}
      for (const [k, v] of Object.entries(raw.layers)) {
        if (VALID_LAYERS.has(k as CanvasLayerKey) && typeof v === 'boolean') {
          layers[k as CanvasLayerKey] = v
        }
      }
      if (!Object.keys(layers).length) {
        return { ok: false, errors: ['view.set_layers contained no valid CanvasLayerKey boolean entries.'] }
      }
      return { ok: true, value: { type, layers, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'view.set_color_by': {
      if (typeof raw.colorBy !== 'string' || !VALID_COLOR_BY.has(raw.colorBy as ColorBy)) {
        return { ok: false, errors: ["view.set_color_by requires colorBy: 'kind' | 'bist'."] }
      }
      const bistGroup = asOptionalString(raw.bistGroup, 160)?.trim()
      return {
        ok: true,
        value: {
          type,
          colorBy: raw.colorBy as ColorBy,
          ...(bistGroup !== undefined ? { bistGroup } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'view.set_cell_style': {
      const labelMode = typeof raw.labelMode === 'string' && VALID_LABEL_MODES.has(raw.labelMode)
        ? (raw.labelMode as 'auto' | 'number' | 'focus' | 'off')
        : undefined
      if (labelMode === undefined) {
        return { ok: false, errors: ['view.set_cell_style requires labelMode.'] }
      }
      return {
        ok: true,
        value: {
          type,
          labelMode,
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'view.set_ahb_highlight': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['view.set_ahb_highlight requires boolean enabled.'] }
      return { ok: true, value: { type, enabled }, errors: [] }
    }

    case 'heatmap.set': {
      if (typeof raw.mode !== 'string' || !VALID_DENSITY_MODES.has(raw.mode as DensityMapMode)) {
        return { ok: false, errors: ["heatmap.set requires mode: 'off' | 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density'."] }
      }
      const vtMinLvtPct = asFiniteNumber(raw.vtMinLvtPct)
      const vtSplitLlp = asBoolean(raw.vtSplitLlp)
      const vtFocusClass = typeof raw.vtFocusClass === 'string' && VALID_VT_FOCUS_CLASSES.has(raw.vtFocusClass as VtFocusClass)
        ? (raw.vtFocusClass as VtFocusClass)
        : undefined
      const vtFilterMode = typeof raw.vtFilterMode === 'string' && VALID_VT_FILTER_MODES.has(raw.vtFilterMode as VtFilterMode)
        ? (raw.vtFilterMode as VtFilterMode)
        : undefined
      const vtTargetPct = asFiniteNumber(raw.vtTargetPct)
      const driveFocusBucket = typeof raw.driveFocusBucket === 'string' && VALID_DRIVE_BUCKETS.has(raw.driveFocusBucket as DriveFocusBucket)
        ? (raw.driveFocusBucket as DriveFocusBucket)
        : undefined
      const driveMinPct = asFiniteNumber(raw.driveMinPct)
      const routingMinPct = asFiniteNumber(raw.routingMinPct)
      const routingLayer = typeof raw.routingLayer === 'number' && Number.isInteger(raw.routingLayer)
        ? raw.routingLayer
        : asNonEmptyString(raw.routingLayer, 48)
      return {
        ok: true,
        value: {
          type,
          mode: raw.mode as DensityMapMode,
          ...(vtMinLvtPct !== undefined ? { vtMinLvtPct: Math.max(0, Math.min(100, Math.round(vtMinLvtPct))) } : {}),
          ...(vtSplitLlp !== undefined ? { vtSplitLlp } : {}),
          ...(vtFocusClass !== undefined ? { vtFocusClass } : {}),
          ...(vtFilterMode !== undefined ? { vtFilterMode } : {}),
          ...(vtTargetPct !== undefined ? { vtTargetPct: Math.max(0, Math.min(100, vtTargetPct)) } : {}),
          ...(driveFocusBucket !== undefined ? { driveFocusBucket } : {}),
          ...(driveMinPct !== undefined ? { driveMinPct: Math.max(0, Math.min(100, Math.round(driveMinPct))) } : {}),
          ...(routingLayer !== undefined ? { routingLayer } : {}),
          ...(routingMinPct !== undefined ? { routingMinPct: Math.max(0, Math.min(150, Math.round(routingMinPct))) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'heatmap.set_delta': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['heatmap.set_delta requires boolean enabled.'] }
      const compareStep = asNonEmptyString(raw.compareStep, 64)
      const compareFpId = asNonEmptyString(raw.compareFpId, 120)
      return {
        ok: true,
        value: {
          type,
          enabled,
          ...(compareStep ? { compareStep } : {}),
          ...(compareFpId ? { compareFpId } : {}),
        },
        errors: [],
      }
    }

    case 'heatmap.save_target_lvt': {
      const targetLvtPct = asFiniteNumber(raw.targetLvtPct)
      if (targetLvtPct === undefined) return { ok: false, errors: ['heatmap.save_target_lvt requires numeric targetLvtPct (0..100).'] }
      return { ok: true, value: { type, targetLvtPct: Math.max(0, Math.min(100, Number(targetLvtPct.toFixed(1)))) }, errors: [] }
    }

    case 'pins.set_state': {
      const enabled = asBoolean(raw.enabled)
      const colorMode = raw.colorMode === 'layer' || raw.colorMode === 'direction' ? raw.colorMode : undefined
      if (enabled === undefined && colorMode === undefined) {
        return { ok: false, errors: ['pins.set_state requires enabled or colorMode.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(colorMode !== undefined ? { colorMode } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'routes.set_state': {
      const out: Extract<FloorplanAction, { type: 'routes.set_state' }> = { type }
      if (pane !== undefined) out.pane = pane
      const enabled = asBoolean(raw.enabled)
      if (enabled !== undefined) out.enabled = enabled
      if (raw.mode === 'viewport' || raw.mode === 'search' || raw.mode === 'diff') out.mode = raw.mode
      const showVias = asBoolean(raw.showVias)
      if (showVias !== undefined) out.showVias = showVias
      const opacity = asFiniteNumber(raw.opacity)
      if (opacity !== undefined) out.opacity = Math.max(0.2, Math.min(1.0, opacity))
      const showDiffContext = asBoolean(raw.showDiffContext)
      if (showDiffContext !== undefined) out.showDiffContext = showDiffContext
      const forceViewport = asBoolean(raw.forceViewport)
      if (forceViewport !== undefined) out.forceViewport = forceViewport
      if (raw.layers === 'all' || raw.layers === 'none') out.layers = raw.layers
      else {
        const layers = asStringArray(raw.layers, 24, 48)
        if (layers?.length) out.layers = layers
      }
      return { ok: true, value: out, errors: [] }
    }

    case 'routes.search': {
      const query = asNonEmptyString(raw.query, 200)
      if (!query) return { ok: false, errors: ['routes.search requires non-empty query.'] }
      const kind = raw.kind === 'exact' || raw.kind === 'prefix' ? raw.kind : undefined
      const enable = asBoolean(raw.enable)
      return {
        ok: true,
        value: {
          type,
          query,
          ...(kind ? { kind } : {}),
          ...(enable !== undefined ? { enable } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'routes.focus_pin': {
      const pinId = asNonEmptyString(raw.pinId, 200)
      const index = asFiniteNumber(raw.index)
      const pinName = asNonEmptyString(raw.pinName, 160)
      if (!pinId && index === undefined && !pinName) {
        return { ok: false, errors: ['routes.focus_pin requires pinId, index, or pinName.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(pinId ? { pinId } : {}),
          ...(index !== undefined ? { index: Math.max(0, Math.trunc(index)) } : {}),
          ...(pinName ? { pinName } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'cells.set_filter': {
      if (typeof raw.kind !== 'string' || !VALID_CELL_KIND_FILTERS.has(raw.kind as CellKindFilter)) {
        return { ok: false, errors: ["cells.set_filter requires kind: 'all' | 'ff' | 'lat' | 'seq' | 'std'."] }
      }
      return { ok: true, value: { type, kind: raw.kind as CellKindFilter, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'cells.select': {
      const mode = raw.mode === 'replace' || raw.mode === 'add' || raw.mode === 'clear' ? raw.mode : undefined
      const names = asStringArray(raw.names, 200, 240)
      const pattern = asNonEmptyString(raw.pattern, 200)
      const cellType = typeof raw.cellType === 'string' && ['all', 'ff', 'lat', 'seq', 'normal'].includes(raw.cellType)
        ? (raw.cellType as 'all' | 'ff' | 'lat' | 'seq' | 'normal')
        : undefined
      const bbox = asBbox(raw.bbox)
      const limit = asFiniteNumber(raw.limit)
      const focus = asBoolean(raw.focus)
      const selectMode = asBoolean(raw.selectMode)
      if (mode !== 'clear' && !names?.length && !pattern && !bbox && selectMode === undefined) {
        return { ok: false, errors: ['cells.select requires mode="clear", names, pattern, bbox, or selectMode.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(mode ? { mode } : {}),
          ...(names?.length ? { names } : {}),
          ...(pattern ? { pattern } : {}),
          ...(cellType ? { cellType } : {}),
          ...(bbox ? { bbox } : {}),
          ...(limit !== undefined ? { limit: Math.max(1, Math.min(200, Math.trunc(limit))) } : {}),
          ...(focus !== undefined ? { focus } : {}),
          ...(selectMode !== undefined ? { selectMode } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'cells.paint': {
      const action = raw.action
      if (action !== 'paint' && action !== 'unpaint' && action !== 'clear_color' && action !== 'clear_all' && action !== 'select_color' && action !== 'focus_selected') {
        return { ok: false, errors: ["cells.paint requires action: 'paint' | 'unpaint' | 'clear_color' | 'clear_all' | 'select_color' | 'focus_selected'."] }
      }
      const color = asNonEmptyString(raw.color, 32)
      const focus = asBoolean(raw.focus)
      return {
        ok: true,
        value: {
          type,
          action,
          ...(color ? { color } : {}),
          ...(focus !== undefined ? { focus } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'cells.clear_highlight':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'macros.highlight': {
      const patterns = asStringArray(raw.patterns, MAX_PATTERNS_PER_HIGHLIGHT, 240)
      const kind = typeof raw.kind === 'string' && VALID_MACRO_HIGHLIGHT_KINDS.has(raw.kind as MacroHighlightKind)
        ? (raw.kind as MacroHighlightKind)
        : undefined
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const master = asNonEmptyString(raw.master, 200)
      const bistGroup = asNonEmptyString(raw.bistGroup, 200)
      const module = asNonEmptyString(raw.module, 200)
      const color = asNonEmptyString(raw.color, 32)
      const groupName = asNonEmptyString(raw.groupName, 80)
      const clearPrevious = asBoolean(raw.clearPrevious)
      const focusFirst = asBoolean(raw.focusFirst)
      const distinctColors = asBoolean(raw.distinctColors)
      return {
        ok: true,
        value: {
          type,
          ...(patterns?.length ? { patterns } : {}),
          ...(kind ? { kind } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(master ? { master } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(module ? { module } : {}),
          ...(color ? { color } : {}),
          ...(groupName ? { groupName } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
          ...(focusFirst !== undefined ? { focusFirst } : {}),
          ...(distinctColors !== undefined ? { distinctColors } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'modules.highlight': {
      const patterns = asStringArray(raw.patterns, MAX_PATTERNS_PER_HIGHLIGHT, 240)
      const kind = typeof raw.kind === 'string' && VALID_MACRO_HIGHLIGHT_KINDS.has(raw.kind as MacroHighlightKind)
        ? (raw.kind as MacroHighlightKind)
        : undefined
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const master = asNonEmptyString(raw.master, 200)
      const bistGroup = asNonEmptyString(raw.bistGroup, 200)
      const module = asNonEmptyString(raw.module, 200)
      if (!patterns?.length && !kind && !side && !bbox && !master && !bistGroup && !module) {
        return { ok: false, errors: ['modules.highlight requires patterns or spatial/macro filter.'] }
      }
      const color = asNonEmptyString(raw.color, 32)
      const clearPrevious = asBoolean(raw.clearPrevious)
      const focusFirst = asBoolean(raw.focusFirst)
      return {
        ok: true,
        value: {
          type,
          ...(patterns?.length ? { patterns } : {}),
          ...(kind ? { kind } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(master ? { master } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(module ? { module } : {}),
          ...(color ? { color } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
          ...(focusFirst !== undefined ? { focusFirst } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'modules.color_all': {
      const enabled = asBoolean(raw.enabled)
      return {
        ok: true,
        value: { type, ...(enabled !== undefined ? { enabled } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'modules.clear':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'modules.create_group': {
      const groupName = asNonEmptyString(raw.groupName, 80)
      const patterns = asStringArray(raw.patterns, MAX_PATTERNS_PER_HIGHLIGHT, 240)
      const kind = typeof raw.kind === 'string' && VALID_MACRO_HIGHLIGHT_KINDS.has(raw.kind as MacroHighlightKind)
        ? (raw.kind as MacroHighlightKind)
        : undefined
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const master = asNonEmptyString(raw.master, 200)
      const bistGroup = asNonEmptyString(raw.bistGroup, 200)
      const module = asNonEmptyString(raw.module, 200)
      if (!groupName || (!patterns?.length && !kind && !side && !bbox && !master && !bistGroup && !module)) {
        return { ok: false, errors: ['modules.create_group requires groupName and patterns or spatial/macro filter.'] }
      }
      const color = asNonEmptyString(raw.color, 32)
      const clearPrevious = asBoolean(raw.clearPrevious)
      return {
        ok: true,
        value: {
          type,
          groupName,
          ...(patterns?.length ? { patterns } : {}),
          ...(kind ? { kind } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(master ? { master } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(module ? { module } : {}),
          ...(color ? { color } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'modules.manage': {
      const op = raw.operation
      if (op !== 'rename' && op !== 'recolor' && op !== 'remove' && op !== 'ungroup' && op !== 'reset_offsets') {
        return { ok: false, errors: ["modules.manage requires operation: 'rename' | 'recolor' | 'remove' | 'ungroup' | 'reset_offsets'."] }
      }
      const target = asNonEmptyString(raw.target, 240)
      const newName = asNonEmptyString(raw.newName, 80)
      const color = asNonEmptyString(raw.color, 32)
      if (op !== 'reset_offsets' && !target) return { ok: false, errors: [`modules.manage (${op}) requires target.`] }
      if (op === 'rename' && !newName) return { ok: false, errors: ['modules.manage (rename) requires newName.'] }
      if (op === 'recolor' && !color) return { ok: false, errors: ['modules.manage (recolor) requires color.'] }
      return {
        ok: true,
        value: {
          type,
          operation: op,
          ...(target ? { target } : {}),
          ...(newName ? { newName } : {}),
          ...(color ? { color } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'cts.set_state': {
      const out: Extract<FloorplanAction, { type: 'cts.set_state' }> = { type }
      if (pane !== undefined) out.pane = pane
      const enabled = asBoolean(raw.enabled)
      if (enabled !== undefined) out.enabled = enabled
      if (raw.clock === null) out.clock = null
      else {
        const clk = asNonEmptyString(raw.clock, 160)
        if (clk) out.clock = clk
      }
      const inc = asBoolean(raw.includeDerivedClocks)
      if (inc !== undefined) out.includeDerivedClocks = inc
      if (typeof raw.colorBy === 'string' && VALID_CTS_COLOR_MODES.has(raw.colorBy as CtsColorMode)) {
        out.colorBy = raw.colorBy as CtsColorMode
      }
      if (typeof raw.routeColorBy === 'string' && VALID_CTS_ROUTE_MODES.has(raw.routeColorBy as CtsRouteColorMode)) {
        out.routeColorBy = raw.routeColorBy as CtsRouteColorMode
      }
      const sb = asFiniteNumber(raw.subtreeBuckets)
      if (sb === 8 || sb === 12 || sb === 20) out.subtreeBuckets = sb
      if (raw.selectedNodeId === null) out.selectedNodeId = null
      else {
        const sn = asFiniteNumber(raw.selectedNodeId)
        if (sn !== undefined) out.selectedNodeId = Math.max(0, Math.trunc(sn))
      }
      if (Array.isArray(raw.longestPathClocks)) {
        out.longestPathClocks = asStringArray(raw.longestPathClocks, 24, 160) ?? []
      }
      const showGp = asBoolean(raw.showLongestPathGenPoints)
      if (showGp !== undefined) out.showLongestPathGenPoints = showGp
      const fitLp = asBoolean(raw.fitLongestPaths)
      if (fitLp !== undefined) out.fitLongestPaths = fitLp
      for (const flag of [
        'showSinks',
        'showMacroSinks',
        'showBounds',
        'showClockCells',
        'showTrunkRoutes',
        'showLeafRoutes',
        'highlightNdrShield',
      ] as const) {
        const b = asBoolean(raw[flag])
        if (b !== undefined) out[flag] = b
      }
      if (raw.selectedDepth === null) out.selectedDepth = null
      else {
        const depth = asFiniteNumber(raw.selectedDepth)
        if (depth !== undefined) out.selectedDepth = Math.max(0, Math.min(64, Math.trunc(depth)))
      }
      const latRange = asRangePair(raw.latencyRangePs)
      if (latRange !== undefined) out.latencyRangePs = latRange
      const skewRange = asRangePair(raw.skewRangePs)
      if (skewRange !== undefined) out.skewRangePs = skewRange
      if (raw.boundName === null) out.boundName = null
      else {
        const bn = asNonEmptyString(raw.boundName, 160)
        if (bn) out.boundName = bn
      }
      return { ok: true, value: out, errors: [] }
    }

    case 'cts.focus_sink': {
      const mode = raw.mode
      if (mode !== 'worst_latency' && mode !== 'worst_skew' && mode !== 'oob' && mode !== 'index') {
        return { ok: false, errors: ["cts.focus_sink requires mode: 'worst_latency' | 'worst_skew' | 'oob' | 'index'."] }
      }
      const sinkIdx = asFiniteNumber(raw.sinkIdx)
      if (mode === 'index' && sinkIdx === undefined) {
        return { ok: false, errors: ['cts.focus_sink with mode="index" requires numeric sinkIdx.'] }
      }
      const clock = asNonEmptyString(raw.clock, 160)
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          mode,
          ...(sinkIdx !== undefined ? { sinkIdx: Math.max(0, Math.trunc(sinkIdx)) } : {}),
          ...(clock ? { clock } : {}),
          ...(minZoom !== undefined ? { minZoom: Math.max(0.5, Math.min(1_000_000, minZoom)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'cts.open_tab': {
      if (typeof raw.tab !== 'string' || !VALID_CTS_PANEL_TABS.has(raw.tab as CtsPanelTab)) {
        return { ok: false, errors: ["cts.open_tab requires tab: 'overview' | 'sinks' | 'tree'."] }
      }
      return { ok: true, value: { type, tab: raw.tab as CtsPanelTab, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'cts.open_tree_split': {
      const axis = raw.axis === 'row' || raw.axis === 'col' ? (raw.axis as SplitAxis) : undefined
      const graphMode = typeof raw.graphMode === 'string' && VALID_CTS_GRAPH_MODES.has(raw.graphMode)
        ? (raw.graphMode as 'hierarchy' | 'latency' | 'levels' | 'hist')
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(axis ? { axis } : {}),
          ...(graphMode ? { graphMode } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'tabs.create': {
      const title = asNonEmptyString(raw.title, 60)
      return { ok: true, value: { type, ...(title ? { title } : {}) }, errors: [] }
    }

    case 'tabs.select': {
      const tabId = asNonEmptyString(raw.tabId, 120)
      const index = asFiniteNumber(raw.index)
      const title = asNonEmptyString(raw.title, 80)
      if (!tabId && index === undefined && !title) {
        return { ok: false, errors: ['tabs.select requires tabId, index, or title.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(tabId ? { tabId } : {}),
          ...(index !== undefined ? { index: Math.max(0, Math.trunc(index)) } : {}),
          ...(title ? { title } : {}),
        },
        errors: [],
      }
    }

    case 'tabs.rename': {
      const title = asNonEmptyString(raw.title, 60)
      if (!title) return { ok: false, errors: ['tabs.rename requires non-empty title.'] }
      const tabId = asNonEmptyString(raw.tabId, 120)
      return { ok: true, value: { type, title, ...(tabId ? { tabId } : {}) }, errors: [] }
    }

    case 'tabs.close': {
      const tabId = asNonEmptyString(raw.tabId, 120)
      return { ok: true, value: { type, ...(tabId ? { tabId } : {}) }, errors: [] }
    }

    case 'tabs.reorder': {
      const tabId = asNonEmptyString(raw.tabId, 120)
      const fromIndex = asFiniteNumber(raw.fromIndex)
      const toIndex = asFiniteNumber(raw.toIndex)
      if (toIndex === undefined) return { ok: false, errors: ['tabs.reorder requires numeric toIndex.'] }
      return {
        ok: true,
        value: {
          type,
          ...(tabId ? { tabId } : {}),
          ...(fromIndex !== undefined ? { fromIndex: Math.max(0, Math.trunc(fromIndex)) } : {}),
          toIndex: Math.max(0, Math.trunc(toIndex)),
        },
        errors: [],
      }
    }

    case 'split.split': {
      const axis = raw.axis
      if (axis !== 'row' && axis !== 'col') return { ok: false, errors: ["split.split requires axis: 'row' | 'col'."] }
      const sourcePane = asPaneTarget(raw.sourcePane)
      const targetStep = asNonEmptyString(raw.targetStep, 48)
      return {
        ok: true,
        value: {
          type,
          axis,
          ...(sourcePane !== undefined ? { sourcePane } : {}),
          ...(targetStep ? { targetStep } : {}),
        },
        errors: [],
      }
    }

    case 'split.compare': {
      if (!Array.isArray(raw.panes) || raw.panes.length < 2 || raw.panes.length > 4) {
        return { ok: false, errors: ['split.compare requires panes array of length 2..4.'] }
      }
      const layout = typeof raw.layout === 'string' && VALID_COMPARE_LAYOUTS.has(raw.layout as CompareLayoutMode)
        ? (raw.layout as CompareLayoutMode)
        : undefined
      const cameraSync = asBoolean(raw.cameraSync)
      const panes: ComparePaneSpec[] = []
      for (const item of raw.panes.slice(0, 4)) {
        if (!isRecord(item)) return { ok: false, errors: ['Each split.compare pane entry must be an object.'] }
        const spec: ComparePaneSpec = {}
        const proj = asNonEmptyString(item.project, 120)
        if (proj) spec.project = proj
        const blk = asNonEmptyString(item.block, 120)
        if (blk) spec.block = blk
        const ver = asNonEmptyString(item.version, 120)
        if (ver) spec.version = ver
        const st = asNonEmptyString(item.step, 64)
        if (st) spec.step = st
        const fid = asNonEmptyString(item.fpId, 120)
        if (fid) spec.fpId = fid
        if (typeof item.densityMap === 'string' && VALID_DENSITY_MODES.has(item.densityMap as DensityMapMode)) {
          spec.densityMap = item.densityMap as DensityMapMode
        }
        const vtMin = asFiniteNumber(item.vtMinLvtPct)
        if (vtMin !== undefined) spec.vtMinLvtPct = Math.max(0, Math.min(100, Math.round(vtMin)))
        const rMin = asFiniteNumber(item.routingMinPct)
        if (rMin !== undefined) spec.routingMinPct = Math.max(0, Math.min(150, Math.round(rMin)))
        if (typeof item.routingLayer === 'number' && Number.isInteger(item.routingLayer)) {
          spec.routingLayer = item.routingLayer
        } else {
          const rl = asNonEmptyString(item.routingLayer, 48)
          if (rl) spec.routingLayer = rl
        }
        const ctsOn = asBoolean(item.ctsEnabled)
        if (ctsOn !== undefined) spec.ctsEnabled = ctsOn
        if (typeof item.ctsColorBy === 'string' && VALID_CTS_COLOR_MODES.has(item.ctsColorBy as CtsColorMode)) {
          spec.ctsColorBy = item.ctsColorBy as CtsColorMode
        }
        if (typeof item.colorBy === 'string' && VALID_COLOR_BY.has(item.colorBy as ColorBy)) {
          spec.colorBy = item.colorBy as ColorBy
        }
        panes.push(spec)
      }
      return {
        ok: true,
        value: {
          type,
          ...(layout ? { layout } : {}),
          ...(cameraSync !== undefined ? { cameraSync } : {}),
          panes,
        },
        errors: [],
      }
    }

    case 'split.focus': {
      const target = asPaneTarget(raw.pane)
      if (target === undefined || target === 'all' || target === 'focused') {
        return { ok: false, errors: ['split.focus requires pane number (1..4) or paneId.'] }
      }
      return { ok: true, value: { type, pane: target }, errors: [] }
    }

    case 'split.close':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'split.unsplit_all':
    case 'split.swap':
      return { ok: true, value: { type }, errors: [] }

    case 'split.set_camera_sync': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['split.set_camera_sync requires boolean enabled.'] }
      return { ok: true, value: { type, enabled }, errors: [] }
    }

    case 'split.set_pane_view': {
      const viewMode = raw.viewMode
      if (viewMode !== 'layout' && viewMode !== 'cts_tree') {
        return { ok: false, errors: ["split.set_pane_view requires viewMode: 'layout' | 'cts_tree'."] }
      }
      return { ok: true, value: { type, viewMode, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'split.set_ratio': {
      const ratio = asFiniteNumber(raw.ratio)
      if (ratio === undefined) return { ok: false, errors: ['split.set_ratio requires numeric ratio (0.15..0.85).'] }
      const branchId = asNonEmptyString(raw.branchId, 120)
      return {
        ok: true,
        value: { type, ...(branchId ? { branchId } : {}), ratio: Math.max(0.15, Math.min(0.85, ratio)) },
        errors: [],
      }
    }

    case 'scope.switch_step': {
      const step = asNonEmptyString(raw.step, 48)
      const fpId = asNonEmptyString(raw.fpId, 120)
      if (!step && !fpId) return { ok: false, errors: ['scope.switch_step requires step or fpId.'] }
      return {
        ok: true,
        value: { type, ...(step ? { step } : {}), ...(fpId ? { fpId } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'scope.set_compare': {
      const step = raw.step === null ? null : asNonEmptyString(raw.step, 48)
      const fpId = raw.fpId === null ? null : asNonEmptyString(raw.fpId, 120)
      return {
        ok: true,
        value: { type, ...(step !== undefined ? { step } : {}), ...(fpId !== undefined ? { fpId } : {}) },
        errors: [],
      }
    }

    case 'scope.select_workspace': {
      const project = asNonEmptyString(raw.project, 160)
      const block = asNonEmptyString(raw.block, 160)
      const version = asNonEmptyString(raw.version, 160)
      if (!project && !block && !version) {
        return { ok: false, errors: ['scope.select_workspace requires project, block, or version.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(project ? { project } : {}),
          ...(block ? { block } : {}),
          ...(version ? { version } : {}),
        },
        errors: [],
      }
    }

    case 'ui.set_inspector_tab': {
      if (typeof raw.tab !== 'string' || !VALID_INSPECTOR_TABS.has(raw.tab as InspectorTab)) {
        return { ok: false, errors: ["ui.set_inspector_tab requires tab: 'layout' | 'cts' | 'metrics' | 'review'."] }
      }
      return { ok: true, value: { type, tab: raw.tab as InspectorTab, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'ui.set_floating_panel': {
      const open = asBoolean(raw.open)
      if (typeof raw.panel !== 'string' || !VALID_FLOATING_PANELS.has(raw.panel) || open === undefined) {
        return { ok: false, errors: ["ui.set_floating_panel requires panel ('mod'|'cts'|'pt'|'nav') and boolean open."] }
      }
      return {
        ok: true,
        value: { type, panel: raw.panel as 'mod' | 'cts' | 'pt' | 'nav', open, ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'ui.set_layout': {
      const stepProgression = asBoolean(raw.stepProgression)
      const inspectorWidth = raw.inspectorWidth === 'auto' || raw.inspectorWidth === 'narrow' || raw.inspectorWidth === 'wide'
        ? raw.inspectorWidth
        : undefined
      const reuseDialog = raw.reuseDialog === 'close' || raw.reuseDialog === 'project' || raw.reuseDialog === 'presets'
        || raw.reuseDialog === 'viewer-presets' || raw.reuseDialog === 'json'
        ? raw.reuseDialog
        : undefined
      const topReviewMode = raw.topReviewMode === 'planner' || raw.topReviewMode === 'viewer'
        ? raw.topReviewMode
        : undefined
      const metricsUploadId = asNonEmptyString(raw.metricsUploadId, 120)
      if (
        stepProgression === undefined && !inspectorWidth && !reuseDialog
        && !topReviewMode && !metricsUploadId
      ) {
        return { ok: false, errors: ['ui.set_layout requires at least one layout option.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(stepProgression !== undefined ? { stepProgression } : {}),
          ...(inspectorWidth ? { inspectorWidth } : {}),
          ...(reuseDialog ? { reuseDialog } : {}),
          ...(topReviewMode ? { topReviewMode } : {}),
          ...(metricsUploadId ? { metricsUploadId } : {}),
        },
        errors: [],
      }
    }

    case 'preset.apply': {
      const name = asNonEmptyString(raw.name, 120)
      if (!name) return { ok: false, errors: ['preset.apply requires non-empty name.'] }
      const mode = typeof raw.mode === 'string' && VALID_PRESET_MODES.has(raw.mode as ViewerPresetApplyMode)
        ? (raw.mode as ViewerPresetApplyMode)
        : undefined
      const preserveCamera = asBoolean(raw.preserveCamera)
      return {
        ok: true,
        value: { type, name, ...(mode ? { mode } : {}), ...(preserveCamera !== undefined ? { preserveCamera } : {}) },
        errors: [],
      }
    }

    case 'preset.save': {
      const name = asNonEmptyString(raw.name, 80)
      if (!name) return { ok: false, errors: ['preset.save requires non-empty name.'] }
      const scope = raw.scope === 'shared' || raw.scope === 'personal' ? raw.scope : undefined
      return { ok: true, value: { type, name, ...(scope ? { scope } : {}) }, errors: [] }
    }

    case 'preset.delete': {
      const target = asNonEmptyString(raw.target, 120)
      if (!target) return { ok: false, errors: ['preset.delete requires non-empty target.'] }
      return { ok: true, value: { type, target }, errors: [] }
    }

    case 'ruler.measure': {
      const from = asRulerEndpoint(raw.from)
      const to = asRulerEndpoint(raw.to)
      if (!from || !to) return { ok: false, errors: ['ruler.measure requires valid from and to endpoints.'] }
      const manhattan = asBoolean(raw.manhattan)
      return {
        ok: true,
        value: {
          type,
          from,
          to,
          ...(manhattan !== undefined ? { manhattan } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'ruler.clear':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'ruler.set_options': {
      const subMode = raw.subMode === 'measure' || raw.subMode === 'chop' ? raw.subMode : undefined
      const autoChop = asBoolean(raw.autoChop)
      const channelsOnly = asBoolean(raw.channelsOnly)
      const snapOn = asBoolean(raw.snapOn)
      const manhattan = asBoolean(raw.manhattan)
      const explode = asBoolean(raw.explode)
      const undo = asBoolean(raw.undo)
      const removeIndex = asFiniteNumber(raw.removeIndex)
      return {
        ok: true,
        value: {
          type,
          ...(subMode ? { subMode } : {}),
          ...(autoChop !== undefined ? { autoChop } : {}),
          ...(channelsOnly !== undefined ? { channelsOnly } : {}),
          ...(snapOn !== undefined ? { snapOn } : {}),
          ...(manhattan !== undefined ? { manhattan } : {}),
          ...(explode !== undefined ? { explode } : {}),
          ...(undo !== undefined ? { undo } : {}),
          ...(removeIndex !== undefined ? { removeIndex: Math.max(0, Math.trunc(removeIndex)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'pt.control': {
      if (typeof raw.action !== 'string' || !VALID_PT_ACTIONS.has(raw.action)) {
        return { ok: false, errors: ['pt.control requires a valid action.'] }
      }
      const pathId = asNonEmptyString(raw.pathId, 120)
      const showWaypoints = asBoolean(raw.showWaypoints)
      const reportText = asOptionalString(raw.reportText, 120_000)
      const importMode = raw.importMode === 'append' || raw.importMode === 'replace' ? raw.importMode : undefined
      const stageIndex = asFiniteNumber(raw.stageIndex)
      if (raw.action === 'import_text' && (!reportText || !reportText.trim())) {
        return { ok: false, errors: ['pt.control (import_text) requires non-empty reportText.'] }
      }
      return {
        ok: true,
        value: {
          type,
          action: raw.action as Extract<FloorplanAction, { type: 'pt.control' }>['action'],
          ...(pathId ? { pathId } : {}),
          ...(showWaypoints !== undefined ? { showWaypoints } : {}),
          ...(reportText !== undefined ? { reportText } : {}),
          ...(importMode ? { importMode } : {}),
          ...(stageIndex !== undefined ? { stageIndex: Math.max(0, Math.trunc(stageIndex)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'tool.set': {
      if (typeof raw.tool !== 'string' || !VALID_TOOLS.has(raw.tool as CanvasTool)) {
        return { ok: false, errors: ["tool.set requires tool: 'inspect' | 'ruler' | 'pin' | 'sandbox'."] }
      }
      return { ok: true, value: { type, tool: raw.tool as CanvasTool }, errors: [] }
    }

    case 'capture.snapshot': {
      const caption = asNonEmptyString(raw.caption, 160)
      return { ok: true, value: { type, ...(caption ? { caption } : {}), ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    // ── B1. CMU Bounds ──
    case 'bound.add_from_tcl': {
      const tcl = asNonEmptyString(raw.tcl, 16000)
      if (!tcl) return { ok: false, errors: ['bound.add_from_tcl requires non-empty tcl text.'] }
      const tool = raw.tool === 'auto' || (typeof raw.tool === 'string' && VALID_BOUND_TOOLS.has(raw.tool as BoundSourceTool))
        ? (raw.tool as 'auto' | BoundSourceTool)
        : undefined
      return { ok: true, value: { type, tcl, ...(tool ? { tool } : {}) }, errors: [] }
    }

    case 'bound.add_box': {
      const bbox = asBbox(raw.bbox)
      if (!bbox) return { ok: false, errors: ['bound.add_box requires bbox: [x0, y0, x1, y1].'] }
      const name = asNonEmptyString(raw.name, 80)
      const boundType = typeof raw.boundType === 'string' && VALID_BOUND_TYPES.has(raw.boundType as UserBoundType)
        ? (raw.boundType as UserBoundType)
        : undefined
      const memberPatterns = asStringArray(raw.memberPatterns, 20, 240)
      const sourceTool = typeof raw.sourceTool === 'string' && VALID_BOUND_TOOLS.has(raw.sourceTool as BoundSourceTool)
        ? (raw.sourceTool as BoundSourceTool)
        : undefined
      const ffOnly = asBoolean(raw.ffOnly)
      return {
        ok: true,
        value: {
          type,
          bbox,
          ...(name ? { name } : {}),
          ...(boundType ? { boundType } : {}),
          ...(memberPatterns?.length ? { memberPatterns } : {}),
          ...(sourceTool ? { sourceTool } : {}),
          ...(ffOnly !== undefined ? { ffOnly } : {}),
        },
        errors: [],
      }
    }

    case 'bound.update': {
      const nameOrId = asNonEmptyString(raw.nameOrId, 160)
      if (!nameOrId) return { ok: false, errors: ['bound.update requires non-empty nameOrId.'] }
      const name = asNonEmptyString(raw.name, 80)
      const boundType = typeof raw.boundType === 'string' && VALID_BOUND_TYPES.has(raw.boundType as UserBoundType)
        ? (raw.boundType as UserBoundType)
        : undefined
      const bbox = asBbox(raw.bbox)
      const ffOnly = asBoolean(raw.ffOnly)
      const memberPatterns = asStringArray(raw.memberPatterns, 20, 240)
      const color = asNonEmptyString(raw.color, 32)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          nameOrId,
          ...(name ? { name } : {}),
          ...(boundType ? { boundType } : {}),
          ...(bbox ? { bbox } : {}),
          ...(ffOnly !== undefined ? { ffOnly } : {}),
          ...(memberPatterns ? { memberPatterns } : {}),
          ...(color ? { color } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'bound.set_options': {
      const drawMode = asBoolean(raw.drawMode)
      const drawFfOnly = asBoolean(raw.drawFfOnly)
      const preferredTool = typeof raw.preferredTool === 'string' && VALID_BOUND_TOOLS.has(raw.preferredTool as BoundSourceTool)
        ? (raw.preferredTool as BoundSourceTool)
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(drawMode !== undefined ? { drawMode } : {}),
          ...(drawFfOnly !== undefined ? { drawFfOnly } : {}),
          ...(preferredTool ? { preferredTool } : {}),
        },
        errors: [],
      }
    }

    case 'bound.focus':
    case 'bound.highlight_targets':
    case 'bound.remove': {
      const nameOrId = asNonEmptyString(raw.nameOrId, 160)
      if (!nameOrId) return { ok: false, errors: [`${type} requires non-empty nameOrId.`] }
      return { ok: true, value: { type, nameOrId }, errors: [] }
    }

    case 'bound.toggle_violations': {
      const enabled = asBoolean(raw.enabled)
      if (enabled === undefined) return { ok: false, errors: ['bound.toggle_violations requires boolean enabled.'] }
      return { ok: true, value: { type, enabled }, errors: [] }
    }

    case 'blockage.add': {
      const bbox = asBbox(raw.bbox)
      if (!bbox) return { ok: false, errors: ['blockage.add requires bbox: [x0, y0, x1, y1].'] }
      const name = asNonEmptyString(raw.name, 120)
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const maxDensityPct = asFiniteNumber(raw.maxDensityPct)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          bbox,
          ...(name ? { name } : {}),
          ...(kind ? { kind } : {}),
          ...(maxDensityPct !== undefined ? { maxDensityPct: Math.max(1, Math.min(99, maxDensityPct)) } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'blockage.update': {
      const target = asNonEmptyString(raw.target, 160)
      if (!target) return { ok: false, errors: ['blockage.update requires non-empty target.'] }
      const name = asNonEmptyString(raw.name, 120)
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const bbox = asBbox(raw.bbox)
      const maxDensityPct = asFiniteNumber(raw.maxDensityPct)
      const note = asOptionalString(raw.note, 400)
      return {
        ok: true,
        value: {
          type,
          target,
          ...(name ? { name } : {}),
          ...(kind ? { kind } : {}),
          ...(bbox ? { bbox } : {}),
          ...(maxDensityPct !== undefined ? { maxDensityPct: Math.max(1, Math.min(99, maxDensityPct)) } : {}),
          ...(note !== undefined ? { note } : {}),
        },
        errors: [],
      }
    }

    case 'blockage.remove':
    case 'blockage.restore': {
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      const rawTarget = asNonEmptyString(raw.target, 160)
      const target = rawTarget || (kind ? 'all' : undefined)
      if (!target) return { ok: false, errors: [`${type} requires non-empty target.`] }
      return { ok: true, value: { type, target, ...(kind ? { kind } : {}) }, errors: [] }
    }

    case 'blockage.focus': {
      const target = asNonEmptyString(raw.target, 160)
      if (!target) return { ok: false, errors: ['blockage.focus requires non-empty target.'] }
      const select = asBoolean(raw.select)
      return { ok: true, value: { type, target, ...(select !== undefined ? { select } : {}) }, errors: [] }
    }

    case 'blockage.set_draw_mode': {
      const kind = raw.kind === null
        ? null
        : (typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind) ? (raw.kind as BlockageKind) : undefined)
      if (kind === undefined) {
        return { ok: false, errors: ["blockage.set_draw_mode requires kind: 'soft_blockage' | 'blockage' | 'partial_blockage' | null."] }
      }
      return { ok: true, value: { type, kind }, errors: [] }
    }

    // ── B2. Sandbox Macro Placement ──
    case 'sandbox.select_macros': {
      const filter = typeof raw.filter === 'string' && VALID_SANDBOX_FILTERS.has(raw.filter as SandboxMacroFilter)
        ? (raw.filter as SandboxMacroFilter)
        : undefined
      const patterns = asStringArray(raw.patterns, 30, 240)
      const bistGroup = asNonEmptyString(raw.bistGroup, 160)
      const master = asNonEmptyString(raw.master, 160)
      if (!filter && !patterns?.length && !bistGroup && !master) {
        return { ok: false, errors: ['sandbox.select_macros requires filter, patterns, bistGroup, or master.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(filter ? { filter } : {}),
          ...(patterns?.length ? { patterns } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(master ? { master } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.move': {
      const targets = asStringArray(raw.targets, 60, 240)
      const dx = asFiniteNumber(raw.dx)
      const dy = asFiniteNumber(raw.dy)
      const llx = asFiniteNumber(raw.llx)
      const lly = asFiniteNumber(raw.lly)
      if (dx === undefined && dy === undefined && llx === undefined && lly === undefined) {
        return { ok: false, errors: ['sandbox.move requires dx/dy or llx/lly.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(dx !== undefined ? { dx } : {}),
          ...(dy !== undefined ? { dy } : {}),
          ...(llx !== undefined ? { llx } : {}),
          ...(lly !== undefined ? { lly } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.align': {
      if (typeof raw.edge !== 'string' || !VALID_ALIGN_EDGES.has(raw.edge as SandboxAlignEdge)) {
        return { ok: false, errors: ['sandbox.align requires a valid edge.'] }
      }
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, edge: raw.edge as SandboxAlignEdge, ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.stack': {
      if (raw.axis !== 'x' && raw.axis !== 'y') {
        return { ok: false, errors: ["sandbox.stack requires axis: 'x' | 'y'."] }
      }
      const gapUm = asFiniteNumber(raw.gapUm)
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: {
          type,
          axis: raw.axis,
          ...(gapUm !== undefined ? { gapUm: Math.max(0, Math.min(2000, gapUm)) } : {}),
          ...(targets?.length ? { targets } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.pack_grid': {
      const targets = asStringArray(raw.targets, 60, 240)
      const kind = raw.kind === 'all' || raw.kind === 'sram' || raw.kind === 'non_sram' ? raw.kind : undefined
      const corner = typeof raw.corner === 'string' && VALID_PACK_CORNERS.has(raw.corner as SandboxPackCorner)
        ? (raw.corner as SandboxPackCorner)
        : undefined
      const flow = typeof raw.flow === 'string' && VALID_PACK_FLOWS.has(raw.flow as SandboxPackFlow)
        ? (raw.flow as SandboxPackFlow)
        : undefined
      const gapUm = asFiniteNumber(raw.gapUm)
      const gapXUm = asFiniteNumber(raw.gapXUm)
      const gapYUm = asFiniteNumber(raw.gapYUm)
      const obstacleGapUm = asFiniteNumber(raw.obstacleGapUm)
      const marginUm = asFiniteNumber(raw.marginUm)
      const tiers = asFiniteNumber(raw.tiers)
      const maxTiers = asFiniteNumber(raw.maxTiers)
      const sortBy = raw.sortBy === 'width_desc' || raw.sortBy === 'height_desc' || raw.sortBy === 'area_desc' || raw.sortBy === 'name'
        ? raw.sortBy
        : undefined
      const respectHalo = asBoolean(raw.respectHalo)
      const clampedTiers = tiers !== undefined ? Math.max(1, Math.min(12, Math.trunc(tiers))) : undefined
      const clampedMaxTiers = maxTiers !== undefined
        ? Math.max(clampedTiers ?? 1, Math.min(12, Math.trunc(maxTiers)))
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(kind ? { kind } : {}),
          ...(corner ? { corner } : {}),
          ...(flow ? { flow } : {}),
          ...(gapUm !== undefined ? { gapUm: Math.max(0, Math.min(2000, gapUm)) } : {}),
          ...(gapXUm !== undefined ? { gapXUm: Math.max(0, Math.min(2000, gapXUm)) } : {}),
          ...(gapYUm !== undefined ? { gapYUm: Math.max(0, Math.min(2000, gapYUm)) } : {}),
          ...(obstacleGapUm !== undefined ? { obstacleGapUm: Math.max(0, Math.min(2000, obstacleGapUm)) } : {}),
          ...(marginUm !== undefined ? { marginUm: Math.max(0, Math.min(2000, marginUm)) } : {}),
          ...(clampedTiers !== undefined ? { tiers: clampedTiers } : {}),
          ...(clampedMaxTiers !== undefined ? { maxTiers: clampedMaxTiers } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(respectHalo !== undefined ? { respectHalo } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.orient': {
      const op = raw.op
      if (op !== 'flip_x' && op !== 'flip_y' && op !== 'rotate_90' && op !== 'set') {
        return { ok: false, errors: ["sandbox.orient requires op: 'flip_x' | 'flip_y' | 'rotate_90' | 'set'."] }
      }
      const orient = typeof raw.orient === 'string' && VALID_ORIENTS.has(raw.orient as Orient)
        ? (raw.orient as Orient)
        : undefined
      if (op === 'set' && !orient) return { ok: false, errors: ['sandbox.orient with op="set" requires valid orient.'] }
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, op, ...(orient ? { orient } : {}), ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.toggle_lock': {
      const locked = asBoolean(raw.locked)
      const targets = asStringArray(raw.targets, 60, 240)
      return {
        ok: true,
        value: { type, ...(locked !== undefined ? { locked } : {}), ...(targets?.length ? { targets } : {}) },
        errors: [],
      }
    }

    case 'sandbox.set_halo': {
      const targets = asStringArray(raw.targets, 60, 240)
      const reset = asBoolean(raw.reset)
      let haloUm: number | [number, number, number, number] | undefined
      const numHalo = asFiniteNumber(raw.haloUm)
      if (numHalo !== undefined) {
        haloUm = Math.max(0, Math.min(500, numHalo))
      } else if (Array.isArray(raw.haloUm) && raw.haloUm.length === 4) {
        const nums = raw.haloUm.map(v => asFiniteNumber(v))
        if (nums.every(v => v !== undefined)) {
          haloUm = nums.map(v => Math.max(0, Math.min(500, v!))) as [number, number, number, number]
        }
      }
      if (!reset && haloUm === undefined) {
        return { ok: false, errors: ['sandbox.set_halo requires haloUm (number or [L,B,R,T]) or reset=true.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(haloUm !== undefined ? { haloUm } : {}),
          ...(reset !== undefined ? { reset } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.set_snap': {
      const enabled = asBoolean(raw.enabled)
      const gridRaw = asFiniteNumber(raw.gridUm)
      const gridUm = gridRaw === 0 || gridRaw === 1 || gridRaw === 5 || gridRaw === 10 ? gridRaw : undefined
      const onlyChangedTcl = asBoolean(raw.onlyChangedTcl)
      return {
        ok: true,
        value: {
          type,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(gridUm !== undefined ? { gridUm } : {}),
          ...(onlyChangedTcl !== undefined ? { onlyChangedTcl } : {}),
        },
        errors: [],
      }
    }

    case 'sandbox.history': {
      const direction = raw.direction
      if (direction !== 'undo' && direction !== 'redo') {
        return { ok: false, errors: ["sandbox.history requires direction: 'undo' | 'redo'."] }
      }
      return { ok: true, value: { type, direction }, errors: [] }
    }

    case 'sandbox.export_tcl': {
      const format = raw.format
      if (format !== 'innovus' && format !== 'icc2' && format !== 'csv') {
        return { ok: false, errors: ["sandbox.export_tcl requires format: 'innovus' | 'icc2' | 'csv'."] }
      }
      const onlyChanged = asBoolean(raw.onlyChanged)
      return { ok: true, value: { type, format, ...(onlyChanged !== undefined ? { onlyChanged } : {}) }, errors: [] }
    }

    case 'sandbox.reset': {
      const targets = asStringArray(raw.targets, 60, 240)
      return { ok: true, value: { type, ...(targets?.length ? { targets } : {}) }, errors: [] }
    }

    // ── B3. Review & Checklist ──
    case 'review.select_step': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const summary = asBoolean(raw.summary)
      const openView = asBoolean(raw.openView)
      if (stepIndex === undefined && !itemId && !itemQuery && summary === undefined) {
        return { ok: false, errors: ['review.select_step requires stepIndex, itemId, itemQuery, or summary.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(openView !== undefined ? { openView } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.open_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const viewCaption = asNonEmptyString(raw.viewCaption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(viewCaption ? { viewCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.add_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const caption = asNonEmptyString(raw.caption, 120)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(caption ? { caption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.rename_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      if (!caption) return { ok: false, errors: ['checklist.rename_view requires non-empty caption.'] }
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      return {
        ok: true,
        value: {
          type,
          caption,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.remove_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const viewCaption = asNonEmptyString(raw.viewCaption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(viewCaption ? { viewCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.reset_view': {
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      return {
        ok: true,
        value: {
          type,
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          ...(itemId ? { itemId } : {}),
          ...(itemQuery ? { itemQuery } : {}),
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.add_custom_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      return { ok: true, value: { type, ...(caption ? { caption } : {}) }, errors: [] }
    }

    case 'checklist.open_custom_view':
    case 'checklist.remove_custom_view': {
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const caption = asNonEmptyString(raw.caption, 160)
      return {
        ok: true,
        value: {
          type,
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(caption ? { caption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.rename_custom_view': {
      const caption = asNonEmptyString(raw.caption, 120)
      if (!caption) return { ok: false, errors: ['checklist.rename_custom_view requires non-empty caption.'] }
      const viewIndex = asFiniteNumber(raw.viewIndex)
      const viewId = asNonEmptyString(raw.viewId, 80)
      const targetCaption = asNonEmptyString(raw.targetCaption, 160)
      return {
        ok: true,
        value: {
          type,
          caption,
          ...(viewIndex !== undefined ? { viewIndex: Math.max(1, Math.trunc(viewIndex)) } : {}),
          ...(viewId ? { viewId } : {}),
          ...(targetCaption ? { targetCaption } : {}),
        },
        errors: [],
      }
    }

    case 'checklist.save_template': {
      const op = raw.operation
      if (op !== 'add_item' && op !== 'toggle_item' && op !== 'add_cts_items' && op !== 'reset_defaults') {
        return { ok: false, errors: ["checklist.save_template requires operation: 'add_item' | 'toggle_item' | 'add_cts_items' | 'reset_defaults'."] }
      }
      const title = asNonEmptyString(raw.title, 160)
      const category = asNonEmptyString(raw.category, 60)
      const itemId = asNonEmptyString(raw.itemId, 80)
      const active = asBoolean(raw.active)
      if (op === 'add_item' && !title) return { ok: false, errors: ['checklist.save_template (add_item) requires title.'] }
      if (op === 'toggle_item' && !itemId) return { ok: false, errors: ['checklist.save_template (toggle_item) requires itemId.'] }
      return {
        ok: true,
        value: {
          type,
          operation: op,
          ...(title ? { title } : {}),
          ...(category ? { category } : {}),
          ...(itemId ? { itemId } : {}),
          ...(active !== undefined ? { active } : {}),
        },
        errors: [],
      }
    }

    case 'review.add_pin': {
      const x = asFiniteNumber(raw.x)
      const y = asFiniteNumber(raw.y)
      const title = asNonEmptyString(raw.title, 120)
      if (x === undefined || y === undefined || !title) {
        return { ok: false, errors: ['review.add_pin requires x, y, and title.'] }
      }
      const comment = asOptionalString(raw.comment, 1000)
      const severity = typeof raw.severity === 'string' && VALID_SEVERITIES.has(raw.severity)
        ? (raw.severity as 'PASS' | 'WARN' | 'ACTION')
        : undefined
      return {
        ok: true,
        value: { type, x, y, title, ...(comment !== undefined ? { comment } : {}), ...(severity ? { severity } : {}) },
        errors: [],
      }
    }

    case 'review.manage_pin': {
      const op = raw.operation
      if (op !== 'focus' && op !== 'edit' && op !== 'resolve' && op !== 'reopen' && op !== 'remove') {
        return { ok: false, errors: ["review.manage_pin requires operation: 'focus' | 'edit' | 'resolve' | 'reopen' | 'remove'."] }
      }
      const targetNum = asFiniteNumber(raw.target)
      const targetStr = asNonEmptyString(raw.target, 160)
      const target = targetNum !== undefined ? Math.max(0, Math.trunc(targetNum)) : targetStr
      if (target === undefined) return { ok: false, errors: ['review.manage_pin requires target (pin id, title, or 1-based index).'] }
      const title = asNonEmptyString(raw.title, 160)
      const comment = asOptionalString(raw.comment, 1000)
      const severity = typeof raw.severity === 'string' && VALID_SEVERITIES.has(raw.severity)
        ? (raw.severity as 'PASS' | 'WARN' | 'ACTION')
        : undefined
      return {
        ok: true,
        value: {
          type,
          operation: op,
          target,
          ...(title ? { title } : {}),
          ...(comment !== undefined ? { comment } : {}),
          ...(severity ? { severity } : {}),
        },
        errors: [],
      }
    }

    case 'review.set_verdict': {
      if (typeof raw.verdict !== 'string' || !VALID_VERDICTS.has(raw.verdict)) {
        return { ok: false, errors: ['review.set_verdict requires valid verdict.'] }
      }
      const itemId = asNonEmptyString(raw.itemId, 80)
      const stepIndex = asFiniteNumber(raw.stepIndex)
      const comment = asOptionalString(raw.comment, 2000)
      const includeInExport = asBoolean(raw.includeInExport)
      return {
        ok: true,
        value: {
          type,
          ...(itemId ? { itemId } : {}),
          ...(stepIndex !== undefined ? { stepIndex: Math.max(1, Math.trunc(stepIndex)) } : {}),
          verdict: raw.verdict as 'PENDING' | 'PASS' | 'WARN' | 'ACTION' | 'N/A',
          ...(comment !== undefined ? { comment } : {}),
          ...(includeInExport !== undefined ? { includeInExport } : {}),
        },
        errors: [],
      }
    }

    case 'review.set_summary': {
      const overallVerdict = typeof raw.overallVerdict === 'string' && VALID_OVERALL_VERDICTS.has(raw.overallVerdict)
        ? (raw.overallVerdict as 'PENDING' | 'PASS' | 'WARN' | 'ACTION')
        : undefined
      const summaryNote = asOptionalString(raw.summaryNote, 3000)
      if (overallVerdict === undefined && summaryNote === undefined) {
        return { ok: false, errors: ['review.set_summary requires overallVerdict or summaryNote.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(overallVerdict ? { overallVerdict } : {}),
          ...(summaryNote !== undefined ? { summaryNote } : {}),
        },
        errors: [],
      }
    }

    case 'ahb.manage': {
      const op = raw.operation
      if (op !== 'auto_detect' && op !== 'add' && op !== 'remove' && op !== 'clear') {
        return { ok: false, errors: ["ahb.manage requires operation: 'auto_detect' | 'add' | 'remove' | 'clear'."] }
      }
      const macros = asStringArray(raw.macros, 200, 240)
      if ((op === 'add' || op === 'remove') && !macros?.length) {
        return { ok: false, errors: [`ahb.manage (${op}) requires non-empty macros.`] }
      }
      return { ok: true, value: { type, operation: op, ...(macros?.length ? { macros } : {}) }, errors: [] }
    }

    case 'datapath.manage': {
      const op = raw.operation
      if (op !== 'add' && op !== 'remove' && op !== 'clear') {
        return { ok: false, errors: ["datapath.manage requires operation: 'add' | 'remove' | 'clear'."] }
      }
      const id = asNonEmptyString(raw.id, 120)
      const label = asNonEmptyString(raw.label, 120)
      const color = asNonEmptyString(raw.color, 32)
      let points: [number, number][] | undefined
      if (Array.isArray(raw.points)) {
        const parsed: [number, number][] = []
        for (const pt of raw.points.slice(0, 64)) {
          if (Array.isArray(pt) && pt.length === 2) {
            const x = asFiniteNumber(pt[0])
            const y = asFiniteNumber(pt[1])
            if (x !== undefined && y !== undefined) parsed.push([x, y])
          }
        }
        if (parsed.length >= 2) points = parsed
      }
      if (op === 'add' && (!label || !points)) {
        return { ok: false, errors: ['datapath.manage (add) requires label and at least 2 [x, y] points.'] }
      }
      if (op === 'remove' && !id && !label) {
        return { ok: false, errors: ['datapath.manage (remove) requires id or label.'] }
      }
      return {
        ok: true,
        value: {
          type,
          operation: op,
          ...(id ? { id } : {}),
          ...(label ? { label } : {}),
          ...(color ? { color } : {}),
          ...(points ? { points } : {}),
        },
        errors: [],
      }
    }

    case 'review.save':
    case 'confluence.open':
      return { ok: true, value: { type }, errors: [] }

    case 'proposal.save': {
      const title = asNonEmptyString(raw.title, 120)
      if (!title) return { ok: false, errors: ['proposal.save requires non-empty title.'] }
      const note = asOptionalString(raw.note, 1000)
      return { ok: true, value: { type, title, ...(note !== undefined ? { note } : {}) }, errors: [] }
    }

    default:
      return { ok: false, errors: [`Unsupported action type: '${type || '(empty)'}'.`] }
  }
}

export function validateQuery(raw: unknown): ValidationOutcome<FloorplanQuery> {
  if (!isRecord(raw)) return { ok: false, errors: ['Query must be an object.'] }
  const type = typeof raw.type === 'string' ? raw.type.trim() : ''
  const pane = asPaneTarget(raw.pane)
  const rawLimit = asFiniteNumber(raw.limit)
  const limit = rawLimit !== undefined ? Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.trunc(rawLimit))) : undefined

  switch (type) {
    case 'query.context':
    case 'query.steps':
    case 'query.sandbox_drc':
      return { ok: true, value: { type }, errors: [] }

    case 'get_cells': {
      const pattern = asNonEmptyString(raw.pattern, 200)
      const VALID_CT = new Set<FloorplanCellQueryType>(['all', 'macro', 'sram', 'ip', 'ff', 'lat', 'seq', 'normal'])
      const cellType = typeof raw.cellType === 'string' && VALID_CT.has(raw.cellType as FloorplanCellQueryType)
        ? (raw.cellType as FloorplanCellQueryType)
        : undefined
      const module = asNonEmptyString(raw.module, 240)
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const near = Array.isArray(raw.near) && raw.near.length === 2
        && asFiniteNumber(raw.near[0]) !== undefined && asFiniteNumber(raw.near[1]) !== undefined
        ? ([Number(raw.near[0]), Number(raw.near[1])] as [number, number])
        : undefined
      const radiusUm = asFiniteNumber(raw.radiusUm)
      const master = asNonEmptyString(raw.master, 200)
      const bistGroup = asNonEmptyString(raw.bistGroup, 200)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(cellType ? { cellType } : {}),
          ...(module ? { module } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(near ? { near } : {}),
          ...(radiusUm !== undefined && radiusUm > 0 ? { radiusUm: Math.max(1, Math.min(5000, radiusUm)) } : {}),
          ...(master ? { master } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'get_nets': {
      const pattern = asNonEmptyString(raw.pattern, 200)
      const VALID_NT = new Set<FloorplanNetQueryType>(['all', 'signal', 'clock', 'bus'])
      const netType = typeof raw.netType === 'string' && VALID_NT.has(raw.netType as FloorplanNetQueryType)
        ? (raw.netType as FloorplanNetQueryType)
        : undefined
      const layer = asNonEmptyString(raw.layer, 48)
      const bbox = asBbox(raw.bbox)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(netType ? { netType } : {}),
          ...(layer ? { layer } : {}),
          ...(bbox ? { bbox } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'get_pins': {
      const pattern = asNonEmptyString(raw.pattern, 200)
      const cell = asNonEmptyString(raw.cell, 240)
      const VALID_PS = new Set<FloorplanPinQueryScope>(['all', 'port', 'macro', 'cell'])
      const pinScope = typeof raw.pinScope === 'string' && VALID_PS.has(raw.pinScope as FloorplanPinQueryScope)
        ? (raw.pinScope as FloorplanPinQueryScope)
        : undefined
      const VALID_DIR = new Set(['INPUT', 'OUTPUT', 'INOUT', 'FEEDTHRU'])
      const direction = typeof raw.direction === 'string' && VALID_DIR.has(raw.direction.toUpperCase())
        ? (raw.direction.toUpperCase() as 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU')
        : undefined
      const VALID_SIDE = new Set(['L', 'R', 'B', 'T'])
      const side = typeof raw.side === 'string' && VALID_SIDE.has(raw.side.toUpperCase())
        ? (raw.side.toUpperCase() as 'L' | 'R' | 'B' | 'T')
        : undefined
      const layer = asNonEmptyString(raw.layer, 48)
      const bbox = asBbox(raw.bbox)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(cell ? { cell } : {}),
          ...(pinScope ? { pinScope } : {}),
          ...(direction ? { direction } : {}),
          ...(side ? { side } : {}),
          ...(layer ? { layer } : {}),
          ...(bbox ? { bbox } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.versions': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      return { ok: true, value: { type, ...(pattern ? { pattern } : {}), ...(limit !== undefined ? { limit } : {}) }, errors: [] }
    }

    case 'query.checklist_views': {
      const itemQuery = asNonEmptyString(raw.itemQuery, 160)
      return { ok: true, value: { type, ...(itemQuery ? { itemQuery } : {}) }, errors: [] }
    }

    case 'query.bounds_oob':
      return { ok: true, value: { type, ...(limit !== undefined ? { limit } : {}) }, errors: [] }

    case 'query.macros': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      const master = asNonEmptyString(raw.master, 160)
      const kind = asNonEmptyString(raw.kind, 48)
      const bistGroup = asNonEmptyString(raw.bistGroup, 120)
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const sortBy = raw.sortBy === 'area' || raw.sortBy === 'name' ? raw.sortBy : undefined
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(master ? { master } : {}),
          ...(kind ? { kind } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.modules': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      const parentPath = asNonEmptyString(raw.parentPath, 240)
      const maxDepth = asFiniteNumber(raw.maxDepth)
      const sortBy = raw.sortBy === 'area' || raw.sortBy === 'cell_count' || raw.sortBy === 'name' ? raw.sortBy : undefined
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(parentPath ? { parentPath } : {}),
          ...(maxDepth !== undefined ? { maxDepth: Math.max(1, Math.min(12, Math.trunc(maxDepth))) } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.cts_clocks': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.cts_sinks': {
      const clock = asNonEmptyString(raw.clock, 160)
      const status = typeof raw.status === 'string' && ['all', 'oob', 'skew_outlier', 'slew_viol', 'macro', 'ff'].includes(raw.status)
        ? (raw.status as 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff')
        : undefined
      const sortBy = typeof raw.sortBy === 'string' && ['arrival', 'skew_abs', 'depth', 'slew'].includes(raw.sortBy)
        ? (raw.sortBy as 'arrival' | 'skew_abs' | 'depth' | 'slew')
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(clock ? { clock } : {}),
          ...(status ? { status } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.hotspots': {
      if (typeof raw.mode !== 'string' || !VALID_HOTSPOT_MODES.has(raw.mode)) {
        return { ok: false, errors: ["query.hotspots requires mode: 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'density_delta'."] }
      }
      const routingLayer = typeof raw.routingLayer === 'number' && Number.isInteger(raw.routingLayer)
        ? raw.routingLayer
        : asNonEmptyString(raw.routingLayer, 48)
      const thresholdPct = asFiniteNumber(raw.thresholdPct)
      const topN = asFiniteNumber(raw.topN)
      return {
        ok: true,
        value: {
          type,
          mode: raw.mode as 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'density_delta',
          ...(routingLayer !== undefined ? { routingLayer } : {}),
          ...(thresholdPct !== undefined ? { thresholdPct: Math.max(0, Math.min(150, thresholdPct)) } : {}),
          ...(topN !== undefined ? { topN: Math.max(1, Math.min(12, Math.trunc(topN))) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.blockages': {
      const includeDeleted = asBoolean(raw.includeDeleted)
      const kind = typeof raw.kind === 'string' && VALID_BLOCKAGE_KINDS.has(raw.kind as BlockageKind)
        ? (raw.kind as BlockageKind)
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(includeDeleted !== undefined ? { includeDeleted } : {}),
          ...(kind ? { kind } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        errors: [],
      }
    }

    case 'query.cts_details': {
      const section = raw.section === 'summary' || raw.section === 'longest_paths' || raw.section === 'bounds' || raw.section === 'skew_groups'
        ? raw.section
        : undefined
      return {
        ok: true,
        value: { type, ...(section ? { section } : {}), ...(limit !== undefined ? { limit } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'query.net_routes_diff': {
      const statusFilter = raw.statusFilter === 'all' || raw.statusFilter === 'added' || raw.statusFilter === 'modified' || raw.statusFilter === 'removed'
        ? raw.statusFilter
        : undefined
      const pattern = asNonEmptyString(raw.pattern, 200)
      return {
        ok: true,
        value: {
          type,
          ...(statusFilter ? { statusFilter } : {}),
          ...(pattern ? { pattern } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.route_matched_pins': {
      const VALID_DIR = new Set(['INPUT', 'OUTPUT', 'INOUT', 'FEEDTHRU'])
      const direction = typeof raw.direction === 'string' && VALID_DIR.has(raw.direction.toUpperCase())
        ? (raw.direction.toUpperCase() as 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU')
        : undefined
      return {
        ok: true,
        value: { type, ...(direction ? { direction } : {}), ...(limit !== undefined ? { limit } : {}), ...(pane !== undefined ? { pane } : {}) },
        errors: [],
      }
    }

    case 'query.pt_paths':
      return { ok: true, value: { type, ...(limit !== undefined ? { limit } : {}), ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'query.review_items': {
      const section = typeof raw.section === 'string' && ['all', 'pins', 'ahb', 'datapaths', 'verdicts', 'blockages'].includes(raw.section)
        ? (raw.section as 'all' | 'pins' | 'ahb' | 'datapaths' | 'verdicts' | 'blockages')
        : undefined
      return { ok: true, value: { type, ...(section ? { section } : {}) }, errors: [] }
    }

    case 'query.workspace_catalog': {
      const section = typeof raw.section === 'string' && ['all', 'projects', 'presets', 'uploads'].includes(raw.section)
        ? (raw.section as 'all' | 'projects' | 'presets' | 'uploads')
        : undefined
      return { ok: true, value: { type, ...(section ? { section } : {}) }, errors: [] }
    }

    case 'query.metrics': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    default:
      return { ok: false, errors: [`Unsupported query type: '${type || '(empty)'}'.`] }
  }
}

const VALID_CLARIFY_REASONS = new Set<FloorplanClarificationReason>(['ambiguous_target', 'missing_parameter', 'confirm_scope'])
const VALID_UNSUPPORTED_REASONS = new Set<FloorplanUnsupportedReasonCode>([
  'capability_not_supported',
  'data_not_loaded',
  'permission_denied',
  'external_tool_required',
  'out_of_scope',
])

function validateClarification(raw: unknown, fallbackReply: string): FloorplanClarification {
  const obj = isRecord(raw) ? raw : {}
  const question = asNonEmptyString(obj.question, 400) || fallbackReply || '세부 대상을 선택해 주세요.'
  const reason: FloorplanClarificationReason =
    typeof obj.reason === 'string' && VALID_CLARIFY_REASONS.has(obj.reason as FloorplanClarificationReason)
      ? (obj.reason as FloorplanClarificationReason)
      : 'ambiguous_target'
  const options: FloorplanClarificationOption[] = []
  if (Array.isArray(obj.options)) {
    for (const item of obj.options.slice(0, 6)) {
      if (!isRecord(item)) continue
      const label = asNonEmptyString(item.label, 120)
      const value = asNonEmptyString(item.value, 400) || label
      if (!label || !value) continue
      let optAction: FloorplanAction | undefined
      if (item.action !== undefined) {
        const validated = validateAction(item.action)
        if (validated.ok && validated.value) optAction = validated.value
      }
      options.push({ label, value, ...(optAction ? { action: optAction } : {}) })
    }
  }
  const allowFreeText = typeof obj.allowFreeText === 'boolean'
    ? obj.allowFreeText
    : typeof obj.allow_free_text === 'boolean'
      ? obj.allow_free_text
      : true
  return { question, reason, options, allowFreeText }
}

function validateUnsupported(raw: unknown, fallbackReply: string): FloorplanUnsupported {
  const obj = isRecord(raw) ? raw : {}
  const rawCode = obj.reasonCode ?? obj.reason_code
  const reasonCode: FloorplanUnsupportedReasonCode =
    typeof rawCode === 'string' && VALID_UNSUPPORTED_REASONS.has(rawCode as FloorplanUnsupportedReasonCode)
      ? (rawCode as FloorplanUnsupportedReasonCode)
      : 'capability_not_supported'
  const missingRequirement =
    asNonEmptyString(obj.missingRequirement ?? obj.missing_requirement, 400)
    || fallbackReply
    || '현재 Floorplan 뷰어에서 수행할 수 없는 작업입니다.'
  const alternatives: FloorplanUnsupportedAlternative[] = []
  if (Array.isArray(obj.alternatives)) {
    for (const item of obj.alternatives.slice(0, 4)) {
      if (!isRecord(item)) continue
      const label = asNonEmptyString(item.label, 120)
      const prompt = asNonEmptyString(item.prompt, 400)
      if (label && prompt) alternatives.push({ label, prompt })
    }
  }
  return { reasonCode, missingRequirement, alternatives }
}

export function validatePlanEnvelope(raw: unknown): ValidationOutcome<FloorplanAiPlanEnvelope> {
  // Accept shorthand array of actions: `[ { type: "camera.fit" }, ... ]`
  if (Array.isArray(raw)) {
    return validatePlanEnvelope({ mode: 'execute', reply: 'JSON 액션 배치를 실행합니다.', actions: raw })
  }
  if (!isRecord(raw)) {
    return { ok: false, errors: ['Plan must be a JSON object or action array.'] }
  }
  const errors: string[] = []
  const actions: FloorplanAction[] = []
  const queries: FloorplanQuery[] = []

  if (Array.isArray(raw.actions)) {
    if (raw.actions.length > MAX_ACTIONS_PER_PLAN) {
      errors.push(`Too many actions (${raw.actions.length} > ${MAX_ACTIONS_PER_PLAN}).`)
    }
    for (let i = 0; i < Math.min(raw.actions.length, MAX_ACTIONS_PER_PLAN); i++) {
      const res = validateAction(raw.actions[i])
      if (res.ok && res.value) actions.push(res.value)
      else errors.push(`actions[${i}]: ${res.errors.join('; ')}`)
    }
  }

  if (Array.isArray(raw.queries)) {
    if (raw.queries.length > MAX_QUERIES_PER_PLAN) {
      errors.push(`Too many queries (${raw.queries.length} > ${MAX_QUERIES_PER_PLAN}).`)
    }
    for (let i = 0; i < Math.min(raw.queries.length, MAX_QUERIES_PER_PLAN); i++) {
      const res = validateQuery(raw.queries[i])
      if (res.ok && res.value) queries.push(res.value)
      else errors.push(`queries[${i}]: ${res.errors.join('; ')}`)
    }
  }

  const inferredMode: FloorplanAiPlanEnvelope['mode'] =
    raw.mode === 'execute' || raw.mode === 'query' || raw.mode === 'clarify' || raw.mode === 'unsupported' || raw.mode === 'reply'
      ? raw.mode
      : actions.length > 0
        ? 'execute'
        : queries.length > 0
          ? 'query'
          : isRecord(raw.clarification)
            ? 'clarify'
            : isRecord(raw.unsupported)
              ? 'unsupported'
              : 'reply'

  const reply = asOptionalString(raw.reply, 2000)?.trim()
    || (actions.length ? `액션 ${actions.length}건을 실행합니다.` : queries.length ? `조회 ${queries.length}건을 실행합니다.` : '')
  const warnings = asStringArray(raw.warnings, 12, 300)

  if (errors.length > 0 && actions.length === 0 && queries.length === 0 && inferredMode !== 'clarify' && inferredMode !== 'unsupported') {
    return { ok: false, errors }
  }

  const clarification = inferredMode === 'clarify' ? validateClarification(raw.clarification, reply) : undefined
  const unsupported = inferredMode === 'unsupported' ? validateUnsupported(raw.unsupported, reply) : undefined

  return {
    ok: errors.length === 0,
    value: {
      mode: inferredMode,
      reply: reply || clarification?.question || unsupported?.missingRequirement || '',
      ...(inferredMode === 'execute' && actions.length ? { actions } : {}),
      ...(inferredMode === 'query' && queries.length ? { queries } : {}),
      ...(clarification ? { clarification } : {}),
      ...(unsupported ? { unsupported } : {}),
      ...(warnings?.length ? { warnings } : {}),
    },
    errors,
  }
}

export function describeActionShort(action: FloorplanAction): string {
  switch (action.type) {
    case 'camera.fit': return '화면 맞춤'
    case 'camera.pan_zoom': return action.zoom ? `줌 ${Math.round(action.zoom * 100)}%` : '카메라 이동'
    case 'camera.focus_point': return `좌표 (${Math.round(action.x)}, ${Math.round(action.y)})`
    case 'camera.focus_bbox': return `영역 확대 [${action.bbox.map(v => Math.round(v)).join(', ')}]`
    case 'camera.focus_cell': return `셀 '${action.name || `${action.x},${action.y}`}'`
    case 'camera.focus_macro': return `매크로 '${action.query}'`
    case 'camera.focus_module': return `모듈 '${action.query}'`
    case 'viewport.set_fullscreen': return action.enabled ? '전체화면 켜기' : '전체화면 끄기'
    case 'view.set_layers': return `레이어 (${Object.entries(action.layers).map(([k, v]) => `${k}:${v ? 'ON' : 'OFF'}`).join(', ')})`
    case 'view.set_color_by': return action.colorBy === 'bist' ? `BIST 모드${action.bistGroup ? ` (${action.bistGroup})` : ''}` : '매크로 종류 모드'
    case 'view.set_cell_style': return '셀 라벨 모드 변경'
    case 'view.set_ahb_highlight': return action.enabled ? 'AHB SRAM 강조' : 'AHB 강조 해제'
    case 'heatmap.set': {
      if (action.mode === 'off') return '히트맵 끄기'
      if (action.mode === 'vt_ratio') return `Vth 히트맵${action.vtMinLvtPct ? ` (LVT≥${action.vtMinLvtPct}%)` : ''}`
      if (action.mode === 'drive_strength') return `Drive 히트맵${action.driveFocusBucket && action.driveFocusBucket !== 'all' ? ` (${action.driveFocusBucket})` : ''}`
      if (action.mode === 'routing_density') return `Routing${action.routingLayer ? ` ${action.routingLayer}` : ''}${action.routingMinPct ? ` ≥${action.routingMinPct}%` : ''}`
      return 'Cell Density'
    }
    case 'heatmap.set_delta': return action.enabled ? `밀도 Δ 비교${action.compareStep ? ` (${action.compareStep})` : ''}` : '밀도 Δ 끄기'
    case 'heatmap.save_target_lvt': return `목표 LVT ${action.targetLvtPct}% DB 저장 (확인 필요)`
    case 'pins.set_state': return action.enabled === false ? '물리 핀 끄기' : `물리 핀${action.colorMode ? ` (${action.colorMode})` : ''}`
    case 'routes.set_state': return action.enabled === false ? 'Data Routes 끄기' : `Data Routes${action.mode ? ` (${action.mode})` : ''}`
    case 'routes.search': return `넷 배선 검색 '${action.query}'`
    case 'routes.focus_pin': return `매칭 핀 포커스${action.pinName ? ` '${action.pinName}'` : ''}`
    case 'cells.set_filter': return `셀 종류 필터 (${action.kind})`
    case 'cells.select': return action.mode === 'clear' ? '셀 선택 해제' : `셀 다중 선택${action.pattern ? ` '${action.pattern}'` : ''}`
    case 'cells.paint': return `셀 색칠 (${action.action})`
    case 'cells.clear_highlight': return '셀 하이라이트 해제'
    case 'macros.highlight': {
      const desc = action.groupName
        || [action.side, action.kind && action.kind !== 'all' ? action.kind.toUpperCase() : '매크로', action.patterns?.slice(0, 2).join(', ')].filter(Boolean).join(' · ')
      return `매크로 색칠 (${desc || '전체'})`
    }
    case 'modules.highlight': {
      const pats = action.patterns || []
      const label = pats.length
        ? `${pats.slice(0, 2).join(', ')}${pats.length > 2 ? '…' : ''}`
        : [action.side, action.kind, action.master].filter(Boolean).join(' · ') || '필터'
      return `모듈 색칠 (${label})`
    }
    case 'modules.color_all': return action.enabled === false ? '모듈 색칠 해제' : '모듈 전체 색칠'
    case 'modules.clear': return '모듈 색칠 초기화'
    case 'modules.create_group': return `그룹 '${action.groupName}' 생성`
    case 'modules.manage': return `모듈 레이어 관리 (${action.operation})`
    case 'cts.set_state': return action.enabled === false ? 'CTS 끄기' : `CTS${action.colorBy ? ` (${action.colorBy})` : ''}${action.clock ? ` · ${action.clock}` : ''}`
    case 'cts.focus_sink': return `CTS Sink (${action.mode})`
    case 'cts.open_tab': return `CTS ${action.tab} 탭`
    case 'cts.open_tree_split': return 'CTS Tree 분할 창 열기'
    case 'tabs.create': return `새 탭${action.title ? ` '${action.title}'` : ''}`
    case 'tabs.select': return `탭 전환`
    case 'tabs.rename': return `탭 이름 '${action.title}'`
    case 'tabs.close': return '탭 닫기'
    case 'tabs.reorder': return `탭 순서 이동 (#${action.toIndex + 1})`
    case 'split.split': return action.axis === 'row' ? '좌우 분할' : '상하 분할'
    case 'split.compare': {
      const labels = action.panes.map(p => (p.step || p.version || p.block || '현재').toUpperCase())
      return `${action.panes.length}분할 DB 비교 (${labels.join(' vs ')})`
    }
    case 'split.focus': return `창 ${action.pane} 포커스`
    case 'split.close': return '분할 창 닫기'
    case 'split.unsplit_all': return '분할 해제'
    case 'split.swap': return '창 위치 바꾸기'
    case 'split.set_camera_sync': return action.enabled ? '카메라 동기화 ON' : '카메라 동기화 OFF'
    case 'split.set_pane_view': return action.viewMode === 'cts_tree' ? '창 CTS Tree 전환' : '창 도면 보기 전환'
    case 'split.set_ratio': return `분할 비율 ${Math.round(action.ratio * 100)}%`
    case 'scope.switch_step': return `Step ${(action.step || action.fpId || '').toUpperCase()}`
    case 'scope.set_compare': return action.step || action.fpId ? `비교 대상 ${(action.step || action.fpId || '').toUpperCase()}` : '비교 해제'
    case 'scope.select_workspace': return `워크스페이스 전환 (${[action.project, action.block, action.version].filter(Boolean).join(' / ')})`
    case 'ui.set_inspector_tab': return `패널 '${action.tab}'`
    case 'ui.set_floating_panel': return `${action.panel} 패널 ${action.open ? '열기' : '접기'}`
    case 'ui.set_layout': return '화면 레이아웃/모드 변경'
    case 'preset.apply': return `프리셋 '${action.name}'`
    case 'preset.save': return `프리셋 '${action.name}' 저장 (확인 필요)`
    case 'preset.delete': return `프리셋 '${action.target}' 삭제 (확인 필요)`
    case 'ruler.measure': return '거리 측정 룰러'
    case 'ruler.clear': return '룰러 초기화'
    case 'ruler.set_options': return '룰러 옵션 변경'
    case 'pt.control': return `PT 타이밍 (${action.action})`
    case 'tool.set': return `도구 '${action.tool}'`
    case 'capture.snapshot': return '화면 스냅샷 캡처'
    case 'bound.add_from_tcl': return 'CMU Bound Tcl 추가'
    case 'bound.add_box': return `CMU Bound '${action.name || 'BOX'}'`
    case 'bound.update': return `CMU Bound '${action.nameOrId}' 수정`
    case 'bound.set_options': return 'CMU Bound 옵션 변경'
    case 'bound.focus': return `Bound '${action.nameOrId}' 확대`
    case 'bound.toggle_violations': return action.enabled ? 'Bound 이탈 강조 ON' : 'Bound 이탈 강조 OFF'
    case 'bound.highlight_targets': return `Bound '${action.nameOrId}' 대상 색칠`
    case 'bound.remove': return `Bound '${action.nameOrId}' 삭제`
    case 'blockage.add': return `Blockage '${action.name || action.kind || 'soft'}' 추가`
    case 'blockage.update': return `Blockage '${action.target}' 수정`
    case 'blockage.remove': {
      const isAll = /^(all|\*|전체|모두|전부)$/i.test(action.target.trim())
      const kindPrefix = action.kind === 'soft_blockage'
        ? 'Soft '
        : action.kind === 'partial_blockage'
          ? 'Partial '
          : action.kind === 'blockage'
            ? 'Hard '
            : ''
      return isAll ? `${kindPrefix}Blockage 전체 삭제` : `Blockage '${action.target}' 삭제`
    }
    case 'blockage.restore': {
      const isAll = /^(all|\*|전체|모두|전부)$/i.test(action.target.trim())
      const kindPrefix = action.kind === 'soft_blockage'
        ? 'Soft '
        : action.kind === 'partial_blockage'
          ? 'Partial '
          : action.kind === 'blockage'
            ? 'Hard '
            : ''
      return isAll ? `삭제된 ${kindPrefix}DEF Blockage 전체 복원` : `DEF Blockage '${action.target}' 복원`
    }
    case 'blockage.focus': return `Blockage '${action.target}' 확대`
    case 'blockage.set_draw_mode': return action.kind ? `Blockage 그리기 (${action.kind})` : 'Blockage 그리기 종료'
    case 'sandbox.select_macros': return `매크로 선택 (${action.filter || action.patterns?.join(', ') || action.bistGroup || action.master || ''})`
    case 'sandbox.move': return '매크로 이동'
    case 'sandbox.align': return `매크로 정렬 (${action.edge})`
    case 'sandbox.stack': return `매크로 배치 (${action.axis.toUpperCase()}${action.gapUm !== undefined ? `, ${action.gapUm}µm` : ''})`
    case 'sandbox.pack_grid': {
      const tLabel = action.tiers ? `${action.tiers}${action.maxTiers && action.maxTiers > action.tiers ? `~${action.maxTiers}` : ''}단` : '다단'
      const gLabel = action.gapUm !== undefined ? ` ${action.gapUm}µm` : ''
      return `매크로 구석 적재 (${tLabel}${gLabel})`
    }
    case 'sandbox.orient': return `매크로 방향 (${action.op})`
    case 'sandbox.toggle_lock': return action.locked === false ? '매크로 잠금 해제' : '매크로 잠금'
    case 'sandbox.set_halo': return action.reset ? '매크로 Halo 원복' : '매크로 Halo 설정'
    case 'sandbox.set_snap': return 'Sandbox 스냅/그리드 설정'
    case 'sandbox.history': return action.direction === 'undo' ? 'Sandbox 실행 취소' : 'Sandbox 다시 실행'
    case 'sandbox.export_tcl': return `배치 ${action.format.toUpperCase()} 내보내기`
    case 'sandbox.reset': return 'Sandbox 배치 초기화'
    case 'review.select_step': return action.summary ? '체크리스트 요약' : `체크리스트 이동`
    case 'checklist.open_view': return `체크리스트 뷰 열기`
    case 'checklist.add_view': return `체크리스트 뷰 추가${action.caption ? ` '${action.caption}'` : ''}`
    case 'checklist.rename_view': return `체크리스트 뷰 이름 '${action.caption}'`
    case 'checklist.remove_view': return '체크리스트 뷰 삭제'
    case 'checklist.reset_view': return '체크리스트 뷰 기본값 초기화'
    case 'checklist.add_custom_view': return `요약 추가 뷰 등록${action.caption ? ` '${action.caption}'` : ''}`
    case 'checklist.open_custom_view': return '요약 추가 뷰 열기'
    case 'checklist.rename_custom_view': return `요약 추가 뷰 이름 '${action.caption}'`
    case 'checklist.remove_custom_view': return '요약 추가 뷰 삭제'
    case 'checklist.save_template': return `체크리스트 템플릿 저장 (${action.operation}, 확인 필요)`
    case 'review.add_pin': return `리뷰 핀 '${action.title}'`
    case 'review.manage_pin': return `리뷰 핀 ${action.operation}`
    case 'review.set_verdict': return `체크리스트 판정 ${action.verdict}`
    case 'review.set_summary': return '리뷰 종합 의견 수정'
    case 'ahb.manage': return `AHB SRAM 목록 (${action.operation})`
    case 'datapath.manage': return `Datapath (${action.operation})`
    case 'review.save': return '리뷰 DB 저장 (확인 필요)'
    case 'proposal.save': return `배치 제안 '${action.title}' 저장 (확인 필요)`
    case 'confluence.open': return 'Confluence 내보내기 열기'
  }
}
