/**
 * Pure TypeScript spatial STA analytics & DATIM2 -> Floorplan PT bridge.
 *
 * Computes:
 *  - DecodedTimingPack -> enriched PtTimingPath[] (preserving Launch Clock, Data, Capture Clock + Common Point)
 *  - Deterministic root-cause classification (Detour / Long Flight / Logic Depth / Clock Skew / DRV / Cell)
 *  - Die-grid STA Violation Heatmap (WNS / TNS / NVP)
 *  - Macro-to-Macro / Region-to-Region Critical Path Bundles
 */
import type { DecodedTimingEndpoint, DecodedTimingPack, TimingCheckType } from '../timing/types'
import { formatPsAsNs, psToNs } from '../timing/timingUnits'
import type { PtTimingPath, PtTimingStage, ResolvedPtTimingPath } from './ptTiming'
import i18n from '@/lib/i18n'

export type StaRootCause =
  | 'all'
  | 'detour'
  | 'long_flight'
  | 'logic_depth'
  | 'clock_skew'
  | 'drv_slew'
  | 'cell_dominated'

export type StaHeatmapMetric = 'off' | 'wns' | 'tns' | 'nvp'

export const STA_ROOT_CAUSE_LABELS: Record<StaRootCause, string> = {
  get all() { return i18n.t('전체 원인') },
  get detour() { return i18n.t('우회(Detour)') },
  get long_flight() { return i18n.t('장거리(Flight)') },
  get logic_depth() { return i18n.t('로직 깊이(Depth)') },
  get clock_skew() { return i18n.t('클록 스큐(Skew)') },
  drv_slew: 'Slew/DRV',
  get cell_dominated() { return i18n.t('셀 지연') },
}

export interface StaHeatmapCell {
  gx: number
  gy: number
  x0: number
  y0: number
  x1: number
  y1: number
  wnsNs: number
  tnsNs: number
  nvp: number
  intensity: number // 0..1
}

export interface StaSpatialHeatmapResult {
  metric: StaHeatmapMetric
  cols: number
  rows: number
  cells: StaHeatmapCell[]
  maxValue: number
  totalViolating: number
}

export interface StaMacroBundle {
  id: string
  fromLabel: string
  toLabel: string
  x1: number
  y1: number
  x2: number
  y2: number
  count: number
  worstSlackNs: number
  tnsNs: number
  dominantScenario: string
  pathIds: string[]
}

export interface StaConvertFilter {
  scenario?: string // 'ALL' | '__ALL_WORST__' | specific scenario
  modePrefix?: string // 'ALL' | specific mode
  checkType?: TimingCheckType | 'all'
  violOnly?: boolean
  endpointQuery?: string
  maxPaths?: number
}

export function decodedTimingToPtPaths(
  pack: DecodedTimingPack,
  filter: StaConvertFilter = {},
): PtTimingPath[] {
  const {
    scenario = 'ALL',
    modePrefix = 'ALL',
    checkType = 'all',
    violOnly = true,
    endpointQuery = '',
    maxPaths = 200,
  } = filter
  const needle = endpointQuery.trim().toLowerCase()
  const out: PtTimingPath[] = []

  const filtered: DecodedTimingEndpoint[] = []
  for (const ep of pack.endpoints) {
    if (violOnly && ep.slack_ps >= 0) continue
    if (scenario !== 'ALL' && scenario !== '__ALL_WORST__' && ep.scenario !== scenario) continue
    if (modePrefix !== 'ALL') {
      const lowSc = ep.scenario.toLowerCase()
      const lowM = modePrefix.toLowerCase()
      if (!(lowSc === lowM || lowSc.startsWith(`${lowM}__`) || lowSc.startsWith(`${lowM}_`) || lowSc.startsWith(`${lowM}:`) || lowSc.startsWith(`${lowM}/`))) {
        continue
      }
    }
    if (checkType !== 'all' && ep.check_type !== checkType) continue
    if (needle) {
      const hay = `${ep.endpoint} ${ep.startpoint} ${ep.path_group} ${ep.scenario} ${ep.launch_clock} ${ep.capture_clock}`.toLowerCase()
      if (!hay.includes(needle)) continue
    }
    filtered.push(ep)
  }

  // Always prioritize worst slack first
  filtered.sort((a, b) => a.slack_ps - b.slack_ps)
  const cap = Math.max(1, Math.min(maxPaths, 1000))

  for (let i = 0; i < Math.min(filtered.length, cap); i++) {
    const ep = filtered[i]
    const tr = ep.trace_index !== null ? pack.traces[ep.trace_index] : null
    const stages: PtTimingStage[] = tr
      ? tr.stages.map(st => ({
          point: st.pin,
          cellType: st.cell_ref || 'net',
          isPort: !st.pin.includes('/'),
          incr: psToNs(st.cell_delay_ps + st.net_delay_ps),
          arrival: psToNs(st.arrival_ps),
          edge: st.is_rising ? 'r' : 'f',
          reportCoord: st.x_um !== null && st.y_um !== null ? [st.x_um, st.y_um] : null,
          section: st.is_clock_path ? (st.is_capture_clock ? 'capture_clock' : 'launch_clock') : 'data',
          isCommonPoint: st.is_common_point,
          cellDelayPs: st.cell_delay_ps,
          netDelayPs: st.net_delay_ps,
          tranPs: st.tran_ps,
          capFf: st.cap_ff,
          fanout: st.fanout,
        }))
      : []

    out.push({
      id: `sta-${ep.index}-${ep.scenario}-${ep.check_type}`,
      index: i,
      startpoint: ep.startpoint,
      startpointDesc: ep.launch_clock ? `clocked by ${ep.launch_clock}` : '',
      startpointClock: ep.launch_clock,
      endpoint: ep.endpoint,
      endpointDesc: ep.capture_clock ? `clocked by ${ep.capture_clock}` : '',
      endpointClock: ep.capture_clock,
      pathGroup: ep.path_group,
      pathType: ep.check_type === 'hold' || ep.check_type === 'removal' ? 'min' : 'max',
      scenario: ep.scenario,
      arrivalTime: psToNs(ep.arrival_ps),
      requiredTime: psToNs(ep.required_ps),
      slack: psToNs(ep.slack_ps),
      status: ep.slack_ps < 0 ? 'VIOLATED' : 'MET',
      timeUnit: 'ns',
      stages,
      source: 'db',
      skewPs: ep.skew_ps,
      crprPs: ep.crpr_ps,
      cellDelayPs: ep.cell_delay_ps,
      netDelayPs: ep.net_delay_ps,
      logicDepth: ep.logic_depth,
    })
  }
  return out
}

