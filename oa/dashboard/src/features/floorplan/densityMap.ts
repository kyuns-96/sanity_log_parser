/**
 * High-resolution Floorplan Cell Density, Vth, Drive Strength, and PPA Spatial Map Engine.
 *
 * Modularized across:
 *  - `./heatmapRasterCommon`: Shared color ramps, hierarchy path lookup, and coverage raster primitives
 *  - `./heatmap/vtMapSpec` & `./heatmap/vtSpatialField`: Vth target/legend spec & 6-class spatial field
 *  - `./heatmap/densityDeltaMap`: Step/version cell-utilization delta heatmap
 *  - `./driveMapEngine` (`./heatmap/driveMapSpec`, `./heatmap/driveHotspotsAndRankings`): Drive strength triage
 */

import type { CellPackStore } from './cellPack'
import {
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  computeDriveModuleRankings,
  computeDriveStrengthMap as computeDriveStrengthMapEngine,
  extractDriveHotspots,
  hasDriveClockSplitData,
  hasDriveD8Data,
  hasDriveDeltaData,
  sampleDriveDetailAtUm,
  sortDriveModuleRankings,
  type DriveBreakdownSummary,
  type DriveComputeOptions,
  type DriveFocusBucket,
  type DriveFocusMeta,
  type DriveHotspotCluster,
  type DriveHoverDetail,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type DrivePowerVerdict,
} from './driveMapEngine'
import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from './floorplanApi'
import {
  DENSITY_DELTA_GRADIENT_CSS,
  DENSITY_DELTA_TICKS,
  computeDensityDeltaMap,
  sampleDensityDeltaAtUm,
  type ComputedDensityDeltaMap,
} from './heatmap/densityDeltaMap'
import {
  DEFAULT_VT_TARGET_LVT_PCT,
  VT_DETAIL_CLASSES,
  VT_DETAIL_CLASS_MAP,
  VT_NEAR_TARGET_RATIO,
  VT_UNIFIED_LEGEND_STOPS,
  buildVtLegendSpec,
  computeVtTargetThresholds,
  formatVtPct,
  hasVtHeatmapData,
  isVtLvtFocus,
  sampleVtAtUm,
  type VtBreakdownSummary,
  type VtDensityKey,
  type VtDetailKey,
  type VtFilterMode,
  type VtFocusClass,
  type VtLegendSpec,
  type VtTargetThresholds,
} from './heatmap/vtMapSpec'
import {
  computeUnifiedVtMap,
  getOrPrepareVtSpatialField,
  type PreparedVtSpatialField,
} from './heatmap/vtSpatialField'
import {
  DRIVE_D1_D3_BIN_KEYS,
  DRIVE_D4_PLUS_BIN_KEYS,
  DRIVE_SUB1X_BIN_KEYS,
  buildCsvHierarchyIndex,
  buildCsvVtSixLookup,
  buildRasterSum,
  computeHeatmapGridDims,
  computeMaskedRasterDims,
  computePhysicalSatHalfPx,
  forEachMaskedDieRasterPixel,
  normalizeHierPath,
  parseFinitePct,
  rasterToBins,
  rasterizeUpsampledCoarseToDataUrl,
  renderRgbaCanvasToDataUrl,
  sampleCoarseUtil,
  sampleColorRamp,
  sampleColorRampInto,
  stripHierRootPrefix,
  sumDriveBinsPct,
} from './heatmapRasterCommon'
import i18n from '@/lib/i18n'

export {
  DENSITY_DELTA_GRADIENT_CSS,
  DENSITY_DELTA_TICKS,
  DEFAULT_VT_TARGET_LVT_PCT,
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  VT_DETAIL_CLASSES,
  VT_DETAIL_CLASS_MAP,
  VT_NEAR_TARGET_RATIO,
  buildVtLegendSpec,
  computeDensityDeltaMap,
  computeDriveModuleRankings,
  computeUnifiedVtMap,
  computeVtTargetThresholds,
  extractDriveHotspots,
  formatVtPct,
  getOrPrepareVtSpatialField,
  hasDriveClockSplitData,
  hasDriveD8Data,
  hasDriveDeltaData,
  hasVtHeatmapData,
  isVtLvtFocus,
  sampleDensityDeltaAtUm,
  sampleDriveDetailAtUm,
  sampleVtAtUm,
  sortDriveModuleRankings,
  type ComputedDensityDeltaMap,
  type DriveBreakdownSummary,
  type DriveComputeOptions,
  type DriveFocusBucket,
  type DriveFocusMeta,
  type DriveHotspotCluster,
  type DriveHoverDetail,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type DrivePowerVerdict,
  type PreparedVtSpatialField,
  type VtBreakdownSummary,
  type VtDensityKey,
  type VtDetailKey,
  type VtFilterMode,
  type VtFocusClass,
  type VtLegendSpec,
  type VtTargetThresholds,
}

export type DensityMapMode =
  | 'off'
  | 'cell_fc'
  | 'cell_kind_ratio'
  | 'vt_ratio'
  | 'drive_strength'
  | 'routing_density'
  | 'power_density'
  | 'ppa_area_delta'
  | 'ppa_power_delta'

export type HeatmapCellScope = 'all' | 'comb' | 'ff' | 'seq' | 'lat' | 'clk'

export const HEATMAP_CELL_SCOPE_LABELS: Record<HeatmapCellScope, string> = {
  get all() { return i18n.t('전체') },
  comb: 'Combi',
  ff: 'F/F',
  seq: 'FF+LAT',
  lat: 'Latch',
  clk: 'Clock',
}

export function normalizeHeatmapCellScope(raw: unknown): HeatmapCellScope {
  if (raw === 'comb' || raw === 'ff' || raw === 'seq' || raw === 'lat' || raw === 'clk') {
    return raw
  }
  return 'all'
}

export function heatmapCellScopeToMask(scope?: HeatmapCellScope): number {
  if (scope === 'comb') return 1
  if (scope === 'ff') return 2
  if (scope === 'lat') return 4
  if (scope === 'seq') return 6
  if (scope === 'clk') return 8
  return 15
}

