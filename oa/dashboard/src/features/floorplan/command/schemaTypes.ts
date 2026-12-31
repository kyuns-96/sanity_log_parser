/** Floorplan AI Command DSL types & union definitions. */
import aiCommandCatalog from './aiCommandCatalog.json'
import type { CanvasLayerKey, CanvasTool } from '../FloorplanCanvas'
import type { PtTimingControlCommand } from '../canvas/types'
import type { BlockageKind, ColorBy, Orient } from '../floorplanApi'
import type { DensityMapMode, DriveFocusBucket, HeatmapCellScope, VtFilterMode, VtFocusClass } from '../densityMap'
import type { CtsColorMode, CtsRouteColorMode } from '../ctsPack'
import type { CellKindFilter } from '../cellNamePack'
import type { PmkKind } from '../pmkPack'
import type { InspectorTab } from '../FloorplanInspector'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import type { ScanElementKindFilter, ScanPanelTab } from '../scanPack'
import type { BoundSourceTool, UserBoundType } from '../boundCommands'
import type { InstanceTerritoryMode } from '../stdUtilization'
import type { SplitAxis } from '../splitLayout'
import type { ViewerPresetApplyMode } from '../viewerPresets'
import type { FlowStepMode, FlowStepUnit, FlowView } from '../mermaidDataPath'

export const FLOORPLAN_COMMAND_SCHEMA_VERSION = aiCommandCatalog.schemaVersions.review as 'design_atlas.fp_ai_command.v1'

export type ActionRiskTier = 0 | 1 | 2

/** Optional pane selector: `'focused'` (default), `'primary'`, `'all'`, pane ID `'pane-2'`, or 1-based pane number `2`. */
export type PaneTarget = 'focused' | 'primary' | 'all' | string | number