export function classifyStaRootCause(
  rp: ResolvedPtTimingPath,
  dieSpanUm: number,
): { cause: Exclude<StaRootCause, 'all'>; reason: string } {
  const p = rp.path
  const cellDly = Math.max(0, p.cellDelayPs ?? 0)
  const netDly = Math.max(0, p.netDelayPs ?? 0)
  const totDly = cellDly + netDly
  const netShare = totDly > 1 ? netDly / totDly : 0
  const skewAbs = Math.abs(p.skewPs ?? 0)
  const depth = p.logicDepth ?? 0
  const maxTran = p.stages.reduce((m, s) => (s.section !== 'launch_clock' && s.section !== 'capture_clock' ? Math.max(m, s.tranPs ?? 0) : m), 0)
  const detour = rp.detourRatio ?? (rp.manhattanUm && rp.hopManhattanUm && rp.manhattanUm >= 10 ? rp.hopManhattanUm / rp.manhattanUm : 1)

  if (p.pathType === 'min' && skewAbs >= 25) {
    return { cause: 'clock_skew', reason: `Hold Skew ${formatPsAsNs(p.skewPs)}` }
  }
  if (skewAbs >= 50) {
    return { cause: 'clock_skew', reason: `Clock Skew ${formatPsAsNs(p.skewPs)}` }
  }
  if (maxTran >= 180) {
    return { cause: 'drv_slew', reason: `Max Tran ${formatPsAsNs(maxTran)}` }
  }
  if (detour >= 1.55 && (netShare >= 0.35 || (rp.hopManhattanUm ?? 0) >= 120)) {
    return { cause: 'detour', reason: i18n.t('우회 {{detour}}× (Net {{netShare}}%)', { detour: detour.toFixed(2), netShare: Math.round(netShare * 100) }) }
  }
  if (rp.manhattanUm !== null && dieSpanUm > 0 && rp.manhattanUm >= Math.max(180, dieSpanUm * 0.28)) {
    return { cause: 'long_flight', reason: i18n.t('장거리 {{manhattanUm}} µm', { manhattanUm: Math.round(rp.manhattanUm) }) }
  }
  if (depth >= 24) {
    return { cause: 'logic_depth', reason: i18n.t('Logic Depth {{depth}}단', { depth }) }
  }
  if (netShare >= 0.5) {
    return { cause: 'detour', reason: i18n.t('Net 비중 {{netShare}}%', { netShare: Math.round(netShare * 100) }) }
  }
  return {
    cause: 'cell_dominated',
    reason: depth > 0 ? i18n.t('Cell {{cellDly}}ns ({{depth}}단)', { cellDly: formatPsAsNs(cellDly, { unit: false }), depth }) : i18n.t('Cell 지연 지배'),
  }
}