export function normalizeDensityMapMode(raw: unknown): DensityMapMode {
  if (
    raw === 'cell_fc' || raw === 'cell_kind_ratio' || raw === 'routing_density' || raw === 'vt_ratio' || raw === 'drive_strength'
    || raw === 'power_density' || raw === 'ppa_area_delta' || raw === 'ppa_power_delta'
  ) {
    return raw
  }
  if (raw === 'vt_lvt' || raw === 'vt_rvt' || raw === 'vt_hvt') {
    return 'vt_ratio'
  }
  return 'off'
}

export function isKindRatioDensityMapMode(mode: DensityMapMode): mode is 'cell_kind_ratio' {
  return mode === 'cell_kind_ratio'
}

export function hasKindRatioHeatmapData(
  scene: FloorplanScene | null | undefined,
  cellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.hasKindRaster) return true
  if (cellPackStore?.hasCellKinds) return true
  if (scene?.stats) {
    const comp = (scene.stats as unknown as Record<string, unknown>).cell_composition
    if (comp && typeof comp === 'object') return true
    if ((scene.stats.ff_cell_count ?? 0) > 0) return true
  }
  return false
}

export function isVtDensityMapMode(mode: DensityMapMode): mode is 'vt_ratio' {
  return mode === 'vt_ratio'
}

export function isDriveDensityMapMode(mode: DensityMapMode): mode is 'drive_strength' {
  return mode === 'drive_strength'
}

export function isPowerDensityMapMode(mode: DensityMapMode): mode is 'power_density' {
  return mode === 'power_density'
}

export function isPpaDeltaMapMode(mode: DensityMapMode): mode is 'ppa_area_delta' | 'ppa_power_delta' {
  return mode === 'ppa_area_delta' || mode === 'ppa_power_delta'
}

export function hasPowerHeatmapData(metrics?: FloorplanMetricsData | null): boolean {
  if (!metrics) return false
  if (metrics.has_power) return true
  if (metrics.root?.power?.total_mw != null && metrics.root.power.total_mw !== '') return true
  return (metrics.instances || []).some(inst => inst.power?.total_mw != null && inst.power.total_mw !== '')
}

export function hasPpaDeltaHeatmapData(ppaContext?: FloorplanPpaContext | null, mode?: 'ppa_area_delta' | 'ppa_power_delta'): boolean {
  if (!ppaContext || !ppaContext.has_comparison || !ppaContext.per_hier_deltas?.length) return false
  if (mode === 'ppa_power_delta') {
    return ppaContext.per_hier_deltas.some(d => d.power_delta_mw != null || d.power_delta_pct != null)
  }
  if (mode === 'ppa_area_delta') {
    return ppaContext.per_hier_deltas.some(d => d.area_delta != null || d.area_delta_pct != null)
  }
  return true
}

export interface DensityMapMeta {
  mode: DensityMapMode
  label: string
  shortLabel: string
  ticks: string[]
  gradientCss: string
  stops: [number, number, number, number][]
  hotspotThresholdPct: number
  hotspotLabel: string
  readoutLabel: string
}

const CELL_DENSITY_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],
  [0.25, 6, 182, 212],
  [0.50, 16, 185, 129],
  [0.70, 250, 204, 21],
  [0.85, 249, 115, 22],
  [1.0, 220, 38, 38],
]

const ROUTING_DENSITY_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],
  [0.25, 6, 182, 212],
  [0.50, 16, 185, 129],
  [0.72, 250, 204, 21],
  [0.88, 249, 115, 22],
  [0.96, 220, 38, 38],
  [1.0, 192, 38, 211],
]

const CELL_KIND_RATIO_STOPS: [number, number, number, number][] = [
  [0.0, 37, 99, 235],   // pure Combi (blue)
  [0.20, 6, 182, 212],  // Combi-dominant (cyan)
  [0.38, 16, 185, 129], // balanced (emerald)
  [0.55, 245, 158, 11], // F/F-heavy (amber)
  [0.75, 244, 63, 94],  // high F/F (rose)
  [1.0, 190, 18, 60],   // dense F/F register bank (crimson)
]