export type SandboxAlignEdge = 'left' | 'right' | 'hcenter' | 'top' | 'bottom' | 'vcenter'
export type SandboxMacroFilter = 'all' | 'sram' | 'non_sram' | 'bist' | 'master'
export type SandboxPackCorner = 'bottom_left' | 'top_left' | 'bottom_right' | 'top_right' | 'left' | 'right' | 'top' | 'bottom'
export type SandboxPackFlow = 'column_first' | 'row_first'
export type SandboxUnplaceSide = 'bottom' | 'right' | 'top' | 'left'
export type SandboxAutoPlaceEdge = 'left' | 'right' | 'top' | 'bottom'
export type SandboxAutoPlaceStrategy = 'perimeter' | 'affinity' | 'bist_grouped' | 'corners'
export type SandboxAutoPlaceScope = 'auto' | 'unplaced' | 'all' | 'selected'
/** Place by real netlist connectivity (`DAFPNETL`). */
export interface SandboxAutoPlaceFlyline {
  direction: 'fanin' | 'fanout' | 'both'
  /**
   * `netlist` (default): group macros into grids and place them by macro/port dataflow, ignoring all cell locations.
   * `diagram`: same, with the groups and links of the Mermaid Data-path on screen.
   * `placed`: fine-tune single macros by distance to the flops where they are placed now.
   */
  basis?: 'netlist' | 'diagram' | 'placed'
  pins?: 'data' | 'all'
  dataPins?: string[]
}
export type SandboxAutoPlaceOptimizeFor = 'balanced' | 'core_area' | 'wirelength' | 'pin_facing' | 'bist_compact'
export interface SandboxZonePlanEntry {
  target: string
  edge: SandboxAutoPlaceEdge
  priority?: number
}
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
      cellScope?: HeatmapCellScope
      vtMinLvtPct?: number
      vtSplitLlp?: boolean
      vtFocusClass?: VtFocusClass
      vtFilterMode?: VtFilterMode
      vtTargetPct?: number
      driveFocusBucket?: DriveFocusBucket
      driveMinPct?: number
      driveRelativeScale?: boolean
      driveExcludeClock?: boolean
      driveShowHotspots?: boolean
      routingLayer?: string | number
      routingMinPct?: number
      pane?: PaneTarget
    }
  | { type: 'heatmap.set_delta'; enabled: boolean; compareStep?: string; compareFpId?: string }
  | { type: 'heatmap.save_target_lvt'; targetLvtPct: number }
  | { type: 'pins.set_state'; enabled?: boolean; colorMode?: 'layer' | 'direction'; pane?: PaneTarget }
  | { type: 'pmk.set_state'; enabled?: boolean; types?: PmkKind[] | 'all'; opacity?: number; pane?: PaneTarget }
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
  | {
      type: 'flyline.set_state'
      enabled?: boolean
      mode?: 'through_combi' | 'direct_1hop' | 'multi_hop'
      direction?: 'both' | 'fanin' | 'fanout'
      maxFanout?: number
      maxDepth?: number
      bundleByModule?: boolean
      minDistanceUm?: number
      targets?: string[] | null
      clear?: boolean
      pane?: PaneTarget
    }
  | {
      type: 'schematic.open_split'
      target?: string
      direction?: 'both' | 'fanin' | 'fanout'
      depth?: number
      axis?: SplitAxis
      pane?: PaneTarget
    }
  | {
      type: 'schematic.trace'
      target?: string
      direction?: 'both' | 'fanin' | 'fanout'
      depth?: number
      expandNodeId?: string
      expandDirection?: 'both' | 'fanin' | 'fanout'
      pinFilter?: string
      collapseBuffers?: boolean
      foldModules?: boolean
      stopAtSeq?: boolean
      followSelection?: boolean
      autoZoom?: boolean
      autoLoadRoutes?: boolean
      showPhysicalOverlay?: boolean
      selectNode?: string
      selectNet?: string
      clear?: boolean
      pane?: PaneTarget
    }
  | { type: 'cells.set_filter'; kind: CellKindFilter; pane?: PaneTarget }
  | {
      type: 'cells.select'
      scope?: 'cell' | 'module'
      mode?: 'replace' | 'add' | 'clear'
      names?: string[]
      modules?: string[]
      allTopModules?: boolean
      pattern?: string
      cellType?: 'all' | 'ff' | 'lat' | 'seq' | 'normal'
      bbox?: [number, number, number, number]
      limit?: number
      focus?: boolean
      selectMode?: boolean
      pane?: PaneTarget
    }
  | { type: 'cells.clear_highlight'; pane?: PaneTarget }

  // ── A3. Unified Coloring & Group Management (Tier 0) ──
  | {
      type: 'color.apply'
      target?: ColorTargetKind
      patterns?: string[]
      side?: SpatialSide
      bbox?: [number, number, number, number]
      master?: string
      bistGroup?: string
      module?: string
      color?: string
      fillStyle?: ColorFillStyle
      groupName?: string
      distinctColors?: boolean
      clearPrevious?: boolean
      focusFirst?: boolean
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'color.clear'
      scope?: ColorClearScope
      color?: string
      pane?: PaneTarget
    }
  | {
      type: 'color.manage'
      operation: ColorManageOperation
      target?: string
      newName?: string
      color?: string
      fillStyle?: ColorFillStyle
      focus?: boolean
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
      showLongestPathSinks?: boolean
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
      mode: 'worst_latency' | 'worst_skew' | 'oob' | 'index' | 'name'
      sinkIdx?: number
      pattern?: string
      clock?: string
      minZoom?: number
      pane?: PaneTarget
    }
  | { type: 'cts.open_tab'; tab: CtsPanelTab; pane?: PaneTarget }
  | { type: 'cts.open_tree_split'; axis?: SplitAxis; graphMode?: 'hierarchy' | 'latency' | 'levels' | 'hist'; pane?: PaneTarget }

  // ── A4b. Scan / DFT Review (Tier 0) ──
  | {
      type: 'scan.set_state'
      enabled?: boolean
      showOcc?: boolean
      showOccClusters?: boolean
      showOccCtsLinks?: boolean
      showChains?: boolean
      showLongHops?: boolean
      showCrossMacroOnly?: boolean
      showDftElements?: boolean
      elementKind?: ScanElementKindFilter
      partition?: string | null
      selectedChainIds?: number[] | null
      occClusterThresholdUm?: number
      tab?: ScanPanelTab
      pane?: PaneTarget
    }
  | {
      type: 'scan.focus_occ_cluster'
      clusterId?: number
      occName?: string
      thresholdUm?: number
      minZoom?: number
      pane?: PaneTarget
    }
  | {
      type: 'scan.focus_chain'
      chainId?: number
      chainName?: string
      hopIndex?: number
      mode?: 'chain' | 'worst_hop' | 'worst_cross_macro' | 'worst_detour'
      minZoom?: number
      pane?: PaneTarget
    }
  | { type: 'scan.open_tab'; tab: ScanPanelTab; pane?: PaneTarget }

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
  | { type: 'split.set_pane_view'; viewMode: 'layout' | 'cts_tree' | 'schematic' | 'top_bus'; pane?: PaneTarget }
  | { type: 'split.set_ratio'; branchId?: string; ratio: number }
  | { type: 'scope.switch_step'; step?: string; fpId?: string; pane?: PaneTarget }
  | { type: 'scope.set_compare'; step?: string | null; fpId?: string | null }
  | { type: 'scope.select_workspace'; project?: string; block?: string; version?: string }
  | { type: 'scope.open_home' }
  | { type: 'scope.set_top_block'; block?: string | null; clear?: boolean }
  | { type: 'scope.set_favorite'; target: 'project' | 'block'; favorite: boolean; project?: string; block?: string }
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
      type: 'util.probe_region'
      bbox?: [number, number, number, number]
      points?: [number, number][]
      label?: string
      focus?: boolean
      clearPrevious?: boolean
    }
  | {
      type: 'util.edit_probe'
      probeId?: string
      index?: number
      op: 'insert_vertex' | 'remove_vertex' | 'carve_corner' | 'reset_rect' | 'move_edge' | 'move_vertex'
      edgeIndex?: number
      vertexIndex?: number
      x?: number
      y?: number
      coord?: number
      corner?: 'nw' | 'ne' | 'se' | 'sw'
      fraction?: number
    }
  | {
      type: 'util.clear_probes'
      probeId?: string
      index?: number
    }
  | {
      type: 'util.inspect_instance'
      path?: string
      enabled?: boolean
      territoryMode?: InstanceTerritoryMode
      mergeRadiusUm?: number
      outlierMaxSharePct?: number
      outlierMaxCells?: number
      includeOutliers?: boolean
      showTerritory?: boolean
      showOutliers?: boolean
      focusCluster?: number
    }
  | ({ type: 'pt.control'; pane?: PaneTarget } & PtTimingControlCommand)
  | {
      type: 'ppa.highlight_findings'
      verdicts?: ('unexpected' | 'needs_review' | 'expected' | 'minor')[]
    }
  | {
      type: 'ppa.open_compare_split'
    }
  | { type: 'tool.set'; tool: CanvasTool }
  | {
      type: 'capture.snapshot'
      caption?: string
      bbox?: [number, number, number, number]
      copyToClipboard?: boolean
      includeLegend?: boolean
      pane?: PaneTarget
    }
  | {
      type: 'view.copy_share_link'
      title?: string
    }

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
  | {
      type: 'sandbox.swap'
      targetsA?: string[]
      targetsB?: string[]
      sideA?: SpatialSide
      sideB?: SpatialSide
      kind?: MacroHighlightKind
      mirror?: boolean
    }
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
      respectBlockages?: boolean
    }
  | {
      type: 'sandbox.unplace'
      targets?: string[]
      kind?: 'all' | 'sram' | 'non_sram' | 'macro'
      side?: SandboxUnplaceSide
      gapUm?: number
      includeLocked?: boolean
    }
  | {
      type: 'sandbox.auto_place'
      targets?: string[]
      scope?: SandboxAutoPlaceScope
      kind?: 'all' | 'sram' | 'non_sram' | 'macro'
      strategy?: SandboxAutoPlaceStrategy
      edges?: SandboxAutoPlaceEdge[]
      zonePlan?: SandboxZonePlanEntry[]
      channelGapUm?: number
      pinChannelUm?: number
      pairGapUm?: number
      edgeMarginUm?: number
      respectHalo?: boolean
      respectBlockages?: boolean
      avoidCongestion?: boolean
      optimizeFor?: SandboxAutoPlaceOptimizeFor
      flyline?: SandboxAutoPlaceFlyline
      /** Most macros between the die wall and the core (netlist/diagram basis). */
      maxStack?: number
      candidates?: number
    }
  | { type: 'sandbox.orient'; op: 'flip_x' | 'flip_y' | 'rotate_90' | 'rotate_cw' | 'rotate_180' | 'set'; orient?: Orient; targets?: string[] }
  | { type: 'sandbox.toggle_lock'; locked?: boolean; targets?: string[] }
  | { type: 'sandbox.set_halo'; targets?: string[]; haloUm?: number | [number, number, number, number]; reset?: boolean }
  | { type: 'sandbox.set_snap'; enabled?: boolean; gridUm?: 0 | 1 | 5 | 10; onlyChangedTcl?: boolean }
  | { type: 'sandbox.history'; direction: 'undo' | 'redo' }
  | { type: 'sandbox.export_tcl'; format: 'innovus' | 'icc2' | 'csv'; onlyChanged?: boolean; cleanSlate?: boolean }
  | { type: 'sandbox.reset'; targets?: string[] }
  | {
      type: 'auto_place.run'
      mode?: 'top_partition' | 'macro_place' | 'clean_slate_re_floorplan'
      ignoreExistingCells?: boolean
      targetUtil?: number
      haloUm?: number
      channelUm?: number
      pdnSnap?: boolean
      respectBlockages?: boolean
      enableGwtw?: boolean
      applyBest?: boolean
      vlmConnectionId?: string
      vlmModelId?: string
      imagePackingMode?: 'auto' | 'multi' | 'composite'
      llmRounds?: number
      forbidSramRot90?: boolean
      forbidAnalogOrientChange?: boolean
      useGoldenPool?: boolean
      goldenProjectFilter?: string
    }
  | { type: 'auto_place.select_candidate'; candidateId?: string; index?: number; apply?: boolean }
  | { type: 'auto_place.toggle_drc_overlay'; enabled?: boolean; openDock?: boolean }
  | {
      type: 'auto_place.save_decision'
      title: string
      approvalReason?: string
      applicabilityConditions?: string
      isCorpusEnabled?: boolean
    }
  | {
      type: 'auto_place.register_golden'
      registered?: boolean
      note?: string
    }
  | {
      type: 'auto_place.build_playbook_loo'
      projectFilter?: string
      vlmConnectionId?: string
      vlmModelId?: string
      imagePackingMode?: 'auto' | 'multi' | 'composite'
      llmRounds?: number
      forbidSramRot90?: boolean
    }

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
      operation: 'add_item' | 'toggle_item' | 'reset_defaults'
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
  | {
      type: 'datapath.import_mermaid'
      /** `set_view` picks the arrows to draw. `set_step` steps through pipeline stages/edges or changes step display mode. `confirm_guess` accepts the guessed block of `nodeId`, or of every guessed node without it. */
      operation?: 'apply' | 'clear' | 'remap_node' | 'confirm_guess' | 'set_view' | 'set_step' | 'extract' | 'set_link'
      mermaid?: string
      clearPrevious?: boolean
      nodeId?: string
      pattern?: string
      /** `set_link`: node id or label at each end, and the link strength in bits (0 removes the link). */
      fromNode?: string
      toNode?: string
      bits?: number
      flowView?: FlowView
      flowStepMode?: FlowStepMode
      flowStepUnit?: FlowStepUnit
      flowStep?: number | 'next' | 'prev' | 'first' | 'last'
    }
  | { type: 'review.save' }
  | { type: 'proposal.save'; title: string; note?: string }
  | { type: 'confluence.open' }