export function buildStaSpatialHeatmap(
  resolvedPaths: readonly ResolvedPtTimingPath[],
  dieBbox: readonly [number, number, number, number],
  metric: StaHeatmapMetric,
  gridCols = 24,
): StaSpatialHeatmapResult | null {
  if (metric === 'off' || !resolvedPaths.length) return null
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const cols = Math.max(8, Math.min(40, gridCols))
  const rows = Math.max(6, Math.min(40, Math.round((cols * dh) / dw)))
  const cellW = dw / cols
  const cellH = dh / rows

  const map = new Map<number, { gx: number; gy: number; wnsNs: number; tnsNs: number; nvp: number }>()
  let totalViolating = 0

  for (const rp of resolvedPaths) {
    if (!rp.resolved || rp.end.x === null || rp.end.y === null) continue
    const slack = rp.path.slack ?? 0
    if (slack >= 0) continue
    totalViolating++
    const gx = Math.max(0, Math.min(cols - 1, Math.floor((rp.end.x - x0) / cellW)))
    const gy = Math.max(0, Math.min(rows - 1, Math.floor((rp.end.y - y0) / cellH)))
    const key = gy * cols + gx
    const prev = map.get(key)
    if (!prev) {
      map.set(key, { gx, gy, wnsNs: slack, tnsNs: slack, nvp: 1 })
    } else {
      if (slack < prev.wnsNs) prev.wnsNs = slack
      prev.tnsNs += slack
      prev.nvp += 1
    }
  }

  if (map.size === 0) return null

  let maxValue = 0
  for (const item of map.values()) {
    const val = metric === 'wns' ? Math.abs(item.wnsNs) : metric === 'tns' ? Math.abs(item.tnsNs) : item.nvp
    if (val > maxValue) maxValue = val
  }
  maxValue = Math.max(1e-6, maxValue)

  const cells: StaHeatmapCell[] = []
  for (const item of map.values()) {
    const val = metric === 'wns' ? Math.abs(item.wnsNs) : metric === 'tns' ? Math.abs(item.tnsNs) : item.nvp
    cells.push({
      gx: item.gx,
      gy: item.gy,
      x0: x0 + item.gx * cellW,
      y0: y0 + item.gy * cellH,
      x1: x0 + (item.gx + 1) * cellW,
      y1: y0 + (item.gy + 1) * cellH,
      wnsNs: Number(item.wnsNs.toFixed(4)),
      tnsNs: Number(item.tnsNs.toFixed(4)),
      nvp: item.nvp,
      intensity: Math.max(0.15, Math.min(1, val / maxValue)),
    })
  }

  return { metric, cols, rows, cells, maxValue, totalViolating }
}

function regionLabelOf(pt: ResolvedPtTimingPath['start']): string {
  if (pt.macroInst) return pt.macroInst
  if (pt.hierPath) {
    const segs = pt.hierPath.split('/').filter(Boolean)
    return segs.slice(0, 2).join('/') || pt.hierPath
  }
  if (pt.kind === 'port') return `PORT:${pt.pinName || pt.matchedLabel}`
  const segs = pt.rawName.split('/').filter(Boolean)
  return segs.slice(0, 2).join('/') || pt.rawName
}

export function buildStaMacroBundles(
  resolvedPaths: readonly ResolvedPtTimingPath[],
  maxBundles = 20,
): StaMacroBundle[] {
  const groups = new Map<string, {
    fromLabel: string
    toLabel: string
    sxSum: number
    sySum: number
    exSum: number
    eySum: number
    count: number
    worstSlackNs: number
    tnsNs: number
    dominantScenario: string
    pathIds: string[]
  }>()

  for (const rp of resolvedPaths) {
    if (!rp.resolved || rp.sameLocation || rp.start.x === null || rp.start.y === null || rp.end.x === null || rp.end.y === null) {
      continue
    }
    const slack = rp.path.slack ?? 0
    if (slack >= 0) continue
    const fromLabel = regionLabelOf(rp.start)
    const toLabel = regionLabelOf(rp.end)
    if (fromLabel === toLabel) continue
    const key = `${fromLabel}\0${toLabel}`
    const prev = groups.get(key)
    if (!prev) {
      groups.set(key, {
        fromLabel,
        toLabel,
        sxSum: rp.start.x,
        sySum: rp.start.y,
        exSum: rp.end.x,
        eySum: rp.end.y,
        count: 1,
        worstSlackNs: slack,
        tnsNs: slack,
        dominantScenario: rp.path.scenario || '',
        pathIds: [rp.path.id],
      })
    } else {
      prev.sxSum += rp.start.x
      prev.sySum += rp.start.y
      prev.exSum += rp.end.x
      prev.eySum += rp.end.y
      prev.count += 1
      prev.tnsNs += slack
      if (slack < prev.worstSlackNs) {
        prev.worstSlackNs = slack
        prev.dominantScenario = rp.path.scenario || prev.dominantScenario
      }
      prev.pathIds.push(rp.path.id)
    }
  }

  return Array.from(groups.entries())
    .map(([key, g]) => ({
      id: `bnd-${key}`,
      fromLabel: g.fromLabel,
      toLabel: g.toLabel,
      x1: g.sxSum / g.count,
      y1: g.sySum / g.count,
      x2: g.exSum / g.count,
      y2: g.eySum / g.count,
      count: g.count,
      worstSlackNs: Number(g.worstSlackNs.toFixed(4)),
      tnsNs: Number(g.tnsNs.toFixed(4)),
      dominantScenario: g.dominantScenario,
      pathIds: g.pathIds,
    }))
    .sort((a, b) => a.tnsNs - b.tnsNs)
    .slice(0, maxBundles)
}