export const DENSITY_MAP_META: Record<DensityMapMode, DensityMapMeta> = {
  off: {
    mode: 'off',
    get label() { return i18n.t('끄기 (전체 셀 윤곽만)') },
    get shortLabel() { return i18n.t('끔') },
    ticks: [],
    gradientCss: '',
    stops: [],
    hotspotThresholdPct: 85,
    get hotspotLabel() { return i18n.t('고밀도(>85%)') },
    get readoutLabel() { return i18n.t('밀도') },
  },
  cell_fc: {
    mode: 'cell_fc',
    label: 'Cell Density',
    shortLabel: 'Cell Density',
    ticks: ['0%', '25%', '50%', '70%', '85%', '100%'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 70%, #f97316 85%, #dc2626 100%)',
    stops: CELL_DENSITY_STOPS,
    hotspotThresholdPct: 85,
    get hotspotLabel() { return i18n.t('고밀도(>85%)') },
    get readoutLabel() { return i18n.t('밀도') },
  },
  cell_kind_ratio: {
    mode: 'cell_kind_ratio',
    get label() { return i18n.t('Combi / F/F Ratio (면적 비율)') },
    shortLabel: 'Combi/FF',
    ticks: ['Combi', '20%', '38%', '55%', '75%+ F/F'],
    gradientCss: 'linear-gradient(90deg, #2563eb 0%, #06b6d4 20%, #10b981 38%, #f59e0b 55%, #f43f5e 75%, #be123c 100%)',
    stops: CELL_KIND_RATIO_STOPS,
    hotspotThresholdPct: 50,
    get hotspotLabel() { return i18n.t('F/F 집중(≥50%)') },
    readoutLabel: 'F/F%',
  },
  vt_ratio: {
    mode: 'vt_ratio',
    label: 'Vth Heatmap (LVT · RVT · HVT)',
    shortLabel: 'Vth (LVT)',
    get ticks() { return ['HVT', 'RVT', i18n.t('근접 20%'), i18n.t('목표 25%'), '40%+'] },
    gradientCss: 'linear-gradient(90deg, #16a34a 0%, #0891b2 14%, #2563eb 28%, #fde047 42%, #f59e0b 58%, #f97316 64%, #ef4444 82%, #b91c1c 100%)',
    stops: VT_UNIFIED_LEGEND_STOPS,
    hotspotThresholdPct: DEFAULT_VT_TARGET_LVT_PCT,
    get hotspotLabel() { return i18n.t('목표 초과') },
    readoutLabel: 'Vth',
  },
  drive_strength: {
    mode: 'drive_strength',
    get label() { return i18n.t('Drive 전력밀도 (고구동 D4+/D8+ 집중 분석)') },
    get shortLabel() { return i18n.t('고구동 전력밀도') },
    ticks: DRIVE_FOCUS_META.all.ticks,
    gradientCss: DRIVE_FOCUS_META.all.gradientCss,
    stops: DRIVE_FOCUS_META.all.stops,
    hotspotThresholdPct: DRIVE_FOCUS_META.all.defaultHotspotPct,
    get hotspotLabel() { return i18n.t('고밀도 ≥16%') },
    readoutLabel: 'Drive',
  },
  routing_density: {
    mode: 'routing_density',
    label: 'Routing Density (512×512)',
    shortLabel: 'Routing Density',
    ticks: ['0%', '25%', '50%', '75%', '90%', '100%+'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 72%, #f97316 88%, #dc2626 96%, #c026d3 100%)',
    stops: ROUTING_DENSITY_STOPS,
    hotspotThresholdPct: 85,
    get hotspotLabel() { return i18n.t('혼잡(≥85%)') },
    get readoutLabel() { return i18n.t('배선') },
  },
  power_density: {
    mode: 'power_density',
    get label() { return i18n.t('Power Density (mW / 계층)') },
    shortLabel: 'Power Density',
    ticks: ['Low', '25%', '50%', '75%', 'Peak'],
    gradientCss: 'linear-gradient(90deg, #0ea5e9 0%, #22c55e 30%, #facc15 60%, #f97316 82%, #dc2626 100%)',
    stops: CELL_DENSITY_STOPS,
    hotspotThresholdPct: 75,
    get hotspotLabel() { return i18n.t('고전력(≥75%)') },
    get readoutLabel() { return i18n.t('전력') },
  },
  ppa_area_delta: {
    mode: 'ppa_area_delta',
    get label() { return i18n.t('PPA Area Δ% (기준 대비)') },
    shortLabel: 'Area Δ%',
    ticks: ['-20%', '-10%', '0%', '+10%', '+20%+'],
    gradientCss: 'linear-gradient(90deg, #2563eb 0%, #60a5fa 25%, #e2e8f0 50%, #f97316 75%, #dc2626 100%)',
    stops: [
      [0.0, 37, 99, 235],
      [0.25, 96, 165, 250],
      [0.5, 226, 232, 240],
      [0.75, 249, 115, 22],
      [1.0, 220, 38, 38],
    ],
    hotspotThresholdPct: 75,
    get hotspotLabel() { return i18n.t('증가(≥+10%)') },
    readoutLabel: 'Area Δ',
  },
  ppa_power_delta: {
    mode: 'ppa_power_delta',
    get label() { return i18n.t('PPA Power Δ% (기준 대비)') },
    shortLabel: 'Power Δ%',
    ticks: ['-20%', '-10%', '0%', '+10%', '+20%+'],
    gradientCss: 'linear-gradient(90deg, #2563eb 0%, #60a5fa 25%, #e2e8f0 50%, #f97316 75%, #dc2626 100%)',
    stops: [
      [0.0, 37, 99, 235],
      [0.25, 96, 165, 250],
      [0.5, 226, 232, 240],
      [0.75, 249, 115, 22],
      [1.0, 220, 38, 38],
    ],
    hotspotThresholdPct: 75,
    get hotspotLabel() { return i18n.t('증가(≥+10%)') },
    readoutLabel: 'Power Δ',
  },
}

export interface KindRatioBreakdownSummary {
  combPct: number
  ffPct: number
  latPct: number
  clkPct: number
  peakFfPct: number
  hotspotFfBins: number
  rasterPixelUm?: number
  basis: 'kind_raster' | 'tree_nodes'
}

export interface ComputedDensityMap {
  mode: DensityMapMode
  dataUrl: string
  cols: number
  rows: number
  /** Row-major from bottom CAD y0 (row 0) to top CAD y1 (row rows - 1), normalized [0, 1]. */
  grid: Float32Array
  binUmW: number
  binUmH: number
  peakPct: number
  meanPct: number
  hotspotBins: number
  source: 'cell_pack' | 'cell_pack_kind_raster' | 'cell_pack_vt_raster' | 'cell_pack_drive_raster' | 'density_grid' | 'def_vt_grid' | 'def_drive_grid' | 'csv_hierarchy'
  /** Square physical pixel size in µm when sourced from a high-res `DAFPCELL` raster. */
  rasterPixelUm?: number
  cellScope?: HeatmapCellScope
  kindBreakdown?: KindRatioBreakdownSummary
  vtBreakdown?: VtBreakdownSummary
  driveBreakdown?: DriveBreakdownSummary
}

type DriveTriplet = readonly [number, number, number]

function pickDriveTriplet(
  drive: FloorplanMetricsData['root']['drive'] | null | undefined,
): DriveTriplet | null {
  if (!drive) return null
  const s = parseFinitePct(drive.drv_sub1x_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_SUB1X_BIN_KEYS)
  const m = parseFinitePct(drive.drv_d1_d3_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_D1_D3_BIN_KEYS)
  const h = parseFinitePct(drive.drv_d4_plus_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_D4_PLUS_BIN_KEYS)
  if (s === null && m === null && h === null) return null
  return [(s ?? 0) / 100, (m ?? 0) / 100, (h ?? 0) / 100]
}

export function hasDriveHeatmapData(
  scene: FloorplanScene | null | undefined,
  metrics?: FloorplanMetricsData | null,
  cellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.hasDriveRaster) return true
  if (scene) {
    const g = scene.density_grid_size
    const grids = scene.drive_density_grids
    if (g > 0 && grids) {
      const expected = g * g
      for (const k of ['sub1x', 'd1_d3', 'd4_plus'] as const) {
        const arr = grids[k]
        if (Array.isArray(arr) && arr.length === expected) {
          for (let i = 0; i < expected; i++) {
            if (arr[i] > 0) return true
          }
        }
      }
    }
  }
  if (metrics) {
    if (pickDriveTriplet(metrics.root?.drive) !== null) return true
    for (const inst of metrics.instances || []) {
      if (pickDriveTriplet(inst.drive) !== null) return true
    }
  }
  return false
}

function mapGridValueToRgba(v: number): [number, number, number, number] {
  if (v < 0.03) return [0, 0, 0, 0]
  const [r, g, b] = sampleColorRamp(v, CELL_DENSITY_STOPS)
  const a = Math.round((0.28 + Math.pow(Math.min(1, v), 0.7) * 0.56) * 255)
  return [r, g, b, a]
}

function computePpaSpatialMap(
  mode: 'power_density' | 'ppa_area_delta' | 'ppa_power_delta',
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics?: FloorplanMetricsData | null,
  ppaContext?: FloorplanPpaContext | null,
): ComputedDensityMap | null {
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const exactMap = new Map<string, number>()
  const lowerMap = new Map<string, number>()
  const rootPrefix = normalizeHierPath(metrics?.root_path || ppaContext?.root_delta?.root_path || '')
  const stripRoot = (raw: string) => stripHierRootPrefix(raw, rootPrefix)

  let peakRaw = 0
  if (mode === 'power_density') {
    const entries: Array<[string, number]> = []
    for (const inst of metrics?.instances || []) {
      const pwr = Number(inst.power?.total_mw)
      const area = Number(inst.area?.total_area || inst.area?.logic_area)
      if (!Number.isFinite(pwr) || pwr <= 0) continue
      const metricVal = Number.isFinite(area) && area > 0 ? pwr / area : pwr
      if (metricVal > peakRaw) peakRaw = metricVal
      entries.push([stripRoot(inst.path), metricVal])
    }
    if (!entries.length || peakRaw <= 0) return null
    for (const [k, v] of entries) {
      const nVal = Math.max(0.02, Math.min(1, v / peakRaw))
      exactMap.set(k, nVal)
      lowerMap.set(k.toLowerCase(), nVal)
    }
  } else {
    const deltas = ppaContext?.per_hier_deltas || []
    let anyDelta = false
    for (const d of deltas) {
      const pct = mode === 'ppa_power_delta' ? d.power_delta_pct : d.area_delta_pct
      if (pct == null || !Number.isFinite(pct)) continue
      anyDelta = true
      const clamped = Math.max(-20, Math.min(20, pct))
      const nVal = (clamped + 20) / 40
      const k = stripRoot(d.path)
      exactMap.set(k, nVal)
      lowerMap.set(k.toLowerCase(), nVal)
    }
    if (!anyDelta) return null
  }

  const lookup = (rawPath: string): number | null => {
    let cur = stripRoot(rawPath)
    while (cur) {
      const hit = exactMap.get(cur) ?? lowerMap.get(cur.toLowerCase())
      if (hit !== undefined) return hit
      const idx = cur.lastIndexOf('/')
      if (idx <= 0) break
      cur = cur.slice(0, idx)
    }
    return null
  }

  const valSum = new Float32Array(totalBins)
  const wSum = new Float32Array(totalBins)

  let hiResPpa: {
    rw: number
    rh: number
    pDieX0: number
    pDieY0: number
    pDieW: number
    pDieH: number
    valBuf: Float32Array
    wBuf: Float32Array
  } | null = null

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    const [rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    const valBuf = new Float32Array(rw * rh)
    const wBuf = new Float32Array(rw * rh)
    let anyHiRes = false
    for (const nid of allCellNodeIds) {
      const entry = cellPackStore.treeById.get(nid)
      if (!entry) continue
      const score = lookup(entry.node.path)
      if (score === null) continue
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      anyHiRes = true
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const wy = pDieY0 + ((gy + 0.5) / rh) * pDieH
        const by = Math.max(0, Math.min(rows - 1, Math.floor(((wy - y0) / dh) * rows)))
        const srcRow = py * cov.bw
        const rRow = gy * rw
        const dstRow = by * cols
        for (let px = 0; px < cov.bw; px++) {
          const v = cov.data[srcRow + px]
          if (v <= 0) continue
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const wx = pDieX0 + ((gx + 0.5) / rw) * pDieW
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(((wx - x0) / dw) * cols)))
          const w = v / 255
          valBuf[rRow + gx] += score * w
          wBuf[rRow + gx] += w
          valSum[dstRow + bx] += score * w
          wSum[dstRow + bx] += w
        }
      }
    }
    if (anyHiRes) {
      hiResPpa = { rw, rh, pDieX0, pDieY0, pDieW, pDieH, valBuf, wBuf }
    }
  } else {
    for (const mr of scene.module_regions || []) {
      const score = lookup(mr.hier_path)
      if (score === null || !mr.bins?.length) continue
      const mg = Math.max(8, mr.bins_grid_size || 32)
      for (const [mx, my, occ] of mr.bins) {
        if (occ <= 0) continue
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(((mx + 0.5) / mg) * cols)))
        const by = Math.max(0, Math.min(rows - 1, Math.floor(((my + 0.5) / mg) * rows)))
        valSum[by * cols + bx] += score * occ
        wSum[by * cols + bx] += occ
      }
    }
  }

  for (const m of scene.macros || []) {
    const score = lookup(m.inst_name) ?? lookup(m.hier_prefix || '')
    if (score === null) continue
    const mw = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.height : m.width
    const mh = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.width : m.height
    const bx0 = Math.max(0, Math.min(cols - 1, Math.floor(((m.llx - x0) / dw) * cols)))
    const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor(((m.llx + mw - x0) / dw) * cols)))
    const by0 = Math.max(0, Math.min(rows - 1, Math.floor(((m.lly - y0) / dh) * rows)))
    const by1 = Math.max(by0, Math.min(rows - 1, Math.floor(((m.lly + mh - y0) / dh) * rows)))
    for (let by = by0; by <= by1; by++) {
      const rOff = by * cols
      for (let bx = bx0; bx <= bx1; bx++) {
        valSum[rOff + bx] += score * 1.0
        wSum[rOff + bx] += 1.0
      }
    }
    if (hiResPpa) {
      const { rw, rh, pDieX0, pDieY0, pDieW, pDieH, valBuf, wBuf } = hiResPpa
      const rx0 = Math.max(0, Math.min(rw - 1, Math.floor(((m.llx - pDieX0) / pDieW) * rw)))
      const rx1 = Math.max(rx0, Math.min(rw - 1, Math.floor(((m.llx + mw - pDieX0) / pDieW) * rw)))
      const ry0 = Math.max(0, Math.min(rh - 1, Math.floor(((m.lly - pDieY0) / pDieH) * rh)))
      const ry1 = Math.max(ry0, Math.min(rh - 1, Math.floor(((m.lly + mh - pDieY0) / pDieH) * rh)))
      for (let ry = ry0; ry <= ry1; ry++) {
        const rOff = ry * rw
        for (let rx = rx0; rx <= rx1; rx++) {
          valBuf[rOff + rx] += score
          wBuf[rOff + rx] += 1.0
        }
      }
    }
  }

  const grid = new Float32Array(totalBins)
  let anyBin = false
  let peak = 0
  let sum = 0
  let count = 0
  let hotspotBins = 0
  const meta = DENSITY_MAP_META[mode]
  const hotCut = meta.hotspotThresholdPct / 100
  for (let i = 0; i < totalBins; i++) {
    if (wSum[i] <= 0) continue
    const v = Math.max(0, Math.min(1, valSum[i] / wSum[i]))
    grid[i] = v
    anyBin = true
    if (v > peak) peak = v
    sum += v
    count += 1
    if (v >= hotCut) hotspotBins += 1
  }
  if (!anyBin) return null

  let dataUrl: string | null = null
  if (hiResPpa) {
    const { rw, rh, pDieX0, pDieY0, pDieW, pDieH, valBuf, wBuf } = hiResPpa
    const { outW, outH } = computeMaskedRasterDims(rw, rh)
    const rgbTmp: [number, number, number] = [0, 0, 0]
    dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
      forEachMaskedDieRasterPixel(
        { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: wBuf },
        (byteOff, rx, ry, _nx, _ny, _wx, _wy, cov, cellCov) => {
          const ri = ry * rw + rx
          const v = Math.max(0, Math.min(1, valBuf[ri] / Math.max(1e-6, cov)))
          sampleColorRampInto(v, meta.stops, rgbTmp)
          const baseAlpha = mode === 'power_density'
            ? (90 + v * 145)
            : (70 + Math.abs(v - 0.5) * 2 * 165)
          const alpha = Math.round(cellCov * baseAlpha)
          if (alpha <= 0) return
          data[byteOff] = rgbTmp[0]
          data[byteOff + 1] = rgbTmp[1]
          data[byteOff + 2] = rgbTmp[2]
          data[byteOff + 3] = alpha
        },
      )
    })
  } else {
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (_nx, _ny, _bx, _by, bi) => {
      if (wSum[bi] <= 0) return null
      const v = grid[bi]
      const [r, g, b] = sampleColorRamp(v, meta.stops)
      const alpha = mode === 'power_density'
        ? Math.round(90 + v * 145)
        : Math.round(70 + Math.abs(v - 0.5) * 2 * 165)
      return [r, g, b, alpha]
    })
  }
  if (!dataUrl) return null
  return {
    mode,
    dataUrl,
    cols,
    rows,
    grid,
    binUmW,
    binUmH,
    peakPct: Math.round(peak * 1000) / 10,
    meanPct: count > 0 ? Math.round((sum / count) * 1000) / 10 : 0,
    hotspotBins,
    source: 'csv_hierarchy',
  }
}

function computeCellKindRatioMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
): ComputedDensityMap | null {
  if (!cellPackStore) return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const idx = cellPackStore.index
  const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
  const invDbu = 1 / idx.dbu
  const pDieX0 = dx0 * invDbu
  const pDieY0 = dy0 * invDbu
  const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
  const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

  const kindIdx = cellPackStore.isKindRasterReady ? (idx.kind_raster ?? null) : null
  if (kindIdx) {
    const [rw, rh] = kindIdx.raster
    const nPix = rw * rh
    const chComb = new Float32Array(nPix)
    const chFf = new Float32Array(nPix)
    const chLat = new Float32Array(nPix)
    const chClk = new Float32Array(nPix)
    const chTot = new Float32Array(nPix)

    const splat = (name: 'comb' | 'ff' | 'lat' | 'clk', dst: Float32Array) => {
      const blk = cellPackStore.getKindRasterChannel(name)
      if (!blk) return
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= rh) continue
        const sRow = py * blk.bw
        const dRow = gy * rw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = blk.data[sRow + px]
          if (v > 0) {
            const f = v / 255
            dst[dRow + gx] += f
            chTot[dRow + gx] += f
          }
        }
      }
    }
    splat('comb', chComb)
    splat('ff', chFf)
    splat('lat', chLat)
    splat('clk', chClk)

    const binComb = new Float32Array(totalBins)
    const binFf = new Float32Array(totalBins)
    const binLat = new Float32Array(totalBins)
    const binClk = new Float32Array(totalBins)
    const binTot = new Float32Array(totalBins)
    let totComb = 0
    let totFf = 0
    let totLat = 0
    let totClk = 0

    for (let ry = 0; ry < rh; ry++) {
      const wy = pDieY0 + ((ry + 0.5) / rh) * pDieH
      const by = Math.floor(((wy - y0) / dh) * rows)
      const inY = by >= 0 && by < rows
      const rRow = ry * rw
      const bRow = inY ? by * cols : 0
      for (let rx = 0; rx < rw; rx++) {
        const ri = rRow + rx
        const t = chTot[ri]
        if (t <= 0) continue
        const c = chComb[ri]
        const f = chFf[ri]
        const l = chLat[ri]
        const k = chClk[ri]
        totComb += c
        totFf += f
        totLat += l
        totClk += k
        if (!inY) continue
        const wx = pDieX0 + ((rx + 0.5) / rw) * pDieW
        const bx = Math.floor(((wx - x0) / dw) * cols)
        if (bx < 0 || bx >= cols) continue
        const bi = bRow + bx
        binComb[bi] += c
        binFf[bi] += f
        binLat[bi] += l
        binClk[bi] += k
        binTot[bi] += t
      }
    }
    const totAll = totComb + totFf + totLat + totClk
    if (totAll > 1e-6) {
      const grid = new Float32Array(totalBins)
      let peakFf = 0
      let hotspotBins = 0
      for (let i = 0; i < totalBins; i++) {
        if (binTot[i] <= 1e-6) continue
        const ratio = Math.max(0, Math.min(1, binFf[i] / binTot[i]))
        grid[i] = ratio
        if (ratio > peakFf) peakFf = ratio
        if (ratio >= 0.5) hotspotBins += 1
      }

      // SAT physical smoothing so adjacent F/F + Combi rows blend smoothly into local F/F area share
      const satW = rw + 1
      const satFf = new Float64Array(satW * (rh + 1))
      const satTot = new Float64Array(satW * (rh + 1))
      for (let ry = 0; ry < rh; ry++) {
        let aFf = 0
        let aTot = 0
        const sRow = ry * rw
        const cur = (ry + 1) * satW
        const prev = ry * satW
        for (let rx = 0; rx < rw; rx++) {
          aFf += chFf[sRow + rx]
          aTot += chTot[sRow + rx]
          satFf[cur + rx + 1] = satFf[prev + rx + 1] + aFf
          satTot[cur + rx + 1] = satTot[prev + rx + 1] + aTot
        }
      }
      const { halfW, halfH } = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 18)
      const { outW, outH } = computeMaskedRasterDims(rw, rh)
      const rgbTmp: [number, number, number] = [0, 0, 0]
      const dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: chTot },
          (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
            let ratio: number
            if (halfW === 0 && halfH === 0) {
              const ri = ry * rw + rx
              ratio = chTot[ri] > 1e-6 ? Math.min(1, chFf[ri] / chTot[ri]) : 0
            } else {
              const sy0 = Math.max(0, ry - halfH)
              const sy1 = Math.min(rh - 1, ry + halfH)
              const sx0 = Math.max(0, rx - halfW)
              const sx1 = Math.min(rw - 1, rx + halfW)
              const r0 = sy0 * satW
              const r1 = (sy1 + 1) * satW
              const sT = satTot[r1 + sx1 + 1] - satTot[r0 + sx1 + 1] - satTot[r1 + sx0] + satTot[r0 + sx0]
              const sF = satFf[r1 + sx1 + 1] - satFf[r0 + sx1 + 1] - satFf[r1 + sx0] + satFf[r0 + sx0]
              ratio = sT > 1e-6 ? Math.max(0, Math.min(1, sF / sT)) : 0
            }
            sampleColorRampInto(ratio, CELL_KIND_RATIO_STOPS, rgbTmp)
            const alpha = Math.round(cellCov * (0.72 + 0.24 * Math.pow(Math.max(ratio, 1 - ratio), 0.7)) * 255)
            if (alpha <= 0) return
            data[byteOff] = rgbTmp[0]
            data[byteOff + 1] = rgbTmp[1]
            data[byteOff + 2] = rgbTmp[2]
            data[byteOff + 3] = alpha
          },
        )
      })
      if (!dataUrl) return null
      const pixelUm = kindIdx.pixel_um > 0 ? kindIdx.pixel_um : Math.max(pDieW / rw, pDieH / rh)
      const ffPct = Math.round((totFf / totAll) * 1000) / 10
      const combPct = Math.round((totComb / totAll) * 1000) / 10
      const latPct = Math.round((totLat / totAll) * 1000) / 10
      const clkPct = Math.round((totClk / totAll) * 1000) / 10
      return {
        mode: 'cell_kind_ratio',
        dataUrl,
        cols,
        rows,
        grid,
        binUmW,
        binUmH,
        peakPct: Math.round(peakFf * 100),
        meanPct: Math.round(ffPct),
        hotspotBins,
        source: 'cell_pack_kind_raster',
        rasterPixelUm: pixelUm,
        kindBreakdown: {
          combPct,
          ffPct,
          latPct,
          clkPct,
          peakFfPct: Math.round(peakFf * 1000) / 10,
          hotspotFfBins: hotspotBins,
          rasterPixelUm: pixelUm,
          basis: 'kind_raster',
        },
      }
    }
  }

  // Fallback for legacy DAFPCELL v2/v3 packs without kind_raster: project per-node F/F share onto L0 coverage
  if (!allCellNodeIds.length) return null
  const [rw, rh] = idx.coverage.raster
  const nPix = rw * rh
  const valBuf = new Float32Array(nPix)
  const wBuf = new Float32Array(nPix)
  const valBin = new Float32Array(totalBins)
  const wBin = new Float32Array(totalBins)
  let anyCov = false
  let totW = 0
  let totFfW = 0

  for (const nid of allCellNodeIds) {
    const entry = cellPackStore.treeById.get(nid)
    const cov = cellPackStore.getCoverage(nid)
    if (!entry || !cov) continue
    const node = entry.node
    const hasArea = node.ff_area_um2 !== undefined && node.cell_area_um2 > 0
    const ratio = hasArea
      ? Math.max(0, Math.min(1, (node.ff_area_um2 ?? 0) / node.cell_area_um2))
      : (node.cell_count > 0 ? Math.max(0, Math.min(1, (node.ff_count ?? 0) / node.cell_count)) : 0)
    anyCov = true
    for (let py = 0; py < cov.bh; py++) {
      const gy = cov.by + py
      if (gy < 0 || gy >= rh) continue
      const wy = pDieY0 + ((gy + 0.5) / rh) * pDieH
      const by = Math.max(0, Math.min(rows - 1, Math.floor(((wy - y0) / dh) * rows)))
      const sRow = py * cov.bw
      const rRow = gy * rw
      const bRow = by * cols
      for (let px = 0; px < cov.bw; px++) {
        const v = cov.data[sRow + px]
        if (v <= 0) continue
        const gx = cov.bx + px
        if (gx < 0 || gx >= rw) continue
        const wx = pDieX0 + ((gx + 0.5) / rw) * pDieW
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(((wx - x0) / dw) * cols)))
        const w = v / 255
        valBuf[rRow + gx] += ratio * w
        wBuf[rRow + gx] += w
        valBin[bRow + bx] += ratio * w
        wBin[bRow + bx] += w
        totW += w
        totFfW += ratio * w
      }
    }
  }
  if (!anyCov || totW <= 1e-6) return null
  const grid = new Float32Array(totalBins)
  let peakFf = 0
  let hotspotBins = 0
  for (let i = 0; i < totalBins; i++) {
    if (wBin[i] <= 1e-6) continue
    const ratio = Math.max(0, Math.min(1, valBin[i] / wBin[i]))
    grid[i] = ratio
    if (ratio > peakFf) peakFf = ratio
    if (ratio >= 0.5) hotspotBins += 1
  }
  const { outW, outH } = computeMaskedRasterDims(rw, rh)
  const rgbTmp: [number, number, number] = [0, 0, 0]
  const dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
    forEachMaskedDieRasterPixel(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: wBuf },
      (byteOff, rx, ry, _nx, _ny, _wx, _wy, cov, cellCov) => {
        const ri = ry * rw + rx
        const ratio = Math.max(0, Math.min(1, valBuf[ri] / Math.max(1e-6, cov)))
        sampleColorRampInto(ratio, CELL_KIND_RATIO_STOPS, rgbTmp)
        const alpha = Math.round(cellCov * (0.72 + 0.24 * Math.pow(Math.max(ratio, 1 - ratio), 0.7)) * 255)
        if (alpha <= 0) return
        data[byteOff] = rgbTmp[0]
        data[byteOff + 1] = rgbTmp[1]
        data[byteOff + 2] = rgbTmp[2]
        data[byteOff + 3] = alpha
      },
    )
  })
  if (!dataUrl) return null
  const ffPct = Math.round((totFfW / totW) * 1000) / 10
  return {
    mode: 'cell_kind_ratio',
    dataUrl,
    cols,
    rows,
    grid,
    binUmW,
    binUmH,
    peakPct: Math.round(peakFf * 100),
    meanPct: Math.round(ffPct),
    hotspotBins,
    source: 'cell_pack',
    rasterPixelUm: Math.max(pDieW / rw, pDieH / rh),
    kindBreakdown: {
      combPct: Math.max(0, Math.round((100 - ffPct) * 10) / 10),
      ffPct,
      latPct: 0,
      clkPct: 0,
      peakFfPct: Math.round(peakFf * 1000) / 10,
      hotspotFfBins: hotspotBins,
      rasterPixelUm: Math.max(pDieW / rw, pDieH / rh),
      basis: 'tree_nodes',
    },
  }
}

