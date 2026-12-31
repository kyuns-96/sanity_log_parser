/** Query validator, PlanEnvelope validator, and concise Korean action summary formatter. */
import type { BlockageKind } from '../floorplanApi'
import { FLOW_STEP_MODE_LABEL, FLOW_STEP_UNIT_LABEL, FLOW_VIEW_LABEL } from '../mermaidDataPath'
import type {
  FloorplanAction,
  FloorplanAiPlanEnvelope,
  FloorplanCellQueryType,
  FloorplanClarification,
  FloorplanClarificationOption,
  FloorplanClarificationReason,
  FloorplanNetQueryType,
  FloorplanPinQueryScope,
  FloorplanQuery,
  FloorplanUnsupported,
  FloorplanUnsupportedAlternative,
  FloorplanUnsupportedReasonCode,
  SpatialSide,
  ValidationOutcome,
} from './schemaTypes'
import {
  MAX_ACTIONS_PER_PLAN,
  MAX_QUERIES_PER_PLAN,
  MAX_QUERY_LIMIT,
  VALID_BLOCKAGE_KINDS,
  VALID_HOTSPOT_MODES,
  VALID_PMK_KINDS,
  VALID_SCAN_ELEMENT_KINDS,
  VALID_SPATIAL_SIDES,
  asBbox,
  asBoolean,
  asFiniteNumber,
  asNonEmptyString,
  asOptionalString,
  asPaneTarget,
  asStringArray,
  isRecord,
} from './schemaConstants'
import { validateAction } from './validateActionEdit'
import i18n from '@/lib/i18n'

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
    case 'query.placement_brief':
      return { ok: true, value: { type }, errors: [] }

    case 'get_cells': {
      const pattern = asNonEmptyString(raw.pattern, 200)
      const VALID_CT = new Set<FloorplanCellQueryType>(['all', 'macro', 'sram', 'ff', 'lat', 'seq', 'normal'])
      const normCt = raw.cellType === 'ip' ? 'macro' : raw.cellType
      const cellType = typeof normCt === 'string' && VALID_CT.has(normCt as FloorplanCellQueryType)
        ? (normCt as FloorplanCellQueryType)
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

    case 'query.region_utilization': {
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
      const probeId = asNonEmptyString(raw.probeId, 120)
      const boundName = asNonEmptyString(raw.boundName, 160)
      const rawTopN = asFiniteNumber(raw.topN)
      const topN = rawTopN !== undefined ? Math.max(0, Math.min(20, Math.round(rawTopN))) : undefined
      return {
        ok: true,
        value: {
          type,
          ...(bbox ? { bbox } : {}),
          ...(points ? { points } : {}),
          ...(probeId ? { probeId } : {}),
          ...(boundName ? { boundName } : {}),
          ...(topN !== undefined ? { topN } : {}),
        },
        errors: [],
      }
    }

    case 'query.instance_utilization': {
      const path = asNonEmptyString(raw.path, 240)
      const pattern = asNonEmptyString(raw.pattern, 160)
      const territoryMode =
        raw.territoryMode === 'tight' || raw.territoryMode === 'bbox' ? raw.territoryMode : undefined
      const rawMerge = asFiniteNumber(raw.mergeRadiusUm)
      const mergeRadiusUm = rawMerge !== undefined ? Math.max(2, Math.min(60, rawMerge)) : undefined
      const rawOutShare = asFiniteNumber(raw.outlierMaxSharePct)
      const outlierMaxSharePct = rawOutShare !== undefined ? Math.max(0, Math.min(25, rawOutShare)) : undefined
      const rawOutCells = asFiniteNumber(raw.outlierMaxCells)
      const outlierMaxCells = rawOutCells !== undefined ? Math.max(0, Math.min(5000, Math.round(rawOutCells))) : undefined
      const includeOutliers = asBoolean(raw.includeOutliers)
      return {
        ok: true,
        value: {
          type,
          ...(path ? { path } : {}),
          ...(pattern ? { pattern } : {}),
          ...(territoryMode ? { territoryMode } : {}),
          ...(mergeRadiusUm !== undefined ? { mergeRadiusUm } : {}),
          ...(outlierMaxSharePct !== undefined ? { outlierMaxSharePct } : {}),
          ...(outlierMaxCells !== undefined ? { outlierMaxCells } : {}),
          ...(includeOutliers !== undefined ? { includeOutliers } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        errors: [],
      }
    }

    case 'query.cell_composition': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      const validSort = new Set(['ff_area', 'ff_area_pct', 'comb_area', 'total_area', 'ff_count'])
      const rawSort = typeof raw.sortBy === 'string' ? raw.sortBy.trim().toLowerCase() : undefined
      const sortBy = rawSort && validSort.has(rawSort)
        ? (rawSort as 'ff_area' | 'ff_area_pct' | 'comb_area' | 'total_area' | 'ff_count')
        : undefined
      const maxDepth = asFiniteNumber(raw.maxDepth)
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(maxDepth !== undefined ? { maxDepth: Math.max(0, Math.min(64, Math.trunc(maxDepth))) } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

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
          ...(maxDepth !== undefined ? { maxDepth: Math.max(1, Math.min(64, Math.trunc(maxDepth))) } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.pmk': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      const bbox = asBbox(raw.bbox)
      let types: import('../pmkPack').PmkKind[] | undefined
      if (Array.isArray(raw.types)) {
        const cleaned = raw.types
          .map(x => String(x || '').trim().toLowerCase())
          .filter((x): x is import('../pmkPack').PmkKind => VALID_PMK_KINDS.has(x as import('../pmkPack').PmkKind))
        if (cleaned.length > 0) types = [...new Set(cleaned)]
      } else if (typeof raw.types === 'string') {
        const tok = raw.types.trim().toLowerCase()
        if (VALID_PMK_KINDS.has(tok as import('../pmkPack').PmkKind)) types = [tok as import('../pmkPack').PmkKind]
      }
      return {
        ok: true,
        value: {
          type,
          ...(types ? { types } : {}),
          ...(pattern ? { pattern } : {}),
          ...(bbox ? { bbox } : {}),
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
      const pattern = asNonEmptyString(raw.pattern, 200)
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
          ...(pattern ? { pattern } : {}),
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
      const sortBy = raw.sortBy === 'impact' || raw.sortBy === 'power' || raw.sortBy === 'ratio'
        ? raw.sortBy
        : undefined
      return {
        ok: true,
        value: {
          type,
          mode: raw.mode as 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'density_delta',
          ...(routingLayer !== undefined ? { routingLayer } : {}),
          ...(thresholdPct !== undefined ? { thresholdPct: Math.max(0, Math.min(150, thresholdPct)) } : {}),
          ...(topN !== undefined ? { topN: Math.max(1, Math.min(12, Math.trunc(topN))) } : {}),
          ...(sortBy ? { sortBy } : {}),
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

    case 'query.scan_summary':
      return { ok: true, value: { type, ...(pane !== undefined ? { pane } : {}) }, errors: [] }

    case 'query.scan_occ_clusters': {
      const th = asFiniteNumber(raw.thresholdUm ?? raw.threshold_um)
      const onlyClustered = typeof raw.onlyClustered === 'boolean' ? raw.onlyClustered : undefined
      return {
        ok: true,
        value: {
          type,
          ...(th !== undefined && th > 0 ? { thresholdUm: Math.max(1, Math.min(50_000, th)) } : {}),
          ...(onlyClustered !== undefined ? { onlyClustered } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.scan_chains': {
      const partition = asNonEmptyString(raw.partition, 160)
      const pattern = asNonEmptyString(raw.pattern, 200)
      const sortBy =
        raw.sortBy === 'wl_desc' ||
        raw.sortBy === 'detour_desc' ||
        raw.sortBy === 'cross_macro_desc' ||
        raw.sortBy === 'long_hops_desc' ||
        raw.sortBy === 'bits_desc' ||
        raw.sortBy === 'bits_asc'
          ? raw.sortBy
          : undefined
      const crossMacroOnly = typeof raw.crossMacroOnly === 'boolean' ? raw.crossMacroOnly : undefined
      const minDetour = asFiniteNumber(raw.minDetour ?? raw.min_detour)
      const includeLongHops = typeof raw.includeLongHops === 'boolean' ? raw.includeLongHops : undefined
      return {
        ok: true,
        value: {
          type,
          ...(partition ? { partition } : {}),
          ...(pattern ? { pattern } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(crossMacroOnly !== undefined ? { crossMacroOnly } : {}),
          ...(minDetour !== undefined && minDetour >= 1 ? { minDetour } : {}),
          ...(includeLongHops !== undefined ? { includeLongHops } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.scan_elements': {
      const kind = typeof raw.kind === 'string' && VALID_SCAN_ELEMENT_KINDS.has(raw.kind as import('../scanPack').ScanElementKindFilter)
        ? (raw.kind as import('../scanPack').ScanElementKindFilter)
        : undefined
      const pattern = asNonEmptyString(raw.pattern, 200)
      const sortBy =
        raw.sortBy === 'pin_dist_desc' ||
        raw.sortBy === 'cts_dist_desc' ||
        raw.sortBy === 'intra_span_desc' ||
        raw.sortBy === 'nnd_asc' ||
        raw.sortBy === 'name'
          ? raw.sortBy
          : undefined
      const inMacroChannelOnly = typeof raw.inMacroChannelOnly === 'boolean' ? raw.inMacroChannelOnly : undefined
      return {
        ok: true,
        value: {
          type,
          ...(kind ? { kind } : {}),
          ...(pattern ? { pattern } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(inMacroChannelOnly !== undefined ? { inMacroChannelOnly } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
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

    case 'query.net_route_info': {
      const netName = asNonEmptyString(raw.netName ?? raw.net_name, 2048)
      const xUm = asFiniteNumber(raw.xUm ?? raw.x_um)
      const yUm = asFiniteNumber(raw.yUm ?? raw.y_um)
      const hasPoint = xUm !== undefined && yUm !== undefined
      if (!netName && !hasPoint) {
        return { ok: false, errors: ['query.net_route_info requires netName or (xUm, yUm).'] }
      }
      const rawRadius = asFiniteNumber(raw.radiusUm ?? raw.radius_um)
      const radiusUm = rawRadius !== undefined && rawRadius > 0 ? Math.min(50, rawRadius) : undefined
      const layers = asStringArray(raw.layers, 64, 40)
      return {
        ok: true,
        value: {
          type,
          ...(netName ? { netName } : {}),
          ...(hasPoint ? { xUm, yUm } : {}),
          ...(radiusUm !== undefined ? { radiusUm } : {}),
          ...(layers?.length ? { layers } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.flylines': {
      const targets = asStringArray(raw.targets, 200, 512)
      const mode = raw.mode === 'through_combi' || raw.mode === 'direct_1hop' || raw.mode === 'multi_hop' ? raw.mode : undefined
      const direction = raw.direction === 'both' || raw.direction === 'fanin' || raw.direction === 'fanout' ? raw.direction : undefined
      const maxFanout = asFiniteNumber(raw.maxFanout ?? raw.max_fanout)
      const maxDepth = asFiniteNumber(raw.maxDepth ?? raw.max_depth)
      const bundleByModule = asBoolean(raw.bundleByModule ?? raw.bundle_by_module)
      const minDistanceUm = asFiniteNumber(raw.minDistanceUm ?? raw.min_distance_um)
      const limit = asFiniteNumber(raw.limit)
      return {
        ok: true,
        value: {
          type,
          ...(targets?.length ? { targets } : {}),
          ...(mode ? { mode } : {}),
          ...(direction ? { direction } : {}),
          ...(maxFanout !== undefined ? { maxFanout: Math.max(1, Math.min(8192, Math.round(maxFanout))) } : {}),
          ...(maxDepth !== undefined ? { maxDepth: Math.max(1, Math.min(32, Math.round(maxDepth))) } : {}),
          ...(bundleByModule !== undefined ? { bundleByModule } : {}),
          ...(minDistanceUm !== undefined ? { minDistanceUm: Math.max(0, minDistanceUm) } : {}),
          ...(limit !== undefined ? { limit: Math.max(1, Math.min(200, Math.round(limit))) } : {}),
          ...(pane !== undefined ? { pane } : {}),
        },
        errors: [],
      }
    }

    case 'query.schematic_cone': {
      const target = asNonEmptyString(raw.target, 500)
      const direction = raw.direction === 'both' || raw.direction === 'fanin' || raw.direction === 'fanout' ? raw.direction : undefined
      const depth = asFiniteNumber(raw.depth)
      const collapseBuffers = asBoolean(raw.collapseBuffers ?? raw.collapse_buffers)
      const stopAtSeq = asBoolean(raw.stopAtSeq ?? raw.stop_at_seq)
      const limit = asFiniteNumber(raw.limit)
      return {
        ok: true,
        value: {
          type,
          ...(target ? { target } : {}),
          ...(direction ? { direction } : {}),
          ...(depth !== undefined ? { depth: Math.max(0, Math.min(12, Math.round(depth))) } : {}),
          ...(collapseBuffers !== undefined ? { collapseBuffers } : {}),
          ...(stopAtSeq !== undefined ? { stopAtSeq } : {}),
          ...(limit !== undefined ? { limit: Math.max(1, Math.min(140, Math.round(limit))) } : {}),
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

    case 'query.datapath_flow': {
      const includeEdges = typeof raw.includeEdges === 'boolean' ? raw.includeEdges : undefined
      const onlyDetours = typeof raw.onlyDetours === 'boolean' ? raw.onlyDetours : undefined
      return {
        ok: true,
        value: {
          type,
          ...(includeEdges !== undefined ? { includeEdges } : {}),
          ...(onlyDetours !== undefined ? { onlyDetours } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        errors: [],
      }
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

    case 'query.ppa_deltas': {
      const pattern = asNonEmptyString(raw.pattern, 160)
      const metric = raw.metric === 'power' || raw.metric === 'area' ? raw.metric : undefined
      return {
        ok: true,
        value: {
          type,
          ...(pattern ? { pattern } : {}),
          ...(metric ? { metric } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        errors: [],
      }
    }

    case 'query.ppa_triage': {
      const verdict = typeof raw.verdict === 'string' && ['all', 'unexpected', 'needs_review', 'expected', 'minor'].includes(raw.verdict)
        ? (raw.verdict as 'all' | 'unexpected' | 'needs_review' | 'expected' | 'minor')
        : undefined
      return {
        ok: true,
        value: {
          type,
          ...(verdict ? { verdict } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        errors: [],
      }
    }

    case 'query.auto_place_golden_pool': {
      const projectFilter = asOptionalString(raw.projectFilter, 120)
      return {
        ok: true,
        value: {
          type,
          ...(projectFilter !== undefined ? { projectFilter } : {}),
        },
        errors: [],
      }
    }

    case 'query.ppa_tracking':
    case 'query.auto_place_status':
    case 'query.mini_drc_report':
      return { ok: true, value: { type }, errors: [] }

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
  const question = asNonEmptyString(obj.question, 400) || fallbackReply || i18n.t('세부 대상을 선택해 주세요.')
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
    || i18n.t('현재 Floorplan 뷰어에서 수행할 수 없는 작업입니다.')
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
    return validatePlanEnvelope({ mode: 'execute', reply: i18n.t('JSON 액션 배치를 실행합니다.'), actions: raw })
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
    || (actions.length ? i18n.t('액션 {{count}}건을 실행합니다.', { count: actions.length }) : queries.length ? i18n.t('조회 {{count}}건을 실행합니다.', { count: queries.length }) : '')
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
    case 'camera.fit': return i18n.t('화면 맞춤')
    case 'camera.pan_zoom': return action.zoom ? i18n.t('줌 {{zoom}}%', { zoom: Math.round(action.zoom * 100) }) : i18n.t('카메라 이동')
    case 'camera.focus_point': return i18n.t('좌표 ({{action}}, {{action2}})', { action: Math.round(action.x), action2: Math.round(action.y) })
    case 'camera.focus_bbox': return i18n.t('영역 확대 [{{bbox}}]', { bbox: action.bbox.map(v => Math.round(v)).join(', ') })
    case 'camera.focus_cell': return i18n.t('셀 \'{{name}}\'', { name: action.name || `${action.x},${action.y}` })
    case 'camera.focus_macro': return i18n.t('매크로 \'{{query}}\'', { query: action.query })
    case 'camera.focus_module': return i18n.t('모듈 \'{{query}}\'', { query: action.query })
    case 'viewport.set_fullscreen': return action.enabled ? i18n.t('전체화면 켜기') : i18n.t('전체화면 끄기')
    case 'view.set_layers': return i18n.t('레이어 ({{entries}})', { entries: Object.entries(action.layers).map(([k, v]) => `${k}:${v ? 'ON' : 'OFF'}`).join(', ') })
    case 'view.set_color_by': return action.colorBy === 'bist' ? i18n.t('BIST 모드{{bistGroup}}', { bistGroup: action.bistGroup ? ` (${action.bistGroup})` : '' }) : i18n.t('매크로 종류 모드')
    case 'view.set_cell_style': return i18n.t('셀 라벨 모드 변경')
    case 'view.set_ahb_highlight': return action.enabled ? i18n.t('AHB SRAM 강조') : i18n.t('AHB 강조 해제')
    case 'heatmap.set': {
      const scopeTag = action.cellScope && action.cellScope !== 'all' ? ` [${action.cellScope.toUpperCase()}]` : ''
      if (action.mode === 'off') return i18n.t('히트맵 끄기')
      if (action.mode === 'cell_kind_ratio') return i18n.t('Combi / F/F 면적 비율 히트맵')
      if (action.mode === 'vt_ratio') return i18n.t('Vth 히트맵{{scopeTag}}{{vtMinLvtPct}}', { scopeTag, vtMinLvtPct: action.vtMinLvtPct ? ` (LVT≥${action.vtMinLvtPct}%)` : '' })
      if (action.mode === 'drive_strength') {
        const parts: string[] = []
        if (action.driveFocusBucket && action.driveFocusBucket !== 'all') parts.push(action.driveFocusBucket)
        if (action.driveExcludeClock) parts.push(i18n.t('Clock제외'))
        if (action.driveRelativeScale === false) parts.push(i18n.t('절대기준'))
        return i18n.t('고구동 전력밀도 맵{{scopeTag}}{{parts}}', { scopeTag, parts: parts.length ? ` (${parts.join(' · ')})` : '' })
      }
      if (action.mode === 'routing_density') return `Routing${action.routingLayer ? ` ${action.routingLayer}` : ''}${action.routingMinPct ? ` ≥${action.routingMinPct}%` : ''}`
      return `Cell Density${scopeTag}`
    }
    case 'heatmap.set_delta': return action.enabled ? i18n.t('밀도 Δ 비교{{compareStep}}', { compareStep: action.compareStep ? ` (${action.compareStep})` : '' }) : i18n.t('밀도 Δ 끄기')
    case 'heatmap.save_target_lvt': return i18n.t('목표 LVT {{targetLvtPct}}% DB 저장 (확인 필요)', { targetLvtPct: action.targetLvtPct })
    case 'pins.set_state': return action.enabled === false ? i18n.t('물리 핀 끄기') : i18n.t('물리 핀{{colorMode}}', { colorMode: action.colorMode ? ` (${action.colorMode})` : '' })
    case 'pmk.set_state': {
      if (action.enabled === false) return i18n.t('PMK 오버레이 끄기')
      const tag = action.types === 'all' ? i18n.t('전체') : Array.isArray(action.types) && action.types.length > 0 ? action.types.map(t => t.toUpperCase()).join('/') : ''
      return i18n.t('PMK 오버레이{{tag}}', { tag: tag ? ` (${tag})` : '' })
    }
    case 'routes.set_state': return action.enabled === false ? i18n.t('Data Routes 끄기') : `Data Routes${action.mode ? ` (${action.mode})` : ''}`
    case 'routes.search': return i18n.t('넷 배선 검색 \'{{query}}\'', { query: action.query })
    case 'routes.focus_pin': return i18n.t('매칭 핀 포커스{{pinName}}', { pinName: action.pinName ? ` '${action.pinName}'` : '' })
    case 'flyline.set_state': return action.enabled === false ? i18n.t('Data Flyline 끄기') : `Data Flyline${action.mode ? ` (${action.mode})` : ''}${action.direction && action.direction !== 'both' ? ` · ${action.direction}` : ''}`
    case 'schematic.open_split': return action.target ? i18n.t('Schematic Trace 분할 열기 ({{target}})', { target: action.target }) : i18n.t('Schematic Trace 분할 창 열기')
    case 'schematic.trace': return action.clear ? i18n.t('Schematic Trace 초기화') : action.target ? i18n.t('Schematic 추적 ({{target}})', { target: action.target }) : action.selectNet ? i18n.t('Schematic 넷 선택 ({{selectNet}})', { selectNet: action.selectNet }) : action.selectNode ? i18n.t('Schematic 노드 선택 ({{selectNode}})', { selectNode: action.selectNode }) : i18n.t('Schematic Trace 조작')
    case 'cells.set_filter': return i18n.t('셀 종류 필터 ({{kind}})', { kind: action.kind })
    case 'cells.select': {
      if (action.mode === 'clear') return i18n.t('셀·모듈 선택 해제')
      const isMod = action.scope === 'module' || Boolean(action.modules?.length || action.allTopModules)
      if (isMod) {
        if (action.allTopModules) return i18n.t('최상위 모듈 전체 선택')
        const label = action.modules?.slice(0, 2).join(', ') || action.pattern || ''
        return i18n.t('모듈 선택{{label}}', { label: label ? ` '${label}'` : '' })
      }
      return i18n.t('셀 다중 선택{{pattern}}', { pattern: action.pattern ? ` '${action.pattern}'` : '' })
    }
    case 'cells.clear_highlight': return i18n.t('셀·모듈 선택 해제')
    case 'color.apply': {
      if (action.target === 'all_modules') return i18n.t('최상위 모듈 전체 색칠')
      if (action.target === 'selected') return i18n.t('선택 대상 색칠{{color}}', { color: action.color ? ` (${action.color})` : '' })
      const desc = action.groupName
        || [
          action.side,
          action.target && action.target !== 'auto' && action.target !== 'all' ? action.target.toUpperCase() : '',
          action.patterns?.slice(0, 2).join(', '),
          action.master,
          action.module,
        ].filter(Boolean).join(' · ')
      const styleTag = action.fillStyle === 'fill' ? ` ${i18n.t('[채우기]')}` : action.fillStyle === 'outline' ? ` ${i18n.t('[윤곽선]')}` : ''
      return i18n.t('대상 색칠 ({{desc}}){{styleTag}}', { desc: desc || i18n.t('전체'), styleTag })
    }
    case 'color.clear': {
      if (action.scope === 'selected') return i18n.t('선택 대상 색칠 해제')
      if (action.scope === 'color') return i18n.t('색상 해제{{color}}', { color: action.color ? ` (${action.color})` : '' })
      if (action.scope === 'modules') return i18n.t('모듈·매크로 색칠 초기화')
      if (action.scope === 'cells') return i18n.t('개별 셀 색칠 초기화')
      return i18n.t('색칠 전체 초기화')
    }
    case 'color.manage': return i18n.t('색칠·그룹 관리 ({{operation}})', { operation: action.operation })
    case 'cts.set_state':
      if (action.enabled === false && action.longestPathClocks === undefined && action.showLongestPathSinks === undefined) {
        return i18n.t('CTS 끄기')
      }
      if (action.longestPathClocks !== undefined) {
        return action.longestPathClocks.length
          ? `CTS Longest Path (${action.longestPathClocks.slice(0, 2).join(', ')}${action.longestPathClocks.length > 2 ? ` ${i18n.t('외 {{excludedNameCount}}', { excludedNameCount: action.longestPathClocks.length - 2 })}` : ''})`
          : i18n.t('CTS Longest Path 해제')
      }
      return `CTS${action.colorBy ? ` (${action.colorBy})` : ''}${action.clock ? ` · ${action.clock}` : ''}${action.showLongestPathSinks !== undefined ? (action.showLongestPathSinks ? ` ${i18n.t('· Sink 표시')}` : ` ${i18n.t('· Sink 숨김')}`) : ''}`
    case 'cts.focus_sink': return action.pattern ? `CTS Sink (${action.pattern})` : `CTS Sink (${action.mode})`
    case 'cts.open_tab': return i18n.t('CTS {{tab}} 탭', { tab: action.tab })
    case 'cts.open_tree_split': return i18n.t('CTS Tree 분할 창 열기')
    case 'scan.set_state':
      if (action.enabled === false) return i18n.t('Scan 오버레이 끄기')
      return i18n.t('Scan 오버레이{{occClusterThresholdUm}}{{partition}}', { occClusterThresholdUm: action.occClusterThresholdUm ? ` ${i18n.t('(임계 {{occClusterThresholdUm}}μm)', { occClusterThresholdUm: action.occClusterThresholdUm })}` : '', partition: action.partition ? ` · ${action.partition}` : '' })
    case 'scan.focus_occ_cluster':
      return action.occName ? i18n.t('OCC 포커스 ({{occName}})', { occName: action.occName }) : action.clusterId !== undefined && action.clusterId >= 0 ? i18n.t('OCC 군집 #{{clusterId}} 포커스', { clusterId: action.clusterId + 1 }) : i18n.t('OCC 군집 포커스')
    case 'scan.focus_chain':
      return action.chainName ? i18n.t('Scan 체인 ({{chainName}})', { chainName: action.chainName }) : i18n.t('Scan 체인 ({{chainName}})', { chainName: action.mode || 'chain' })
    case 'scan.open_tab': return i18n.t('Scan {{tab}} 탭', { tab: action.tab })
    case 'tabs.create': return i18n.t('새 탭{{title}}', { title: action.title ? ` '${action.title}'` : '' })
    case 'tabs.select': return i18n.t('탭 전환')
    case 'tabs.rename': return i18n.t('탭 이름 \'{{title}}\'', { title: action.title })
    case 'tabs.close': return i18n.t('탭 닫기')
    case 'tabs.reorder': return i18n.t('탭 순서 이동 (#{{toIndex}})', { toIndex: action.toIndex + 1 })
    case 'split.split': return action.axis === 'row' ? i18n.t('좌우 분할') : i18n.t('상하 분할')
    case 'split.compare': {
      const labels = action.panes.map(p => (p.step || p.version || p.block || i18n.t('현재')).toUpperCase())
      return i18n.t('{{count}}분할 DB 비교 ({{labels}})', { count: action.panes.length, labels: labels.join(' vs ') })
    }
    case 'split.focus': return i18n.t('창 {{pane}} 포커스', { pane: action.pane })
    case 'split.close': return i18n.t('분할 창 닫기')
    case 'split.unsplit_all': return i18n.t('분할 해제')
    case 'split.swap': return i18n.t('창 위치 바꾸기')
    case 'split.set_camera_sync': return action.enabled ? i18n.t('카메라 동기화 ON') : i18n.t('카메라 동기화 OFF')
    case 'split.set_pane_view': return action.viewMode === 'cts_tree' ? i18n.t('창 CTS Tree 전환') : action.viewMode === 'schematic' ? i18n.t('창 Schematic Trace 전환') : action.viewMode === 'top_bus' ? i18n.t('창 TOP Bus 뷰 전환') : i18n.t('창 도면 보기 전환')
    case 'split.set_ratio': return i18n.t('분할 비율 {{ratio}}%', { ratio: Math.round(action.ratio * 100) })
    case 'scope.switch_step': return `Step ${(action.step || action.fpId || '').toUpperCase()}`
    case 'scope.set_compare': return action.step || action.fpId ? i18n.t('비교 대상 {{step}}', { step: (action.step || action.fpId || '').toUpperCase() }) : i18n.t('비교 해제')
    case 'scope.select_workspace': return i18n.t('워크스페이스 전환 ({{value}})', { value: [action.project, action.block, action.version].filter(Boolean).join(' / ') })
    case 'scope.open_home': return i18n.t('Floorplan 홈(블록 선택) 열기')
    case 'scope.set_favorite': return i18n.t('{{target}}{{block}} 즐겨찾기 {{favorite}} (확인 필요)', { target: action.target === 'project' ? i18n.t('프로젝트') : i18n.t('블록'), block: action.block || action.project ? ` '${[action.project, action.block].filter(Boolean).join(' / ')}'` : '', favorite: action.favorite ? i18n.t('추가') : i18n.t('해제') })
    case 'scope.set_top_block': return action.clear || action.block === null
      ? i18n.t('별도 TOP 블록 지정 해제 (확인 필요)')
      : i18n.t('TOP 블록 \'{{block}}\' 지정 (확인 필요)', { block: action.block })
    case 'ui.set_inspector_tab': return i18n.t('패널 \'{{tab}}\'', { tab: action.tab })
    case 'ui.set_floating_panel': return i18n.t('{{panel}} 패널 {{open}}', { panel: action.panel, open: action.open ? i18n.t('열기') : i18n.t('접기') })
    case 'ui.set_layout': return i18n.t('화면 레이아웃/모드 변경')
    case 'preset.apply': return i18n.t('프리셋 \'{{name}}\'', { name: action.name })
    case 'preset.save': return i18n.t('프리셋 \'{{name}}\' 저장 (확인 필요)', { name: action.name })
    case 'preset.delete': return i18n.t('프리셋 \'{{target}}\' 삭제 (확인 필요)', { target: action.target })
    case 'ruler.measure': return i18n.t('거리 측정 룰러')
    case 'ruler.clear': return i18n.t('룰러 초기화')
    case 'ruler.set_options': return i18n.t('룰러 옵션 변경')
    case 'util.probe_region': return action.label ? i18n.t('영역 Util \'{{label}}\' 측정', { label: action.label }) : i18n.t('영역 STD Utilization 측정')
    case 'util.edit_probe': return i18n.t('영역 직교 다각형 편집 ({{action}})', { action: action.op })
    case 'util.clear_probes': return i18n.t('영역 STD Utilization 초기화')
    case 'util.inspect_instance': return action.enabled === false ? i18n.t('Instance STD Util 닫기') : i18n.t('Instance \'{{path}}\' STD Util 분석', { path: action.path || i18n.t('현재') })
    case 'pt.control': return i18n.t('PT 타이밍 ({{action}})', { action: action.action })
    case 'ppa.highlight_findings': return i18n.t('PPA 이상치 도면 하이라이트')
    case 'ppa.open_compare_split': return i18n.t('PPA 기준 도면 분할 비교')
    case 'tool.set': return i18n.t('도구 \'{{tool}}\'', { tool: action.tool })
    case 'capture.snapshot': {
      const regionPart = action.bbox ? `${i18n.t('영역')} ` : ''
      return action.copyToClipboard ? i18n.t('{{regionPart}}캡처 클립보드 복사', { regionPart }) : i18n.t('{{regionPart}}화면 스냅샷 캡처', { regionPart })
    }
    case 'view.copy_share_link': return i18n.t('현재 화면 공유 링크 복사')
    case 'bound.add_from_tcl': return i18n.t('CMU Bound Tcl 추가')
    case 'bound.add_box': return `CMU Bound '${action.name || 'BOX'}'`
    case 'bound.update': return i18n.t('CMU Bound \'{{name}}\' 수정', { name: action.nameOrId })
    case 'bound.set_options': return i18n.t('CMU Bound 옵션 변경')
    case 'bound.focus': return i18n.t('Bound \'{{name}}\' 확대', { name: action.nameOrId })
    case 'bound.toggle_violations': return action.enabled ? i18n.t('Bound 이탈 강조 ON') : i18n.t('Bound 이탈 강조 OFF')
    case 'bound.highlight_targets': return i18n.t('Bound \'{{nameOrId}}\' 대상 색칠', { nameOrId: action.nameOrId })
    case 'bound.remove': return i18n.t('Bound \'{{nameOrId}}\' 삭제', { nameOrId: action.nameOrId })
    case 'blockage.add': return i18n.t('Blockage \'{{name}}\' 추가', { name: action.name || action.kind || 'soft' })
    case 'blockage.update': return i18n.t('Blockage \'{{name}}\' 수정', { name: action.target })
    case 'blockage.remove': {
      const isAll = /^(all|\*|전체|모두|전부)$/i.test(action.target.trim())
      const kindPrefix = action.kind === 'soft_blockage'
        ? 'Soft '
        : action.kind === 'partial_blockage'
          ? 'Partial '
          : action.kind === 'blockage'
            ? 'Hard '
            : ''
      return isAll ? i18n.t('{{kindPrefix}}Blockage 전체 삭제', { kindPrefix }) : i18n.t('Blockage \'{{target}}\' 삭제', { target: action.target })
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
      return isAll ? i18n.t('삭제된 {{kindPrefix}}DEF Blockage 전체 복원', { kindPrefix }) : i18n.t('DEF Blockage \'{{name}}\' 복원', { name: action.target })
    }
    case 'blockage.focus': return i18n.t('Blockage \'{{name}}\' 확대', { name: action.target })
    case 'blockage.set_draw_mode': return action.kind ? i18n.t('Blockage 그리기 ({{kind}})', { kind: action.kind }) : i18n.t('Blockage 그리기 종료')
    case 'sandbox.select_macros': return i18n.t('매크로 선택 ({{filter}})', { filter: action.filter || action.patterns?.join(', ') || action.bistGroup || action.master || '' })
    case 'sandbox.move': return i18n.t('매크로 이동')
    case 'sandbox.swap': {
      const a = action.sideA || action.targetsA?.[0] || 'A'
      const b = action.sideB || action.targetsB?.[0] || 'B'
      return i18n.t('매크로 위치 교환 ({{value}} ↔ {{value2}})', { value: a, value2: b })
    }
    case 'sandbox.align': return i18n.t('매크로 정렬 ({{edge}})', { edge: action.edge })
    case 'sandbox.stack': return i18n.t('매크로 배치 ({{axis}}{{gapUm}})', { axis: action.axis.toUpperCase(), gapUm: action.gapUm !== undefined ? `, ${action.gapUm}µm` : '' })
    case 'sandbox.pack_grid': {
      const tLabel = action.tiers ? i18n.t('{{tiers}}{{maxTiers}}단', { tiers: action.tiers, maxTiers: action.maxTiers && action.maxTiers > action.tiers ? `~${action.maxTiers}` : '' }) : i18n.t('다단')
      const gLabel = action.gapUm !== undefined ? ` ${action.gapUm}µm` : ''
      return i18n.t('매크로 구석 적재 ({{tLabel}}{{gLabel}})', { tLabel, gLabel })
    }
    case 'sandbox.unplace': {
      const sideLabel = action.side === 'right' ? i18n.t('우측') : action.side === 'top' ? i18n.t('상단') : action.side === 'left' ? i18n.t('좌측') : i18n.t('하단')
      return i18n.t('매크로 Unplace ({{sideLabel}} 정리)', { sideLabel })
    }
    case 'sandbox.auto_place': {
      const optLabel = action.optimizeFor && action.optimizeFor !== 'balanced' ? ` · ${action.optimizeFor}` : ''
      const zpLabel = action.zonePlan?.length ? ` ${i18n.t('· 구역 {{count}}건', { count: action.zonePlan.length })}` : ''
      const edgeNote = action.edges?.length ? ` · ${action.edges.join('/')}` : ''
      if (action.flyline) {
        const dirLabel = action.flyline.direction === 'fanin' ? i18n.t('입력') : action.flyline.direction === 'fanout' ? i18n.t('출력') : i18n.t('입출력')
        const basis = action.flyline.basis === 'placed' ? i18n.t('{{dirLabel}} flyline 미세 조정', { dirLabel })
          : action.flyline.basis === 'diagram' ? i18n.t('도면의 Data-path 기준') : i18n.t('{{dirLabel}} dataflow 기준', { dirLabel })
        const stackNote = action.maxStack ? ` ${i18n.t('· 최대 {{maxStack}}단', { maxStack: action.maxStack })}` : ''
        return i18n.t('매크로 자동 배치 ({{basis}}{{zpLabel}}{{edgeNote}}{{stackNote}})', { basis, zpLabel, edgeNote, stackNote })
      }
      return i18n.t('매크로 자동 배치 ({{basis}}{{zpLabel}}{{edgeNote}}{{stackNote}})', { basis: action.strategy || 'perimeter', zpLabel: optLabel, edgeNote: zpLabel, stackNote: edgeNote })
    }
    case 'sandbox.orient': return i18n.t('매크로 방향 ({{orient}})', { orient: action.orient || action.op })
    case 'sandbox.toggle_lock': return action.locked === false ? i18n.t('매크로 잠금 해제') : i18n.t('매크로 잠금')
    case 'sandbox.set_halo': return action.reset ? i18n.t('매크로 Halo 원복') : i18n.t('매크로 Halo 설정')
    case 'sandbox.set_snap': return i18n.t('Sandbox 스냅/그리드 설정')
    case 'sandbox.history': return action.direction === 'undo' ? i18n.t('도면 편집 실행 취소') : i18n.t('도면 편집 다시 실행')
    case 'sandbox.export_tcl': return i18n.t('배치 {{format}}{{cleanSlate}} 내보내기', { format: action.format.toUpperCase(), cleanSlate: action.cleanSlate ? ' (Clean-Slate)' : '' })
    case 'sandbox.reset': return i18n.t('Sandbox 배치 초기화')
    case 'auto_place.run': return i18n.t('자동 배치 실행 ({{mode}}{{vlmModelId}}{{enableGwtw}})', { mode: action.mode || 'clean_slate_re_floorplan', vlmModelId: action.vlmModelId ? ` · ${action.vlmModelId}` : '', enableGwtw: action.enableGwtw ? ' · GWTW' : '' })
    case 'auto_place.select_candidate': return i18n.t('자동 배치 후보안 전환 ({{candidateId}})', { candidateId: action.candidateId || `#${action.index}` })
    case 'auto_place.toggle_drc_overlay': return action.enabled === false ? i18n.t('브라우저 간이 DRC 오버레이 숨김') : i18n.t('브라우저 간이 DRC 오버레이 표시')
    case 'auto_place.save_decision': return i18n.t('배치 확정 \'{{title}}\' 저장 (확인 필요)', { title: action.title })
    case 'auto_place.register_golden': return action.registered === false ? i18n.t('현재 버전을 Golden FP 풀에서 해제 (확인 필요)') : i18n.t('현재 버전을 Golden FP로 등록 (확인 필요)')
    case 'auto_place.build_playbook_loo': return i18n.t('Golden 팀 Playbook 귀납·LOO 검증 실행{{projectFilter}} (확인 필요)', { projectFilter: action.projectFilter ? ` (${action.projectFilter})` : '' })
    case 'review.select_step': return action.summary ? i18n.t('체크리스트 요약') : i18n.t('체크리스트 이동')
    case 'checklist.open_view': return i18n.t('체크리스트 뷰 열기')
    case 'checklist.add_view': return i18n.t('체크리스트 뷰 추가{{caption}}', { caption: action.caption ? ` '${action.caption}'` : '' })
    case 'checklist.rename_view': return i18n.t('체크리스트 뷰 이름 \'{{caption}}\'', { caption: action.caption })
    case 'checklist.remove_view': return i18n.t('체크리스트 뷰 삭제')
    case 'checklist.reset_view': return i18n.t('체크리스트 뷰 기본값 초기화')
    case 'checklist.add_custom_view': return i18n.t('요약 추가 뷰 등록{{caption}}', { caption: action.caption ? ` '${action.caption}'` : '' })
    case 'checklist.open_custom_view': return i18n.t('요약 추가 뷰 열기')
    case 'checklist.rename_custom_view': return i18n.t('요약 추가 뷰 이름 \'{{caption}}\'', { caption: action.caption })
    case 'checklist.remove_custom_view': return i18n.t('요약 추가 뷰 삭제')
    case 'checklist.save_template': return i18n.t('체크리스트 템플릿 저장 ({{operation}}, 확인 필요)', { operation: action.operation })
    case 'review.add_pin': return i18n.t('리뷰 핀 \'{{title}}\'', { title: action.title })
    case 'review.manage_pin': return i18n.t('리뷰 핀 {{operation}}', { operation: action.operation })
    case 'review.set_verdict': return i18n.t('체크리스트 판정 {{verdict}}', { verdict: action.verdict })
    case 'review.set_summary': return i18n.t('리뷰 종합 의견 수정')
    case 'ahb.manage': return i18n.t('AHB SRAM 목록 ({{ahbSramListCount}})', { ahbSramListCount: action.operation })
    case 'datapath.manage': return `Datapath (${action.operation})`
    case 'datapath.import_mermaid': {
      const op = action.operation || 'apply'
      if (op === 'clear') return i18n.t('Mermaid Data-path 해제')
      if (op === 'remap_node') return i18n.t('Mermaid 노드 \'{{nodeId}}\' 재매핑', { nodeId: action.nodeId })
      if (op === 'confirm_guess') return action.nodeId ? i18n.t('Mermaid 추정 노드 \'{{nodeId}}\' 확정', { nodeId: action.nodeId }) : i18n.t('Mermaid 추정 노드 모두 확정')
      if (op === 'extract') return i18n.t('Netlist에서 메모리 dataflow 추출')
      if (op === 'set_link') return i18n.t('Data-path 연결 {{label}} ↔ {{label2}} {{bits}}', { label: action.fromNode, label2: action.toNode, bits: action.bits ? `${action.bits}b` : i18n.t('제거') })
      if (op === 'set_view') return i18n.t('Data-path 화살표 보기: {{flowViewLabel}}', { flowViewLabel: FLOW_VIEW_LABEL[action.flowView || 'all'] })
      if (op === 'set_step') {
        const parts: string[] = []
        if (action.flowStepMode) parts.push(FLOW_STEP_MODE_LABEL[action.flowStepMode])
        if (action.flowStepUnit) parts.push(FLOW_STEP_UNIT_LABEL[action.flowStepUnit])
        if (action.flowStep !== undefined) {
          parts.push(
            action.flowStep === 'next' ? i18n.t('다음 Step')
              : action.flowStep === 'prev' ? i18n.t('이전 Step')
                : action.flowStep === 'first' ? i18n.t('첫 Step')
                  : action.flowStep === 'last' ? i18n.t('마지막 Step')
                    : `Step ${action.flowStep}`,
          )
        }
        return i18n.t('Data-path 단계 전환: {{parts}}', { parts: parts.join(' · ') || i18n.t('단계') })
      }
      return i18n.t('Mermaid Data-path 도면 적용')
    }
    case 'review.save': return i18n.t('리뷰 DB 저장 (확인 필요)')
    case 'proposal.save': return i18n.t('배치 제안 \'{{title}}\' 저장 (확인 필요)', { title: action.title })
    case 'confluence.open': return i18n.t('Confluence 내보내기 열기')
  }
}
