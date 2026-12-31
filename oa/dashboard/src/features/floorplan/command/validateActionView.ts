/** Validator for Category A Floorplan Review actions (Camera, View, Heatmap, Pins, Routes, Cells, Modules, CTS, Tabs, Split, Scope, UI, Ruler, PT, Tool, Capture). */
import type { CanvasLayerKey, CanvasTool } from '../FloorplanCanvas'
import type { ColorBy } from '../floorplanApi'
import type { DensityMapMode, DriveFocusBucket, HeatmapCellScope, VtFilterMode, VtFocusClass } from '../densityMap'
import type { CtsColorMode, CtsRouteColorMode } from '../ctsPack'
import type { CellKindFilter } from '../cellNamePack'
import type { InspectorTab } from '../FloorplanInspector'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import type { ScanElementKindFilter, ScanPanelTab } from '../scanPack'
import type { SplitAxis } from '../splitLayout'
import type { ViewerPresetApplyMode } from '../viewerPresets'
import type {
  ColorClearScope,
  ColorFillStyle,
  ColorManageOperation,
  ColorTargetKind,
  CompareLayoutMode,
  ComparePaneSpec,
  FloorplanAction,
  PaneTarget,
  SpatialSide,
  ValidationOutcome,
} from './schemaTypes'
import {
  MAX_PATTERNS_PER_HIGHLIGHT,
  VALID_CELL_KIND_FILTERS,
  VALID_PMK_KINDS,
  VALID_COLOR_BY,
  VALID_COLOR_CLEAR_SCOPES,
  VALID_COLOR_FILL_STYLES,
  VALID_COLOR_MANAGE_OPS,
  VALID_COLOR_TARGETS,
  VALID_COMPARE_LAYOUTS,
  VALID_CTS_COLOR_MODES,
  VALID_CTS_GRAPH_MODES,
  VALID_CTS_PANEL_TABS,
  VALID_CTS_ROUTE_MODES,
  VALID_DENSITY_MODES,
  VALID_DRIVE_BUCKETS,
  VALID_FLOATING_PANELS,
  VALID_HEATMAP_CELL_SCOPES,
  VALID_INSPECTOR_TABS,
  VALID_LABEL_MODES,
  VALID_LAYERS,
  VALID_PRESET_MODES,
  VALID_PT_ACTIONS,
  VALID_STA_CAUSES,
  VALID_STA_CHECK_FILTERS,
  VALID_STA_HEATMAP_METRICS,
  VALID_SCAN_ELEMENT_KINDS,
  VALID_SCAN_PANEL_TABS,
  VALID_SPATIAL_SIDES,
  VALID_TOOLS,
  VALID_VT_FILTER_MODES,
  VALID_VT_FOCUS_CLASSES,
  asBbox,
  asBoolean,
  asFiniteNumber,
  asNonEmptyString,
  asOptionalString,
  asPaneTarget,
  asRangePair,
  asRulerEndpoint,
  asStringArray,
  isRecord,
} from './schemaConstants'