export function computeDensityMap(
  mode: DensityMapMode,
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics?: FloorplanMetricsData | null,
  vtFilterMode: VtFilterMode = 'all',
  vtTargetLvtPct?: number | null,
  vtSplitLlp = false,
  vtFocusClass: VtFocusClass = 'all',
  driveFocusBucket: DriveFocusBucket = 'all',
  driveMinPct = 0,
  ppaContext?: FloorplanPpaContext | null,
  driveRelativeScale = true,
  driveExcludeClock = false,
  compareScene?: FloorplanScene | null,
  compareCellPackStore?: CellPackStore | null,
  cellScope: HeatmapCellScope = 'all',
): ComputedDensityMap | null {
  if (mode === 'off' || typeof document === 'undefined') return null
  if (isKindRatioDensityMapMode(mode)) {
    return computeCellKindRatioMap(scene, cellPackStore, allCellNodeIds)
  }
  if (isVtDensityMapMode(mode)) {
    const res = computeUnifiedVtMap(scene, cellPackStore, allCellNodeIds, metrics, vtFilterMode, vtTargetLvtPct, vtSplitLlp, vtFocusClass, cellScope)
    return res ? { ...res, cellScope } : null
  }
  if (isDriveDensityMapMode(mode)) {
    const res = computeDriveStrengthMapEngine(
      scene,
      cellPackStore,
      allCellNodeIds,
      metrics,
      {
        focusBucket: driveFocusBucket,
        driveMinPct,
        relativeScale: driveRelativeScale,
        excludeClock: driveExcludeClock,
        compareScene,
        compareCellPackStore,
        vtTargetLvtPct,
        ppaContext,
        cellScope,
      },
      {
        parseFinitePct,
        buildRasterSum,
        rasterToBins,
        sampleCoarseUtil,
        buildCsvHierarchyIndex,
        buildCsvVtSixLookup,
      },
    )
    return res ? { ...res, cellScope } : null
  }
  if (isPowerDensityMapMode(mode) || isPpaDeltaMapMode(mode)) {
    return computePpaSpatialMap(mode, scene, cellPackStore, allCellNodeIds, metrics, ppaContext)
  }
  if (mode !== 'cell_fc') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  let cellUtil: Float32Array = new Float32Array(totalBins)
  let source: 'cell_pack' | 'cell_pack_kind_raster' | 'density_grid' = 'density_grid'

  let rasterSum: Float32Array | null = null
  let rw = 0
  let rh = 0
  let pDieX0 = x0
  let pDieY0 = y0
  let pDieW = dw
  let pDieH = dh

  const scopedKindChannels: ('comb' | 'ff' | 'lat' | 'clk')[] | null =
    cellScope === 'comb' ? ['comb']
      : cellScope === 'ff' ? ['ff']
        : cellScope === 'lat' ? ['lat']
          : cellScope === 'clk' ? ['clk']
            : cellScope === 'seq' ? ['ff', 'lat']
              : null

  const kindRasterMeta = cellPackStore?.index.kind_raster
  if (scopedKindChannels && cellPackStore?.isKindRasterReady && kindRasterMeta) {
    const idx = cellPackStore.index
    const [krw, krh] = kindRasterMeta.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const buf = new Float32Array(krw * krh)
    for (const chName of scopedKindChannels) {
      const blk = cellPackStore.getKindRasterChannel(chName)
      if (!blk) continue
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= krh) continue
        const sRow = py * blk.bw
        const dRow = gy * krw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= krw) continue
          const v = blk.data[sRow + px]
          if (v > 0) buf[dRow + gx] += v / 255
        }
      }
    }
    source = 'cell_pack_kind_raster'
    rasterSum = buf
    rw = krw
    rh = krh
    pDieX0 = dx0 * invDbu
    pDieY0 = dy0 * invDbu
    pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    cellUtil = rasterToBins({ buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH }, scene.die_bbox, cols, rows)
  } else {
    const cachedRaster = buildRasterSum(cellPackStore, allCellNodeIds)
    if (cachedRaster) {
      source = 'cell_pack'
      rasterSum = cachedRaster.buf
      rw = cachedRaster.rw
      rh = cachedRaster.rh
      pDieX0 = cachedRaster.x0
      pDieY0 = cachedRaster.y0
      pDieW = cachedRaster.w
      pDieH = cachedRaster.h
      cellUtil = rasterToBins(cachedRaster, scene.die_bbox, cols, rows)
    }
  }

  const hasCoarseGrid =
    source === 'density_grid' &&
    scene.density_grid_size > 0 &&
    scene.density_grid.length === scene.density_grid_size * scene.density_grid_size

  if (hasCoarseGrid) {
    const g = scene.density_grid_size
    for (let by = 0; by < rows; by++) {
      const gy = Math.max(0, Math.min(g - 1, Math.floor(((by + 0.5) / rows) * g)))
      for (let bx = 0; bx < cols; bx++) {
        const gx = Math.max(0, Math.min(g - 1, Math.floor(((bx + 0.5) / cols) * g)))
        const v = Number(scene.density_grid[gy * g + gx]) || 0
        cellUtil[by * cols + bx] = Math.max(0, Math.min(1, v / 100))
      }
    }
  }

  let peak = 0
  let sumActive = 0
  let activeCount = 0
  let hotspotBins = 0
  for (let i = 0; i < totalBins; i++) {
    const v = cellUtil[i]
    if (v > peak) peak = v
    if (v >= 0.04) {
      sumActive += v
      activeCount += 1
    }
    if (v >= 0.85) hotspotBins += 1
  }

  let dataUrl: string | null = null
  if (rasterSum && rw > 0 && rh > 0) {
    const satW = rw + 1
    const sat = new Float64Array(satW * (rh + 1))
    for (let ry = 0; ry < rh; ry++) {
      let rowAcc = 0
      const srcRow = ry * rw
      const curSatRow = (ry + 1) * satW
      const prevSatRow = ry * satW
      for (let rx = 0; rx < rw; rx++) {
        rowAcc += Math.min(1.0, rasterSum[srcRow + rx])
        sat[curSatRow + rx + 1] = sat[prevSatRow + rx + 1] + rowAcc
      }
    }

    const { halfW, halfH } = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 28)
    const { outW, outH } = computeMaskedRasterDims(rw, rh)
    const rgbTmp: [number, number, number] = [0, 0, 0]

    dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
      forEachMaskedDieRasterPixel(
        { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: rasterSum! },
        (byteOff, rx, ry, _nx, _ny, _wx, _wy, cov, cellCov) => {
          let localUtil: number
          if (halfW === 0 && halfH === 0) {
            localUtil = Math.min(1.0, cov)
          } else {
            const sy0 = Math.max(0, ry - halfH)
            const sy1 = Math.min(rh - 1, ry + halfH)
            const satRow0 = sy0 * satW
            const satRow1 = (sy1 + 1) * satW
            const winH = sy1 - sy0 + 1
            const sx0 = Math.max(0, rx - halfW)
            const sx1 = Math.min(rw - 1, rx + halfW)
            const area = (sx1 - sx0 + 1) * winH
            const sum = sat[satRow1 + sx1 + 1] - sat[satRow0 + sx1 + 1] - sat[satRow1 + sx0] + sat[satRow0 + sx0]
            localUtil = Math.min(1.0, sum / area)
          }
          sampleColorRampInto(localUtil, CELL_DENSITY_STOPS, rgbTmp)
          const alpha = Math.round(cellCov * (0.76 + 0.22 * Math.pow(localUtil, 0.55)) * 255)
          if (alpha <= 0) return
          data[byteOff] = rgbTmp[0]
          data[byteOff + 1] = rgbTmp[1]
          data[byteOff + 2] = rgbTmp[2]
          data[byteOff + 3] = alpha
        },
      )
    })
  } else if (hasCoarseGrid) {
    const g = scene.density_grid_size
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (nx, ny) => {
      const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
      const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
      const nearVal = (Number(scene.density_grid[nearY * g + nearX]) || 0) / 100
      if (nearVal < 0.03) return null

      const fx = nx * g - 0.5
      const fy = ny * g - 0.5
      const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
      const xB = Math.max(0, Math.min(g - 1, xA + 1))
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const tx = Math.max(0, Math.min(1, fx - xA))
      const ty = Math.max(0, Math.min(1, fy - yA))

      const samples: readonly [number, number][] = [
        [(Number(scene.density_grid[yA * g + xA]) || 0) / 100, (1 - tx) * (1 - ty)],
        [(Number(scene.density_grid[yA * g + xB]) || 0) / 100, tx * (1 - ty)],
        [(Number(scene.density_grid[yB * g + xA]) || 0) / 100, (1 - tx) * ty],
        [(Number(scene.density_grid[yB * g + xB]) || 0) / 100, tx * ty],
      ]
      let wSum = 0
      let vSum = 0
      for (const [sv, w] of samples) {
        if (sv >= 0.03) {
          vSum += sv * w
          wSum += w
        }
      }
      const v = wSum > 0 ? Math.max(0, Math.min(1, vSum / wSum)) : nearVal
      return mapGridValueToRgba(v)
    })
  }
  if (!dataUrl) return null

  return {
    mode,
    dataUrl,
    cols,
    rows,
    grid: cellUtil,
    binUmW,
    binUmH,
    peakPct: Math.round(peak * 100),
    meanPct: activeCount > 0 ? Math.round((sumActive / activeCount) * 100) : 0,
    hotspotBins,
    source,
    cellScope,
    ...(rasterSum && rw > 0 && rh > 0 ? { rasterPixelUm: Math.max(pDieW / rw, pDieH / rh) } : {}),
  }
}

export function sampleDensityAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): number | null {
  if (!map) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  return Math.round(map.grid[by * map.cols + bx] * 100)
}