/* -------------------------------------------------------------------------- */
/* Canonical Local Read-Only Query Union                                      */
/* -------------------------------------------------------------------------- */

export type SpatialSide = 'left' | 'right' | 'top' | 'bottom' | 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right'
export type MacroHighlightKind = 'all' | 'sram' | 'macro' | 'non_sram'
export type ColorFillStyle = 'outline' | 'fill'
export type ColorTargetKind =
  | 'auto'
  | 'all'
  | 'macro'
  | 'sram'
  | 'non_sram'
  | 'module'
  | 'all_modules'
  | 'cell'
  | 'ff'
  | 'lat'
  | 'seq'
  | 'std'
  | 'selected'
export type ColorClearScope = 'all' | 'modules' | 'cells' | 'selected' | 'color'
export type ColorManageOperation =
  | 'rename'
  | 'recolor'
  | 'set_style'
  | 'remove'
  | 'ungroup'
  | 'reset_offsets'
  | 'select_color'
  | 'focus_selected'
export type FloorplanCellQueryType = 'all' | 'macro' | 'sram' | 'ff' | 'lat' | 'seq' | 'normal'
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
      type: 'query.pmk'
      types?: PmkKind[]
      pattern?: string
      bbox?: [number, number, number, number]
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'query.cts_sinks'
      clock?: string
      pattern?: string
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
      sortBy?: 'impact' | 'power' | 'ratio'
      pane?: PaneTarget
    }
  | { type: 'query.bounds_oob'; limit?: number }
  | {
      type: 'query.region_utilization'
      bbox?: [number, number, number, number]
      points?: [number, number][]
      probeId?: string
      boundName?: string
      topN?: number
    }
  | {
      type: 'query.instance_utilization'
      path?: string
      pattern?: string
      territoryMode?: InstanceTerritoryMode
      mergeRadiusUm?: number
      outlierMaxSharePct?: number
      outlierMaxCells?: number
      includeOutliers?: boolean
      limit?: number
    }
  | { type: 'query.blockages'; includeDeleted?: boolean; kind?: BlockageKind; limit?: number }
  | { type: 'query.cts_details'; section?: 'summary' | 'longest_paths' | 'bounds' | 'skew_groups'; limit?: number; pane?: PaneTarget }
  | { type: 'query.scan_summary'; pane?: PaneTarget }
  | { type: 'query.scan_occ_clusters'; thresholdUm?: number; onlyClustered?: boolean; limit?: number; pane?: PaneTarget }
  | {
      type: 'query.scan_chains'
      partition?: string
      pattern?: string
      sortBy?: 'wl_desc' | 'detour_desc' | 'cross_macro_desc' | 'long_hops_desc' | 'bits_desc' | 'bits_asc'
      crossMacroOnly?: boolean
      minDetour?: number
      includeLongHops?: boolean
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'query.scan_elements'
      kind?: ScanElementKindFilter
      pattern?: string
      sortBy?: 'pin_dist_desc' | 'cts_dist_desc' | 'intra_span_desc' | 'nnd_asc' | 'name'
      inMacroChannelOnly?: boolean
      limit?: number
      pane?: PaneTarget
    }
  | { type: 'query.net_routes_diff'; statusFilter?: 'all' | 'added' | 'modified' | 'removed'; pattern?: string; limit?: number; pane?: PaneTarget }
  | { type: 'query.net_route_info'; netName?: string; xUm?: number; yUm?: number; radiusUm?: number; layers?: string[]; pane?: PaneTarget }
  | {
      type: 'query.flylines'
      targets?: string[]
      mode?: 'through_combi' | 'direct_1hop' | 'multi_hop'
      direction?: 'both' | 'fanin' | 'fanout'
      maxFanout?: number
      maxDepth?: number
      bundleByModule?: boolean
      minDistanceUm?: number
      limit?: number
      pane?: PaneTarget
    }
  | {
      type: 'query.schematic_cone'
      target?: string
      direction?: 'both' | 'fanin' | 'fanout'
      depth?: number
      collapseBuffers?: boolean
      stopAtSeq?: boolean
      limit?: number
      pane?: PaneTarget
    }
  | { type: 'query.route_matched_pins'; direction?: 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU'; limit?: number; pane?: PaneTarget }
  | { type: 'query.pt_paths'; limit?: number; pane?: PaneTarget }
  | { type: 'query.review_items'; section?: 'all' | 'pins' | 'ahb' | 'datapaths' | 'verdicts' | 'blockages' }
  | { type: 'query.datapath_flow'; includeEdges?: boolean; onlyDetours?: boolean; limit?: number }
  | { type: 'query.workspace_catalog'; section?: 'all' | 'projects' | 'presets' | 'uploads' }
  | { type: 'query.metrics'; pattern?: string; limit?: number; pane?: PaneTarget }
  | {
      type: 'query.cell_composition'
      pattern?: string
      sortBy?: 'ff_area' | 'ff_area_pct' | 'comb_area' | 'total_area' | 'ff_count'
      maxDepth?: number
      limit?: number
      pane?: PaneTarget
    }
  | { type: 'query.ppa_deltas'; pattern?: string; metric?: 'power' | 'area'; limit?: number }
  | { type: 'query.ppa_triage'; verdict?: 'all' | 'unexpected' | 'needs_review' | 'expected' | 'minor'; limit?: number }
  | { type: 'query.ppa_tracking' }
  | { type: 'query.steps' }
  | { type: 'query.versions'; pattern?: string; limit?: number }
  | { type: 'query.checklist_views'; itemQuery?: string }
  | { type: 'query.sandbox_drc' }
  | { type: 'query.placement_brief' }
  | { type: 'query.auto_place_status' }
  | { type: 'query.auto_place_golden_pool'; projectFilter?: string }
  | { type: 'query.mini_drc_report' }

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

export interface ValidationOutcome<T> {
  ok: boolean
  value?: T
  errors: string[]
}