export function validateViewCategoryAction(
  type: string,
  raw: Record<string, unknown>,
  pane: PaneTarget | undefined,
): ValidationOutcome<FloorplanAction> | null {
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
        return { ok: false, errors: ["heatmap.set requires mode: 'off' | 'cell_fc' | 'cell_kind_ratio' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'power_density' | 'ppa_area_delta' | 'ppa_power_delta'."] }
      }
      const rawScope = raw.cellScope ?? raw.cell_scope
      const cellScope = typeof rawScope === 'string' && VALID_HEATMAP_CELL_SCOPES.has(rawScope as HeatmapCellScope)
        ? (rawScope as HeatmapCellScope)
        : undefined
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
      const driveRelativeScale = asBoolean(raw.driveRelativeScale)
      const driveExcludeClock = asBoolean(raw.driveExcludeClock)
      const driveShowHotspots = asBoolean(raw.driveShowHotspots)
      const routingMinPct = asFiniteNumber(raw.routingMinPct)
      const routingLayer = typeof raw.routingLayer === 'number' && Number.isInteger(raw.routingLayer)
        ? raw.routingLayer
        : asNonEmptyString(raw.routingLayer, 48)
      return {
        ok: true,
        value: {
          type,
          mode: raw.mode as DensityMapMode,
          ...(cellScope !== undefined ? { cellScope } : {}),
          ...(vtMinLvtPct !== undefined ? { vtMinLvtPct: Math.max(0, Math.min(100, Math.round(vtMinLvtPct))) } : {}),
          ...(vtSplitLlp !== undefined ? { vtSplitLlp } : {}),
          ...(vtFocusClass !== undefined ? { vtFocusClass } : {}),
          ...(vtFilterMode !== undefined ? { vtFilterMode } : {}),
          ...(vtTargetPct !== undefined ? { vtTargetPct: Math.max(0.1, Math.min(100, Math.round(vtTargetPct * 10) / 10)) } : {}),
          ...(driveFocusBucket !== undefined ? { driveFocusBucket } : {}),
          ...(driveMinPct !== undefined ? { driveMinPct: Math.max(0, Math.min(100, Math.round(driveMinPct))) } : {}),
          ...(driveRelativeScale !== undefined ? { driveRelativeScale } : {}),
          ...(driveExcludeClock !== undefined ? { driveExcludeClock } : {}),
          ...(driveShowHotspots !== undefined ? { driveShowHotspots } : {}),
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
      if (targetLvtPct === undefined) return { ok: false, errors: ['heatmap.save_target_lvt requires numeric targetLvtPct (0.1..100).'] }
      return { ok: true, value: { type, targetLvtPct: Math.max(0.1, Math.min(100, Math.round(targetLvtPct * 10) / 10)) }, errors: [] }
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

    case 'pmk.set_state': {
      const enabled = asBoolean(raw.enabled)
      const opacity = asFiniteNumber(raw.opacity)
      let types: import('../pmkPack').PmkKind[] | 'all' | undefined
      if (raw.types === 'all') {
        types = 'all'
      } else if (Array.isArray(raw.types)) {
        const cleaned = raw.types
          .map(x => String(x || '').trim().toLowerCase())
          .filter((x): x is import('../pmkPack').PmkKind => VALID_PMK_KINDS.has(x as import('../pmkPack').PmkKind))
        types = [...new Set(cleaned)]
      } else if (typeof raw.types === 'string') {
        const tok = raw.types.trim().toLowerCase()
        if (tok === 'all') types = 'all'
        else if (VALID_PMK_KINDS.has(tok as import('../pmkPack').PmkKind)) types = [tok as import('../pmkPack').PmkKind]
      }
      if (enabled === undefined && types === undefined && opacity === undefined) {
        return { ok: false, errors: ['pmk.set_state requires enabled, types, or opacity.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(types !== undefined ? { types } : {}),
          ...(opacity !== undefined ? { opacity: Math.max(0.15, Math.min(1, opacity)) } : {}),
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

    case 'flyline.set_state': {
      const out: Extract<FloorplanAction, { type: 'flyline.set_state' }> = { type }
      if (pane !== undefined) out.pane = pane
      const enabled = asBoolean(raw.enabled)
      if (enabled !== undefined) out.enabled = enabled
      if (raw.mode === 'through_combi' || raw.mode === 'direct_1hop' || raw.mode === 'multi_hop') out.mode = raw.mode
      if (raw.direction === 'both' || raw.direction === 'fanin' || raw.direction === 'fanout') out.direction = raw.direction
      const maxFanout = asFiniteNumber(raw.maxFanout ?? raw.max_fanout)
      if (maxFanout !== undefined) out.maxFanout = Math.max(1, Math.min(8192, Math.round(maxFanout)))
      const maxDepth = asFiniteNumber(raw.maxDepth ?? raw.max_depth)
      if (maxDepth !== undefined) out.maxDepth = Math.max(1, Math.min(32, Math.round(maxDepth)))
      const bundle = asBoolean(raw.bundleByModule ?? raw.bundle_by_module)
      if (bundle !== undefined) out.bundleByModule = bundle
      const minDist = asFiniteNumber(raw.minDistanceUm ?? raw.min_distance_um)
      if (minDist !== undefined) out.minDistanceUm = Math.max(0, minDist)
      if (raw.targets === null) {
        out.targets = null
      } else {
        const tgts = asStringArray(raw.targets, 200, 512)
        if (tgts?.length) out.targets = tgts
      }
      const clear = asBoolean(raw.clear)
      if (clear !== undefined) out.clear = clear
      return { ok: true, value: out, errors: [] }
    }

    case 'schematic.open_split': {
      const out: Extract<FloorplanAction, { type: 'schematic.open_split' }> = { type }
      const tgt = asNonEmptyString(raw.target, 500)
      if (tgt) out.target = tgt
      if (raw.direction === 'both' || raw.direction === 'fanin' || raw.direction === 'fanout') out.direction = raw.direction
      const dep = asFiniteNumber(raw.depth)
      if (dep !== undefined) out.depth = Math.max(0, Math.min(12, Math.round(dep)))
      if (raw.axis === 'row' || raw.axis === 'col') out.axis = raw.axis
      if (pane !== undefined) out.pane = pane
      return { ok: true, value: out, errors: [] }
    }

    case 'schematic.trace': {
      const out: Extract<FloorplanAction, { type: 'schematic.trace' }> = { type }
      const tgt = asNonEmptyString(raw.target, 500)
      if (tgt) out.target = tgt
      if (raw.direction === 'both' || raw.direction === 'fanin' || raw.direction === 'fanout') out.direction = raw.direction
      const dep = asFiniteNumber(raw.depth)
      if (dep !== undefined) out.depth = Math.max(0, Math.min(12, Math.round(dep)))
      const expId = asNonEmptyString(raw.expandNodeId ?? raw.expand_node_id, 120)
      if (expId) out.expandNodeId = expId
      const expDir = raw.expandDirection ?? raw.expand_direction
      if (expDir === 'both' || expDir === 'fanin' || expDir === 'fanout') out.expandDirection = expDir
      const pinF = asNonEmptyString(raw.pinFilter ?? raw.pin_filter, 120)
      if (pinF) out.pinFilter = pinF
      const cb = asBoolean(raw.collapseBuffers ?? raw.collapse_buffers)
      if (cb !== undefined) out.collapseBuffers = cb
      const fm = asBoolean(raw.foldModules ?? raw.fold_modules)
      if (fm !== undefined) out.foldModules = fm
      const sas = asBoolean(raw.stopAtSeq ?? raw.stop_at_seq)
      if (sas !== undefined) out.stopAtSeq = sas
      const fs = asBoolean(raw.followSelection ?? raw.follow_selection)
      if (fs !== undefined) out.followSelection = fs
      const az = asBoolean(raw.autoZoom ?? raw.auto_zoom)
      if (az !== undefined) out.autoZoom = az
      const alr = asBoolean(raw.autoLoadRoutes ?? raw.auto_load_routes)
      if (alr !== undefined) out.autoLoadRoutes = alr
      const spo = asBoolean(raw.showPhysicalOverlay ?? raw.show_physical_overlay)
      if (spo !== undefined) out.showPhysicalOverlay = spo
      const sn = asNonEmptyString(raw.selectNode ?? raw.select_node, 500)
      if (sn) out.selectNode = sn
      const snet = asNonEmptyString(raw.selectNet ?? raw.select_net, 500)
      if (snet) out.selectNet = snet
      const clr = asBoolean(raw.clear)
      if (clr !== undefined) out.clear = clr
      if (pane !== undefined) out.pane = pane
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
        return { ok: false, errors: ["cells.set_filter requires kind: 'all' | 'comb' | 'ff' | 'lat' | 'seq' | 'clk' | 'std'."] }
      }
      return { ok: true, value: { type, kind: raw.kind as CellKindFilter, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
    }

    case 'cells.select': {
      const scope = raw.scope === 'cell' || raw.scope === 'module' ? raw.scope : undefined
      const mode = raw.mode === 'replace' || raw.mode === 'add' || raw.mode === 'clear' ? raw.mode : undefined
      const names = asStringArray(raw.names, 200, 240)
      const modules = asStringArray(raw.modules, 200, 240)
      const allTopModules = asBoolean(raw.allTopModules)
      const pattern = asNonEmptyString(raw.pattern, 200)
      const cellType = typeof raw.cellType === 'string' && ['all', 'ff', 'lat', 'seq', 'normal'].includes(raw.cellType)
        ? (raw.cellType as 'all' | 'ff' | 'lat' | 'seq' | 'normal')
        : undefined
      const bbox = asBbox(raw.bbox)
      const limit = asFiniteNumber(raw.limit)
      const focus = asBoolean(raw.focus)
      const selectMode = asBoolean(raw.selectMode)
      if (mode !== 'clear' && !names?.length && !modules?.length && !allTopModules && !pattern && !bbox && selectMode === undefined) {
        return { ok: false, errors: ['cells.select requires mode="clear", names, modules, allTopModules, pattern, bbox, or selectMode.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(scope ? { scope } : {}),
          ...(mode ? { mode } : {}),
          ...(names?.length ? { names } : {}),
          ...(modules?.length ? { modules } : {}),
          ...(allTopModules !== undefined ? { allTopModules } : {}),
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

    case 'cells.clear_highlight':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'color.apply': {
      const normTarget = raw.target === 'ip' ? 'macro' : raw.target
      const target = typeof normTarget === 'string' && VALID_COLOR_TARGETS.has(normTarget as ColorTargetKind)
        ? (normTarget as ColorTargetKind)
        : undefined
      const patterns = asStringArray(raw.patterns, MAX_PATTERNS_PER_HIGHLIGHT, 240)
      const side = typeof raw.side === 'string' && VALID_SPATIAL_SIDES.has(raw.side as SpatialSide)
        ? (raw.side as SpatialSide)
        : undefined
      const bbox = asBbox(raw.bbox)
      const master = asNonEmptyString(raw.master, 200)
      const bistGroup = asNonEmptyString(raw.bistGroup, 200)
      const module = asNonEmptyString(raw.module, 200)
      const color = asNonEmptyString(raw.color, 32)
      const fillStyle = typeof raw.fillStyle === 'string' && VALID_COLOR_FILL_STYLES.has(raw.fillStyle as ColorFillStyle)
        ? (raw.fillStyle as ColorFillStyle)
        : undefined
      const groupName = asNonEmptyString(raw.groupName, 80)
      const distinctColors = asBoolean(raw.distinctColors)
      const clearPrevious = asBoolean(raw.clearPrevious)
      const focusFirst = asBoolean(raw.focusFirst)
      const limit = asFiniteNumber(raw.limit)
      const hasSelector = Boolean(
        patterns?.length
        || side
        || bbox
        || master
        || bistGroup
        || module
        || (target && target !== 'auto'),
      )
      if (!hasSelector) {
        return { ok: false, errors: ['color.apply requires target, patterns, or a spatial/macro/module filter.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(target ? { target } : {}),
          ...(patterns?.length ? { patterns } : {}),
          ...(side ? { side } : {}),
          ...(bbox ? { bbox } : {}),
          ...(master ? { master } : {}),
          ...(bistGroup ? { bistGroup } : {}),
          ...(module ? { module } : {}),
          ...(color ? { color } : {}),
          ...(fillStyle ? { fillStyle } : {}),
          ...(groupName ? { groupName } : {}),
          ...(distinctColors !== undefined ? { distinctColors } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
          ...(focusFirst !== undefined ? { focusFirst } : {}),
          ...(limit !== undefined ? { limit: Math.max(1, Math.min(200, Math.trunc(limit))) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'color.clear': {
      const scope = typeof raw.scope === 'string' && VALID_COLOR_CLEAR_SCOPES.has(raw.scope as ColorClearScope)
        ? (raw.scope as ColorClearScope)
        : undefined
      const color = asNonEmptyString(raw.color, 32)
      if (scope === 'color' && !color) {
        return { ok: false, errors: ['color.clear with scope="color" requires color.'] }
      }
      return {
        ok: true,
        value: {
          type,
          ...(scope ? { scope } : {}),
          ...(color ? { color } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'color.manage': {
      const op = raw.operation
      if (typeof op !== 'string' || !VALID_COLOR_MANAGE_OPS.has(op as ColorManageOperation)) {
        return { ok: false, errors: ["color.manage requires operation: 'rename' | 'recolor' | 'set_style' | 'remove' | 'ungroup' | 'reset_offsets' | 'select_color' | 'focus_selected'."] }
      }
      const target = asNonEmptyString(raw.target, 240)
      const newName = asNonEmptyString(raw.newName, 80)
      const color = asNonEmptyString(raw.color, 32)
      const fillStyle = typeof raw.fillStyle === 'string' && VALID_COLOR_FILL_STYLES.has(raw.fillStyle as ColorFillStyle)
        ? (raw.fillStyle as ColorFillStyle)
        : undefined
      const focus = asBoolean(raw.focus)
      if ((op === 'rename' || op === 'recolor' || op === 'remove' || op === 'ungroup') && !target) {
        return { ok: false, errors: [`color.manage (${op}) requires target.`] }
      }
      if (op === 'rename' && !newName) return { ok: false, errors: ['color.manage (rename) requires newName.'] }
      if ((op === 'recolor' || op === 'select_color') && !color) return { ok: false, errors: [`color.manage (${op}) requires color.`] }
      if (op === 'set_style' && !fillStyle) return { ok: false, errors: ["color.manage (set_style) requires fillStyle: 'outline' | 'fill'."] }
      return {
        ok: true,
        value: {
          type,
          operation: op as ColorManageOperation,
          ...(target ? { target } : {}),
          ...(newName ? { newName } : {}),
          ...(color ? { color } : {}),
          ...(fillStyle ? { fillStyle } : {}),
          ...(focus !== undefined ? { focus } : {}),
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
      const showLpSinks = asBoolean(raw.showLongestPathSinks)
      if (showLpSinks !== undefined) out.showLongestPathSinks = showLpSinks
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
      if (mode !== 'worst_latency' && mode !== 'worst_skew' && mode !== 'oob' && mode !== 'index' && mode !== 'name') {
        return { ok: false, errors: ["cts.focus_sink requires mode: 'worst_latency' | 'worst_skew' | 'oob' | 'index' | 'name'."] }
      }
      const sinkIdx = asFiniteNumber(raw.sinkIdx)
      if (mode === 'index' && sinkIdx === undefined) {
        return { ok: false, errors: ['cts.focus_sink with mode="index" requires numeric sinkIdx.'] }
      }
      const pattern = asNonEmptyString(raw.pattern, 200)
      if (mode === 'name' && !pattern) {
        return { ok: false, errors: ['cts.focus_sink with mode="name" requires non-empty pattern.'] }
      }
      const clock = asNonEmptyString(raw.clock, 160)
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          mode,
          ...(sinkIdx !== undefined ? { sinkIdx: Math.max(0, Math.trunc(sinkIdx)) } : {}),
          ...(pattern ? { pattern } : {}),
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

    case 'scan.set_state': {
      const out: Extract<FloorplanAction, { type: 'scan.set_state' }> = { type }
      if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
      if (typeof raw.showOcc === 'boolean') out.showOcc = raw.showOcc
      if (typeof raw.showOccClusters === 'boolean') out.showOccClusters = raw.showOccClusters
      if (typeof raw.showOccCtsLinks === 'boolean') out.showOccCtsLinks = raw.showOccCtsLinks
      if (typeof raw.showChains === 'boolean') out.showChains = raw.showChains
      if (typeof raw.showLongHops === 'boolean') out.showLongHops = raw.showLongHops
      if (typeof raw.showCrossMacroOnly === 'boolean') out.showCrossMacroOnly = raw.showCrossMacroOnly
      if (typeof raw.showDftElements === 'boolean') out.showDftElements = raw.showDftElements
      if (typeof raw.elementKind === 'string' && VALID_SCAN_ELEMENT_KINDS.has(raw.elementKind as ScanElementKindFilter)) {
        out.elementKind = raw.elementKind as ScanElementKindFilter
      }
      if (raw.partition === null) out.partition = null
      else if (asNonEmptyString(raw.partition, 160)) out.partition = asNonEmptyString(raw.partition, 160)
      if (raw.selectedChainIds === null) out.selectedChainIds = null
      else if (Array.isArray(raw.selectedChainIds)) {
        const ids = raw.selectedChainIds
          .slice(0, 128)
          .map(v => asFiniteNumber(v))
          .filter((v): v is number => v !== undefined && v >= 0)
          .map(v => Math.trunc(v))
        out.selectedChainIds = Array.from(new Set(ids))
      }
      const th = asFiniteNumber(raw.occClusterThresholdUm ?? raw.thresholdUm)
      if (th !== undefined && th > 0) out.occClusterThresholdUm = Math.max(1, Math.min(50_000, th))
      if (typeof raw.tab === 'string' && VALID_SCAN_PANEL_TABS.has(raw.tab as ScanPanelTab)) {
        out.tab = raw.tab as ScanPanelTab
      }
      if (pane !== undefined) out.pane = pane
      return { ok: true, value: out, errors: [] }
    }

    case 'scan.focus_occ_cluster': {
      const clusterId = asFiniteNumber(raw.clusterId ?? raw.cluster_id)
      const occName = asNonEmptyString(raw.occName ?? raw.occ_name ?? raw.name, 200)
      const thresholdUm = asFiniteNumber(raw.thresholdUm ?? raw.occClusterThresholdUm)
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          ...(clusterId !== undefined ? { clusterId: Math.max(-1, Math.trunc(clusterId)) } : {}),
          ...(occName ? { occName } : {}),
          ...(thresholdUm !== undefined && thresholdUm > 0 ? { thresholdUm: Math.max(1, Math.min(50_000, thresholdUm)) } : {}),
          ...(minZoom !== undefined ? { minZoom: Math.max(0.5, Math.min(1_000_000, minZoom)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'scan.focus_chain': {
      const chainId = asFiniteNumber(raw.chainId ?? raw.chain_id)
      const chainName = asNonEmptyString(raw.chainName ?? raw.chain_name ?? raw.name, 200)
      const hopIndex = asFiniteNumber(raw.hopIndex ?? raw.hop_index)
      const mode = raw.mode === 'chain' || raw.mode === 'worst_hop' || raw.mode === 'worst_cross_macro' || raw.mode === 'worst_detour'
        ? raw.mode
        : undefined
      const minZoom = asFiniteNumber(raw.minZoom)
      return {
        ok: true,
        value: {
          type,
          ...(chainId !== undefined && chainId >= 0 ? { chainId: Math.trunc(chainId) } : {}),
          ...(chainName ? { chainName } : {}),
          ...(hopIndex !== undefined && hopIndex >= 0 ? { hopIndex: Math.trunc(hopIndex) } : {}),
          ...(mode ? { mode } : (!chainId && !chainName ? { mode: 'worst_cross_macro' as const } : {})),
          ...(minZoom !== undefined ? { minZoom: Math.max(0.5, Math.min(1_000_000, minZoom)) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'scan.open_tab': {
      const tab: ScanPanelTab = typeof raw.tab === 'string' && VALID_SCAN_PANEL_TABS.has(raw.tab as ScanPanelTab)
        ? (raw.tab as ScanPanelTab)
        : 'occ'
      return { ok: true, value: { type, tab, ...(pane !== undefined ? { pane } : {}) }, errors: [] }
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
      if (viewMode !== 'layout' && viewMode !== 'cts_tree' && viewMode !== 'schematic' && viewMode !== 'top_bus') {
        return { ok: false, errors: ["split.set_pane_view requires viewMode: 'layout' | 'cts_tree' | 'schematic' | 'top_bus'."] }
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

    case 'scope.open_home':
      return { ok: true, value: { type }, errors: [] }

    case 'scope.set_favorite': {
      const favorite = asBoolean(raw.favorite)
      const project = asNonEmptyString(raw.project, 160)
      const block = asNonEmptyString(raw.block, 160)
      const target = raw.target ?? (project && !block ? 'project' : 'block')
      if (favorite === null || favorite === undefined || (target !== 'project' && target !== 'block')) {
        return { ok: false, errors: ["scope.set_favorite requires favorite=true|false and target 'project' | 'block'."] }
      }
      return { ok: true, value: { type, target, favorite, ...(project ? { project } : {}), ...(block ? { block } : {}) }, errors: [] }
    }

    case 'scope.set_top_block': {
      const clear = asBoolean(raw.clear)
      const block = raw.block === null ? null : asNonEmptyString(raw.block, 160)
      if (clear === true || block === null) {
        return { ok: true, value: { type, block: null, clear: true }, errors: [] }
      }
      if (!block) {
        return { ok: false, errors: ['scope.set_top_block requires block name/id or clear=true.'] }
      }
      return { ok: true, value: { type, block }, errors: [] }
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
      const timeUnit = raw.timeUnit === 'ps' || raw.timeUnit === 'ns' ? raw.timeUnit : undefined
      const stageIndex = asFiniteNumber(raw.stageIndex)
      const scenario = asNonEmptyString(raw.scenario, 200)
      const mode = asNonEmptyString(raw.mode, 100)
      const checkType = typeof raw.checkType === 'string' && VALID_STA_CHECK_FILTERS.has(raw.checkType)
        ? raw.checkType as 'all' | 'setup' | 'hold'
        : undefined
      const cause = typeof raw.cause === 'string' && VALID_STA_CAUSES.has(raw.cause)
        ? raw.cause as import('../staFloorplanAnalysis').StaRootCause
        : undefined
      const topNRaw = asFiniteNumber(raw.topN)
      const topN = topNRaw !== undefined ? Math.max(5, Math.min(200, Math.trunc(topNRaw))) : undefined
      const heatmap = typeof raw.heatmap === 'string' && VALID_STA_HEATMAP_METRICS.has(raw.heatmap)
        ? raw.heatmap as import('../staFloorplanAnalysis').StaHeatmapMetric
        : undefined
      const showBundles = asBoolean(raw.showBundles)
      const showClockPaths = asBoolean(raw.showClockPaths)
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
          ...(timeUnit ? { timeUnit } : {}),
          ...(stageIndex !== undefined ? { stageIndex: Math.max(0, Math.trunc(stageIndex)) } : {}),
          ...(scenario ? { scenario } : {}),
          ...(mode ? { mode } : {}),
          ...(checkType ? { checkType } : {}),
          ...(cause ? { cause } : {}),
          ...(topN !== undefined ? { topN } : {}),
          ...(heatmap ? { heatmap } : {}),
          ...(showBundles !== undefined ? { showBundles } : {}),
          ...(showClockPaths !== undefined ? { showClockPaths } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'ppa.highlight_findings': {
      const allowed = new Set(['unexpected', 'needs_review', 'expected', 'minor'])
      const verdicts = Array.isArray(raw.verdicts)
        ? raw.verdicts
            .filter((v): v is 'unexpected' | 'needs_review' | 'expected' | 'minor' => typeof v === 'string' && allowed.has(v))
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(verdicts && verdicts.length > 0 ? { verdicts } : {}),
        },
        errors: [],
      }
    }

    case 'ppa.open_compare_split': {
      return { ok: true, value: { type }, errors: [] }
    }

    case 'util.probe_region': {
      const bbox = asBbox(raw.bbox)
      let points: [number, number][] | undefined
      if (Array.isArray(raw.points) && raw.points.length >= 3 && raw.points.length <= 64) {
        const parsed: [number, number][] = []
        let okPts = true
        for (const pt of raw.points) {
          if (Array.isArray(pt) && pt.length >= 2) {
            const x = asFiniteNumber(pt[0])
            const y = asFiniteNumber(pt[1])
            if (x !== undefined && y !== undefined) {
              parsed.push([x, y])
              continue
            }
          }
          okPts = false
          break
        }
        if (okPts && parsed.length >= 3) points = parsed
      }
      if (!bbox && !points) {
        return { ok: false, errors: ['util.probe_region requires either bbox [x0,y0,x1,y1] or points [[x,y], ...] (>=3 vertices).'] }
      }
      const label = asNonEmptyString(raw.label, 80)
      const focus = asBoolean(raw.focus)
      const clearPrevious = asBoolean(raw.clearPrevious)
      return {
        ok: true,
        value: {
          type,
          ...(bbox ? { bbox } : {}),
          ...(points ? { points } : {}),
          ...(label ? { label } : {}),
          ...(focus !== undefined ? { focus } : {}),
          ...(clearPrevious !== undefined ? { clearPrevious } : {}),
        },
        errors: [],
      }
    }

    case 'util.edit_probe': {
      const VALID_OPS = new Set(['insert_vertex', 'remove_vertex', 'carve_corner', 'reset_rect', 'move_edge', 'move_vertex'])
      if (typeof raw.op !== 'string' || !VALID_OPS.has(raw.op)) {
        return { ok: false, errors: ["util.edit_probe requires op: 'insert_vertex' | 'remove_vertex' | 'carve_corner' | 'reset_rect' | 'move_edge' | 'move_vertex'."] }
      }
      const op = raw.op as 'insert_vertex' | 'remove_vertex' | 'carve_corner' | 'reset_rect' | 'move_edge' | 'move_vertex'
      const probeId = asNonEmptyString(raw.probeId, 120)
      const rawIdx = asFiniteNumber(raw.index)
      const validIdx = rawIdx !== undefined && rawIdx >= 0 && rawIdx <= 500 ? Math.round(rawIdx) : undefined
      const rawEdge = asFiniteNumber(raw.edgeIndex)
      const edgeIndex = rawEdge !== undefined && rawEdge >= 0 && rawEdge <= 256 ? Math.round(rawEdge) : undefined
      const rawVert = asFiniteNumber(raw.vertexIndex)
      const vertexIndex = rawVert !== undefined && rawVert >= 0 && rawVert <= 256 ? Math.round(rawVert) : undefined
      const x = asFiniteNumber(raw.x)
      const y = asFiniteNumber(raw.y)
      const coord = asFiniteNumber(raw.coord)
      const CORNER_MAP: Record<string, 'nw' | 'ne' | 'se' | 'sw'> = {
        nw: 'nw', ne: 'ne', se: 'se', sw: 'sw',
        top_left: 'nw', top_right: 'ne', bottom_right: 'se', bottom_left: 'sw',
      }
      const corner = typeof raw.corner === 'string' ? CORNER_MAP[raw.corner.toLowerCase()] : undefined
      const rawFrac = asFiniteNumber(raw.fraction)
      const fraction = rawFrac !== undefined ? Math.max(0.1, Math.min(0.45, rawFrac)) : undefined
      if (op === 'insert_vertex' && edgeIndex === undefined) {
        return { ok: false, errors: ['util.edit_probe insert_vertex requires edgeIndex.'] }
      }
      if (op === 'remove_vertex' && vertexIndex === undefined) {
        return { ok: false, errors: ['util.edit_probe remove_vertex requires vertexIndex.'] }
      }
      if (op === 'carve_corner' && !corner) {
        return { ok: false, errors: ["util.edit_probe carve_corner requires corner: 'nw' | 'ne' | 'se' | 'sw'."] }
      }
      if (op === 'move_edge' && (edgeIndex === undefined || coord === undefined)) {
        return { ok: false, errors: ['util.edit_probe move_edge requires edgeIndex and coord.'] }
      }
      if (op === 'move_vertex' && (vertexIndex === undefined || x === undefined || y === undefined)) {
        return { ok: false, errors: ['util.edit_probe move_vertex requires vertexIndex, x, and y.'] }
      }
      return {
        ok: true,
        value: {
          type,
          op,
          ...(probeId ? { probeId } : {}),
          ...(validIdx !== undefined ? { index: validIdx } : {}),
          ...(edgeIndex !== undefined ? { edgeIndex } : {}),
          ...(vertexIndex !== undefined ? { vertexIndex } : {}),
          ...(x !== undefined ? { x: Number(x.toFixed(2)) } : {}),
          ...(y !== undefined ? { y: Number(y.toFixed(2)) } : {}),
          ...(coord !== undefined ? { coord: Number(coord.toFixed(2)) } : {}),
          ...(corner ? { corner } : {}),
          ...(fraction !== undefined ? { fraction: Number(fraction.toFixed(3)) } : {}),
        },
        errors: [],
      }
    }

    case 'util.clear_probes': {
      const probeId = asNonEmptyString(raw.probeId, 120)
      const idx = asFiniteNumber(raw.index)
      const validIdx = idx !== undefined && idx >= 0 && idx <= 500 ? Math.round(idx) : undefined
      return {
        ok: true,
        value: {
          type,
          ...(probeId ? { probeId } : {}),
          ...(validIdx !== undefined ? { index: validIdx } : {}),
        },
        errors: [],
      }
    }

    case 'util.inspect_instance': {
      const path = asNonEmptyString(raw.path, 240)
      const enabled = asBoolean(raw.enabled)
      const territoryMode =
        raw.territoryMode === 'tight' || raw.territoryMode === 'bbox' ? raw.territoryMode : undefined
      const rawMerge = asFiniteNumber(raw.mergeRadiusUm)
      const mergeRadiusUm = rawMerge !== undefined ? Math.max(2, Math.min(60, rawMerge)) : undefined
      const rawOutShare = asFiniteNumber(raw.outlierMaxSharePct)
      const outlierMaxSharePct = rawOutShare !== undefined ? Math.max(0, Math.min(25, rawOutShare)) : undefined
      const rawOutCells = asFiniteNumber(raw.outlierMaxCells)
      const outlierMaxCells = rawOutCells !== undefined ? Math.max(0, Math.min(5000, Math.round(rawOutCells))) : undefined
      const includeOutliers = asBoolean(raw.includeOutliers)
      const showTerritory = asBoolean(raw.showTerritory)
      const showOutliers = asBoolean(raw.showOutliers)
      const rawFc = asFiniteNumber(raw.focusCluster)
      const focusCluster = rawFc !== undefined && rawFc >= 1 && rawFc <= 100 ? Math.round(rawFc) : undefined
      return {
        ok: true,
        value: {
          type,
          ...(path ? { path } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(territoryMode ? { territoryMode } : {}),
          ...(mergeRadiusUm !== undefined ? { mergeRadiusUm } : {}),
          ...(outlierMaxSharePct !== undefined ? { outlierMaxSharePct } : {}),
          ...(outlierMaxCells !== undefined ? { outlierMaxCells } : {}),
          ...(includeOutliers !== undefined ? { includeOutliers } : {}),
          ...(showTerritory !== undefined ? { showTerritory } : {}),
          ...(showOutliers !== undefined ? { showOutliers } : {}),
          ...(focusCluster !== undefined ? { focusCluster } : {}),
        },
        errors: [],
      }
    }

    case 'tool.set': {
      if (typeof raw.tool !== 'string' || !VALID_TOOLS.has(raw.tool as CanvasTool)) {
        return { ok: false, errors: ["tool.set requires tool: 'inspect' | 'ruler' | 'util' | 'capture' | 'pin' | 'sandbox'."] }
      }
      return {
        ok: true,
        value: {
          type,
          tool: raw.tool as CanvasTool,
        },
        errors: [],
      }
    }

    case 'capture.snapshot': {
      const caption = asNonEmptyString(raw.caption, 160)
      const bbox = raw.bbox !== undefined ? asBbox(raw.bbox) : undefined
      if (raw.bbox !== undefined && !bbox) {
        return { ok: false, errors: ['capture.snapshot.bbox must be [x0, y0, x1, y1] finite coordinates.'] }
      }
      const copyToClipboard = asBoolean(raw.copyToClipboard)
      const includeLegend = asBoolean(raw.includeLegend)
      return {
        ok: true,
        value: {
          type,
          ...(caption ? { caption } : {}),
          ...(bbox ? { bbox } : {}),
          ...(copyToClipboard !== undefined ? { copyToClipboard } : {}),
          ...(includeLegend !== undefined ? { includeLegend } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'view.copy_share_link': {
      const title = asNonEmptyString(raw.title, 160)
      return {
        ok: true,
        value: {
          type,
          ...(title ? { title } : {}),
        },
        errors: [],
      }
    }
    default:
      return null
  }
}
